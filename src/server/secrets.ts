import type { Account, SecretSource } from "./types.ts";

/** Long enough to answer macOS when it asks whether the item may be read. */
const KEYCHAIN_TIMEOUT_MS = 60_000;
/** What `security` exits with when there is no such item. */
const NO_SUCH_ITEM = 44;
/** A shorter secret is not looked for in what an agent prints, where it would turn up inside ordinary words. */
const SHORTEST_HIDDEN = 8;
const HIDDEN = "[hidden by KerfL]";

/** Every secret read so far, longest first, as it is and as it is written inside JSON. */
let known: string[] = [];

/** Whether a value in an account's `env` says where the value comes from instead of holding it. */
export function isSecretSource(value: unknown): value is SecretSource {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 1) return false;
  const [[from, name]] = Object.entries(value) as [[string, unknown]];
  return (from === "keychain" || from === "variable") && typeof name === "string" && name.trim() !== "";
}

/** Whether an account's `env` names a value that has to be looked up before its CLI can be started. */
export function namesSecrets(account: Account): boolean {
  return Object.values(account.env ?? {}).some((value) => typeof value !== "string");
}

/**
 * The account with each value its `env` only names looked up, ready for its CLI to be started. They are read again for
 * every start, so a key that was replaced counts from the next one on. An account that names none comes back as it is.
 * @throws {Error} saying which value of which account could not be had, and why. It never holds a value.
 */
export async function withSecrets(account: Account): Promise<Account> {
  if (!namesSecrets(account)) return account;
  const read = Object.entries(account.env!).map(async ([name, value]) => {
    if (typeof value === "string") return [name, value];
    const found = "keychain" in value ? await fromKeychain(value.keychain) : fromEnvironment(value.variable);
    if ("why" in found) throw new Error(`KerfL could not get ${name} for the account "${account.label ?? account.id}": ${found.why}`);
    remember(found.value);
    return [name, found.value];
  });
  return { ...account, env: Object.fromEntries(await Promise.all(read)) };
}

type Found = { value: string } | { why: string };

/** Asks macOS's own `security` for the password of an item in the login Keychain. */
async function fromKeychain(item: string): Promise<Found> {
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
  let proc;
  try {
    proc = Bun.spawn(["security", "find-generic-password", "-s", item, "-w"], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: KEYCHAIN_TIMEOUT_MS });
  } catch {
    return { why: `the Keychain item "${item}" could not be read, because macOS's security command is not there.` };
  }
  const value = (await new Response(proc.stdout).text()).replace(/\r?\n$/, "");
  const exitCode = await proc.exited;
  if (exitCode === NO_SUCH_ITEM) return { why: `there is no item "${item}" in the Keychain.` };
  if (proc.signalCode) return { why: `the Keychain did not give out "${item}" within a minute. macOS may have been asking whether it may be read.` };
  if (exitCode !== 0) return { why: `the Keychain did not give out "${item}" (security exited ${exitCode}). It may be locked.` };
  return value ? { value } : { why: `the Keychain item "${item}" is empty.` };
}

function fromEnvironment(variable: string): Found {
  const value = process.env[variable];
  return value ? { value } : { why: `the variable ${variable} is not set where KerfL's engine runs.` };
}

function remember(secret: string): void {
  if (secret.length < SHORTEST_HIDDEN || known.includes(secret)) return;
  known = [...new Set([...known, secret, JSON.stringify(secret).slice(1, -1)])].sort((a, b) => b.length - a.length);
}

/** Whether a value is one that `withSecrets` looked up. */
export function wasLookedUp(value: unknown): boolean {
  return typeof value === "string" && known.includes(value);
}

/** Takes every secret read so far out of what a CLI printed, before any of it is kept, logged or shown. */
export function hideSecrets(printed: string): string {
  return known.reduce((text, secret) => text.replaceAll(secret, HIDDEN), printed);
}
