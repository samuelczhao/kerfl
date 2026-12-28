/**
 * Makes a signing identity with scripts/make-signing-identity.sh and signs two builds with it. The scripts run in a
 * repository of their own in the temp folder, with a keychain of their own there, so the login keychain is not touched
 * and macOS asks nothing.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const onMac = process.platform === "darwin";
const folder = mkdtempSync(join(tmpdir(), "kerfl-signing-test-"));
const keychain = join(folder, "test.keychain-db");
const config = join(folder, ".sign-identity");
const name = "KerfL Signing Test";
const id = "app.kerfl.test.signing";

function run(command: string[], env: Record<string, string> = {}) {
  const inherited = { ...process.env };
  delete inherited.KERFL_SIGN_IDENTITY;
  const { exitCode, stdout, stderr } = Bun.spawnSync(command, {
    cwd: folder,
    env: { ...inherited, KERFL_SIGN_KEYCHAIN: keychain, ...env },
    timeout: 20_000,
  });
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

/** Signs a copy of one of macOS's small programs the way build-app.sh signs the engine, as one build of it. */
function build(program: string, env: Record<string, string> = {}) {
  const path = join(folder, `${program}-build`);
  cpSync(`/usr/bin/${program}`, path);
  const signed = run(["bash", "-euc", `. scripts/signing.sh; choose_identity; sign --identifier ${id} "$0"`, path], env);
  if (signed.exitCode !== 0) throw new Error(signed.stderr);
  const requirement = run(["codesign", "-d", "-r-", path]).stdout.replace(/^(# )?designated => /, "").trim();
  return { path, requirement };
}

/** Whether macOS would take this build for the one the user allowed: it checks the requirement it kept from that one. */
const passesFor = (path: string, requirement: string) => run(["codesign", "--verify", `-R=${requirement}`, path]).exitCode === 0;

beforeAll(() => {
  if (!onMac) return;
  cpSync(join(import.meta.dir, "../scripts"), join(folder, "scripts"), { recursive: true });
  cpSync(join(import.meta.dir, "../mac"), join(folder, "mac"), { recursive: true });
  run(["git", "init", "--quiet"]);
  run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "--allow-empty", "-m", "test"]);
  run(["security", "create-keychain", "-p", "test", keychain]);
  const made = run(["bash", "scripts/make-signing-identity.sh", "--no-first-signature", name]);
  if (made.exitCode !== 0) throw new Error(made.stderr);
  // Lets codesign use the key without a dialog, which takes the keychain's password.
  run(["security", "set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", "test", keychain]);
}, 60_000);

afterAll(() => {
  if (existsSync(keychain)) run(["security", "delete-keychain", keychain]);
  rmSync(folder, { recursive: true, force: true });
});

test.if(onMac)("two builds signed with the identity are one program to macOS", () => {
  expect(readFileSync(config, "utf8")).toBe(`${name}\n`);
  const first = build("true");
  const second = build("false");
  expect(first.requirement).toMatch(/^identifier "app\.kerfl\.test\.signing" and certificate (leaf|root) = H"[0-9a-f]{40}"$/);
  expect(second.requirement).toBe(first.requirement);
  expect(passesFor(second.path, first.requirement)).toBe(true);
});

test.if(onMac)("two builds signed ad hoc are different programs to macOS", () => {
  const first = build("true", { KERFL_SIGN_IDENTITY: "-" });
  const second = build("false", { KERFL_SIGN_IDENTITY: "-" });
  expect(first.requirement).toMatch(/^cdhash H"/);
  expect(passesFor(second.path, first.requirement)).toBe(false);
});

test.if(onMac)("a configured identity that is missing stops the build instead of signing it ad hoc", () => {
  expect(() => build("true", { KERFL_SIGN_IDENTITY: "Nobody" })).toThrow('There is no signing identity "Nobody" in the keychain.');
});

test.if(onMac)("making the identity again keeps the one there is", () => {
  const before = run(["security", "find-identity", "-p", "codesigning", keychain]).stdout;
  const again = run(["bash", "scripts/make-signing-identity.sh", "--no-first-signature", name]);
  expect(again.stdout).toContain(`"${name}" is already in your keychain`);
  expect(run(["security", "find-identity", "-p", "codesigning", keychain]).stdout).toBe(before);
});

test.if(onMac)("KerfL Screen is signed by the next build when its signature was refused in this one", () => {
  const bin = join(folder, "bin");
  const refuse = join(folder, "refuse");
  mkdirSync(bin);
  const standIn = (program: string, script: string) => {
    writeFileSync(join(bin, program), `#!/bin/bash\n${script}\n`);
    chmodSync(join(bin, program), 0o755);
  };
  // The compilers and iconutil only leave a small program where their output goes, which keeps this quick.
  const compile = `while [ $# -gt 1 ]; do case "$1" in -o|--outfile) cp /usr/bin/true "$2" ;; esac; shift; done`;
  for (const program of ["bun", "swiftc", "iconutil"]) standIn(program, compile);
  standIn("codesign", `if [ -e "${refuse}" ]; then echo "errSecInternalComponent" >&2; exit 1; fi\nexec /usr/bin/codesign "$@"`);
  const installed = join(folder, "installed", "KerfL.app");
  const buildApp = () =>
    run(["bash", "scripts/build-app.sh"], { PATH: `${bin}:${process.env.PATH}`, KERFL_APP_DIR: join(folder, "installed") });

  writeFileSync(refuse, "");
  expect(buildApp().exitCode).not.toBe(0);
  expect(existsSync(installed)).toBe(false);

  rmSync(refuse);
  expect(buildApp().exitCode).toBe(0);
  const screen = join(installed, "Contents", "Helpers", "KerfL Screen.app");
  expect(run(["codesign", "-d", "-r-", screen]).stdout).toContain('identifier "app.kerfl.screen" and certificate');
  expect(run(["codesign", "--verify", "--strict", screen]).exitCode).toBe(0);
});
