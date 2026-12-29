import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { codexHome } from "./gateway.ts";
import { childEnv } from "./spawn.ts";
import type { Account, AccountIdentity, Vendor } from "./types.ts";

const UNKNOWN: AccountIdentity = { email: null, plan: null, loggedIn: null };
const DEFAULT_DIRS: Partial<Record<Vendor, string>> = { claude: ".claude", codex: ".codex" };
const STATUS_TIMEOUT_MS = 15_000;

/** The folder an account's login lives in, written the way a person would type it (`~/.claude-b`). */
export function accountFolder(account: Account, home = homedir()): string | null {
  const dir = account.configDir ?? (DEFAULT_DIRS[account.vendor] ? join(home, DEFAULT_DIRS[account.vendor]!) : null);
  if (!dir) return null;
  return dir.startsWith(home) ? `~${dir.slice(home.length)}` : dir;
}

/**
 * Asks the vendor's own tooling who an account is logged in as. Every field is null when it cannot be
 * told, which is the normal answer for an API-key account.
 */
export async function readIdentity(account: Account): Promise<AccountIdentity> {
  try {
    if (account.vendor === "claude") return await claudeIdentity(account);
    if (account.vendor === "codex") return await codexIdentity(account);
  } catch {
    return UNKNOWN;
  }
  return UNKNOWN;
}

async function claudeIdentity(account: Account): Promise<AccountIdentity> {
  const extra = account.configDir ? { CLAUDE_CONFIG_DIR: account.configDir } : undefined;
  const proc = Bun.spawn(["claude", "auth", "status"], {
    env: childEnv(account, extra),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: STATUS_TIMEOUT_MS,
  });
  const status = JSON.parse(await new Response(proc.stdout).text()) as Record<string, unknown>;
  return {
    email: typeof status.email === "string" ? status.email : null,
    plan: typeof status.subscriptionType === "string" ? status.subscriptionType : null,
    loggedIn: typeof status.loggedIn === "boolean" ? status.loggedIn : null,
    org: typeof status.orgId === "string" ? status.orgId : null,
    loginOrg: typeof status.storedLoginOrganizationUuid === "string" ? status.storedLoginOrganizationUuid : null,
  };
}

/** Codex has no "who am I" command; the login file's ID token names the email and plan. Only those two claims are read. */
async function codexIdentity(account: Account): Promise<AccountIdentity> {
  const dir = codexHome(account);
  let auth: Record<string, any>;
  try {
    auth = JSON.parse(await readFile(join(dir, "auth.json"), "utf8"));
  } catch {
    return { email: null, plan: null, loggedIn: account.env ? null : false };
  }
  const idToken = auth.tokens?.id_token;
  if (typeof idToken !== "string") return { email: null, plan: null, loggedIn: null };
  const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, any>;
  const plan = claims["https://api.openai.com/auth"]?.chatgpt_plan_type;
  return {
    email: typeof claims.email === "string" ? claims.email : null,
    plan: typeof plan === "string" ? plan : null,
    loggedIn: true,
  };
}
