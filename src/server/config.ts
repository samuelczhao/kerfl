import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { VENDORS, type Account } from "./types.ts";

export interface Config {
  port: number;
  accounts: Account[];
}

export function switchboardHome(): string {
  return process.env.SWITCHBOARD_HOME ?? join(homedir(), ".switchboard");
}

/** Accounts found on this machine: the default Claude and Codex logins, plus any `~/.claude-*` account folders. */
export function detectAccounts(home = homedir()): Account[] {
  const accounts: Account[] = [];
  if (existsSync(join(home, ".claude"))) accounts.push({ id: "claude-a", vendor: "claude", label: "Claude A" });
  for (const suffix of ["b", "c", "d"]) {
    const dir = join(home, `.claude-${suffix}`);
    if (existsSync(dir)) accounts.push({ id: `claude-${suffix}`, vendor: "claude", label: `Claude ${suffix.toUpperCase()}`, configDir: dir });
  }
  if (existsSync(join(home, ".codex"))) accounts.push({ id: "codex-a", vendor: "codex", label: "Codex A" });
  return accounts;
}

/**
 * Reads `config.json` from the Switchboard home, writing one from the detected accounts on first run.
 * The file may hold API keys in an account's `env`, so it is kept readable by the owner only.
 */
export function loadConfig(): Config {
  const home = switchboardHome();
  const path = join(home, "config.json");
  if (!existsSync(path)) {
    mkdirSync(home, { recursive: true });
    writeFileSync(path, `${JSON.stringify({ port: 4455, accounts: detectAccounts() }, null, 2)}\n`);
  }
  chmodSync(path, 0o600);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Config>;
  const accounts = (parsed.accounts ?? []).filter((account) => VENDORS.includes(account.vendor));
  if (accounts.length === 0) throw new Error(`No accounts in ${path}. Add at least one.`);
  return { port: parsed.port ?? 4455, accounts };
}
