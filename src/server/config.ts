import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isSecretSource } from "./secrets.ts";
import { VENDORS, type Account } from "./types.ts";

/** Where KerfL listens unless `config.json` says otherwise. */
export const DEFAULT_PORT = 4455;

export interface Config {
  port: number;
  accounts: Account[];
}

/** What KerfL does for its work while the lid of a laptop is closed. */
export interface LidClosed {
  /** Whether the Mac stays awake then. On AC power only, unless `onBattery` says otherwise. */
  keepAwake: boolean;
  onBattery: boolean;
  /** Below this many percent of battery the Mac sleeps all the same. */
  batteryFloor: number;
}

/** All of `config.json`. */
export interface Settings extends Config {
  lidClosed: LidClosed;
  /** How many of one session's sub-sessions can be at work at the same time before it can start no more. */
  subSessionsAtOnce: number;
  /** How many minutes a card that asks for a step waits before KerfL answers no to it, or null for as long as it takes. */
  approvalWaitMinutes: number | null;
}

/** A closed laptop awake on battery drains, and gets hot in a bag, so that is for the user to choose. */
const LID_CLOSED: LidClosed = { keepAwake: true, onBattery: false, batteryFloor: 30 };
/** The lowest floor KerfL takes: with its sleep switched off, a Mac does not save itself when the battery runs empty. */
const LOWEST_BATTERY_FLOOR = 10;

/**
 * Only there to stop a lead that starts sub-sessions without end, so it is well above what a lead runs in ordinary work.
 * Each one at work uses the plan, a few hundred MB of memory, and whatever its tests and builds take.
 */
export const SUB_SESSIONS_AT_ONCE = 12;

export function kerflHome(): string {
  return process.env.KERFL_HOME ?? join(homedir(), ".kerfl");
}

/** Accounts found on this machine: the default Claude and Codex logins, plus any `~/.claude-*` account folders. */
export function detectAccounts(home = homedir()): Account[] {
  const accounts: Account[] = [];
  if (existsSync(join(home, ".claude"))) accounts.push({ id: "claude-a", vendor: "claude" });
  for (const suffix of ["b", "c", "d"]) {
    const dir = join(home, `.claude-${suffix}`);
    if (existsSync(dir)) accounts.push({ id: `claude-${suffix}`, vendor: "claude", configDir: dir });
  }
  if (existsSync(join(home, ".codex"))) accounts.push({ id: "codex-a", vendor: "codex" });
  return accounts;
}

/** Reads `lidClosed` from `config.json`. A value KerfL cannot use is named in the log and left at its default. */
export function readLidClosed(raw: unknown): LidClosed {
  const given = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const settings = { ...LID_CLOSED };
  const refuse = (name: keyof LidClosed, wanted: string) => console.error(`config.json: lidClosed.${name} has to be ${wanted}. KerfL uses ${settings[name]}.`);
  for (const name of ["keepAwake", "onBattery"] as const) {
    if (typeof given[name] === "boolean") settings[name] = given[name];
    else if (given[name] !== undefined) refuse(name, "true or false");
  }
  const floor = given.batteryFloor;
  if (typeof floor === "number" && floor >= LOWEST_BATTERY_FLOOR && floor <= 100) settings.batteryFloor = floor;
  else if (floor !== undefined) refuse("batteryFloor", `a number from ${LOWEST_BATTERY_FLOOR} to 100`);
  return settings;
}

/** Reads `subSessionsAtOnce` from `config.json`. A value KerfL cannot use is named in the log and left at its default. */
export function readSubSessionsAtOnce(raw: unknown): number {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) return raw;
  if (raw !== undefined) console.error(`config.json: subSessionsAtOnce has to be a whole number from 1. KerfL uses ${SUB_SESSIONS_AT_ONCE}.`);
  return SUB_SESSIONS_AT_ONCE;
}

/** Reads `approvalWaitMinutes` from `config.json`. A value KerfL cannot use is named in the log and sets no limit. */
export function readApprovalWaitMinutes(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) return raw;
  if (raw !== undefined && raw !== null) console.error("config.json: approvalWaitMinutes has to be a whole number from 1. KerfL sets no limit.");
  return null;
}

/**
 * Reads `accounts` from `config.json`, without those of vendors KerfL does not know. An account with a value in its `env`
 * that KerfL cannot use is left out, since without its key it could run on another login. What is wrong is named in the
 * log, never the value.
 */
export function readAccounts(raw: unknown): Account[] {
  const given = (Array.isArray(raw) ? raw : []).filter((account): account is Account => VENDORS.includes(account?.vendor));
  return given.flatMap((account) => {
    const env = Object.entries(account.env ?? {}).map(([name, value]) => [name, typeof value === "number" || typeof value === "boolean" ? String(value) : value] as const);
    const wrong = env.find(([, value]) => typeof value !== "string" && !isSecretSource(value));
    if (wrong) {
      console.error(`config.json: env.${wrong[0]} of account ${account.id} has to be a text, {"keychain": "<item>"} or {"variable": "<name>"}. KerfL leaves this account out.`);
      return [];
    }
    const read: Account = { ...account, ...(account.env ? { env: Object.fromEntries(env) } : {}) };
    if (account.failover !== undefined && typeof account.failover !== "boolean") {
      console.error(`config.json: failover of account ${account.id} has to be true or false. KerfL uses false.`);
      read.failover = false;
    }
    return [read];
  });
}

/**
 * Reads `config.json` from the KerfL home, writing one from the detected accounts on first run.
 * The file may hold API keys in an account's `env`, so it is kept readable by the owner only.
 */
export function loadConfig(): Settings {
  const home = kerflHome();
  const path = join(home, "config.json");
  if (!existsSync(path)) {
    mkdirSync(home, { recursive: true });
    writeFileSync(path, `${JSON.stringify({ port: DEFAULT_PORT, accounts: detectAccounts() }, null, 2)}\n`);
  }
  chmodSync(path, 0o600);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Settings>;
  const accounts = readAccounts(parsed.accounts);
  if (accounts.length === 0) throw new Error(`No accounts KerfL can use in ${path}. Add at least one.`);
  return {
    port: parsed.port ?? DEFAULT_PORT,
    accounts,
    lidClosed: readLidClosed(parsed.lidClosed),
    subSessionsAtOnce: readSubSessionsAtOnce(parsed.subSessionsAtOnce),
    approvalWaitMinutes: readApprovalWaitMinutes(parsed.approvalWaitMinutes),
  };
}
