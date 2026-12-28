# How KerfL's programs are signed. Sourced by build-app.sh and make-signing-identity.sh, in bash, from the repository's root.
#
# macOS files what the user allows under a program's signature. An ad hoc signature is the hash of that one build, so every
# build is a new program to macOS and it asks for everything again. A signature made with a certificate names the
# certificate and the program's id, which stay the same from build to build, and so does what was allowed.
#
#   KERFL_SIGN_IDENTITY  the identity to sign with, by its name or its SHA-1; "-" signs ad hoc. Without it, the first line of
#                        .sign-identity in the main checkout counts, which git ignores and worktrees share.
#   KERFL_SIGN_KEYCHAIN  the keychain that holds the identity, when it is not one macOS searches by itself.

signing_config() { echo "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/.sign-identity"; }

# The SHA-1 of every signing identity with this name or SHA-1. Self-signed ones count, though macOS calls them not trusted.
find_identity() {
  security find-identity -p codesigning ${KERFL_SIGN_KEYCHAIN:+"$KERFL_SIGN_KEYCHAIN"} | awk -v want="$1" '
    $2 ~ /^[0-9A-F]+$/ && length($2) == 40 {
      name = $0; sub(/^[^"]*"/, "", name); sub(/"[^"]*$/, "", name)
      if ((name == want || $2 == toupper(want)) && !seen[$2]++) print $2
    }'
}

# Sets sign_identity to "-" or to the SHA-1 of the configured identity. An identity that is missing stops the build: an ad
# hoc signature in its place would make macOS forget what the user allowed.
choose_identity() {
  local config; config=$(signing_config)
  local wanted="${KERFL_SIGN_IDENTITY:-}"
  if [ -z "$wanted" ] && [ -f "$config" ]; then wanted=$(head -n 1 "$config"); fi
  sign_identity="${wanted:--}"
  if [ "$sign_identity" = "-" ]; then return; fi
  sign_identity=$(find_identity "$wanted")
  case $(printf '%s' "$sign_identity" | grep -c .) in
    1) ;;
    0) echo "There is no signing identity \"$wanted\" in the keychain. Make it with \`bash scripts/make-signing-identity.sh\`, or set KERFL_SIGN_IDENTITY=- to sign this build ad hoc." >&2; return 1 ;;
    *) echo "There are several signing identities \"$wanted\" in the keychain. Set KERFL_SIGN_IDENTITY to the SHA-1 of the one you mean: $(echo $sign_identity)" >&2; return 1 ;;
  esac
}

# Signs one program or app with what choose_identity found: sign <codesign options> <path>
sign() {
  if [ "$sign_identity" = "-" ]; then codesign --force --sign - "$@"; return; fi
  codesign --force --sign "$sign_identity" --timestamp=none ${KERFL_SIGN_KEYCHAIN:+--keychain "$KERFL_SIGN_KEYCHAIN"} "$@"
}
