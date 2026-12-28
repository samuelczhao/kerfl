#!/usr/bin/env bash
# Makes the certificate KerfL is signed with, so that macOS remembers from build to build what you allowed. Run it once, in a
# Terminal on your own Mac: `bash scripts/make-signing-identity.sh`. It asks for no password itself; macOS shows one dialog.
#
# The certificate is self-signed and only good for signing code on this Mac. It goes into your login keychain (or
# $KERFL_SIGN_KEYCHAIN) with a private key that cannot be exported. To undo it, delete it in Keychain Access, and delete
# .sign-identity here.
#
#   make-signing-identity.sh [--no-first-signature] [name]
#
# --no-first-signature leaves out the signature at the end that brings up macOS's dialog, for a test with its own keychain.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/signing.sh

first_signature=yes
if [ "${1:-}" = "--no-first-signature" ]; then first_signature=no; shift; fi
name="${1:-KerfL Local Signing}"
if [[ ! "$name" =~ ^[A-Za-z0-9][A-Za-z0-9\ .-]*$ ]]; then
  echo "Use only letters, digits, spaces, dots and dashes in the name." >&2; exit 1
fi

umask 077
work=$(mktemp -d "${TMPDIR:-/tmp}/kerfl-signing.XXXXXX")
trap 'rm -rf "${work:?}"' EXIT

if [ -n "$(find_identity "$name")" ]; then
  echo "\"$name\" is already in your keychain, so no new one was made."
else
  # Apple's own openssl: a newer one packs the key in a way the keychain cannot read.
  cat > "$work/certificate.conf" <<CONF
[req]
distinguished_name = subject
x509_extensions = extensions
prompt = no
[subject]
CN = $name
[extensions]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
CONF
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 7300 -config "$work/certificate.conf" \
    -keyout "$work/key.pem" -out "$work/certificate.pem" 2>/dev/null
  pass=$(/usr/bin/openssl rand -hex 24)
  /usr/bin/openssl pkcs12 -export -name "$name" -inkey "$work/key.pem" -in "$work/certificate.pem" \
    -out "$work/identity.p12" -passout "pass:$pass"
  keychain="${KERFL_SIGN_KEYCHAIN:-$(security login-keychain | sed -E 's/^ *"(.*)"$/\1/')}"
  security import "$work/identity.p12" -k "$keychain" -P "$pass" -x -T /usr/bin/codesign >/dev/null
  echo "Made \"$name\" in $keychain."
fi

if [ "$first_signature" = yes ]; then
  cat <<SAY

macOS now asks whether codesign may use the key:

  codesign wants to sign using key "$name" in your keychain.
  To allow this, enter the "login" keychain password.

Type the password you log in to this Mac with and click "Always Allow". With "Allow" it asks again at every build.

SAY
  cp /usr/bin/true "$work/first"
  KERFL_SIGN_IDENTITY="$name" choose_identity
  if ! sign "$work/first" 2>"$work/error"; then
    cat "$work/error" >&2
    echo "codesign may not use the key yet. Run this again and click \"Always Allow\"." >&2; exit 1
  fi
fi

echo "$name" > "$(signing_config)"
echo "Builds are now signed as \"$name\" ($(signing_config)). Next: \`bun run app\`."
