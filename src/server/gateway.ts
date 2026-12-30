import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Account, TurnOutcome } from "./types.ts";

/**
 * A company between a vendor's CLI and the model, such as OpenRouter, that an account's requests go through instead of
 * straight to the vendor. It has its own bill, its own models and its own ways to say no, and no plan to run out of.
 */
export interface Gateway {
  /** Where it answers, such as "openrouter.ai", or null when that cannot be told. */
  host: string | null;
  /** Its whole address, or null likewise. */
  url: string | null;
  /** The model Codex is set to in its own folder. */
  model?: string;
}

/** The vendors' own addresses, which are no gateway. */
const ANTHROPIC = /(^|\.)anthropic\.com$/;
const OPENAI = /(^|\.)(openai|chatgpt)\.com$/;

/** What was found for each account of `config.json`, which KerfL reads once, when it starts. */
const found = new WeakMap<Account, Gateway | null>();

/** The folder Codex keeps an account's login, settings and conversations in. */
export function codexHome(account: Account, home = homedir()): string {
  const named = account.env?.CODEX_HOME;
  return typeof named === "string" && named ? named : (account.configDir ?? join(home, ".codex"));
}

/**
 * The gateway an account goes through, or null for a login or a key of the vendor itself. Claude Code is sent to one by
 * the account's `env`, and Codex by the `config.toml` in the account's folder; Codex ignores `OPENAI_BASE_URL`. `home` is
 * where the folder of an account without a `configDir` is.
 */
export function gatewayOf(account: Account, home = homedir()): Gateway | null {
  let gateway = found.get(account);
  if (gateway === undefined) {
    gateway = account.vendor === "claude" ? byVariable(account) : account.vendor === "codex" ? byCodexConfig(codexHome(account, home)) : null;
    found.set(account, gateway);
  }
  return gateway;
}

function byVariable(account: Account): Gateway | null {
  const address = account.env?.ANTHROPIC_BASE_URL;
  if (!address) return null;
  const url = typeof address === "string" ? URL.parse(address) : null;
  return url && ANTHROPIC.test(url.hostname) ? null : { host: url?.host || null, url: url?.href ?? null };
}

/**
 * Reads where Codex is sent in its folder: to a provider of the user's own, or with OpenAI's to another address. The key
 * is not in there: Codex takes it from a variable or a command.
 */
function byCodexConfig(folder: string): Gateway | null {
  let config: Record<string, any>;
  try {
    config = Bun.TOML.parse(readFileSync(join(folder, "config.toml"), "utf8")) as Record<string, any>;
  } catch {
    return null;
  }
  const provider = typeof config.model_provider === "string" ? config.model_provider : "openai";
  const address = provider === "openai" ? config.openai_base_url : config.model_providers?.[provider]?.base_url;
  if (provider === "openai" && !address) return null;
  const url = URL.parse(String(address ?? ""));
  if (url && OPENAI.test(url.hostname)) return null;
  return { host: url?.host || null, url: url?.href ?? null, ...(typeof config.model === "string" ? { model: config.model } : {}) };
}

/**
 * Whether sessions move to the account and away from it by themselves. A gateway is paid by use and may pass prompts to
 * companies the user did not think of, so it is in the pool only when `failover` says so.
 */
export function inPool(account: Account): boolean {
  return account.failover ?? gatewayOf(account) === null;
}

/**
 * Whether a session on the account can have Auto. Claude Code has a Claude model judge each step in it. Behind a gateway
 * that is whatever model the account maps Sonnet to, and from February 16, 2027 Claude Code refuses the steps instead.
 */
export function hasAuto(account: Account): boolean {
  return account.vendor !== "claude" || gatewayOf(account) === null;
}

/** What Claude Code counts on where nothing says how much a conversation may hold. */
const CLAUDE_CONTEXT = 1_000_000;

/**
 * How many tokens Claude Code lets a conversation on the account grow to before it summarizes it. On a model that takes
 * less, a long conversation fails first. Null for Codex, which has settings of its own, and when KerfL cannot tell.
 */
export function contextLimit(account: Account): number | null {
  if (account.vendor !== "claude") return null;
  const given = account.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
  if (!given) return CLAUDE_CONTEXT;
  const tokens = typeof given === "string" ? Number(given) : Number.NaN;
  return tokens > 0 ? tokens : null;
}

/** What an account really runs for each name of a model, "" for none picked. A name that is not in it means what it says. */
export function realModels(account: Account): Record<string, string> {
  const configured = account.vendor === "codex" ? gatewayOf(account)?.model : undefined;
  return configured ? { "": configured } : mappedModels(account);
}

/** The variables that have Claude Code run another model under one of its own names. */
const MAPPED_BY: Record<string, string> = {
  fable: "ANTHROPIC_DEFAULT_FABLE_MODEL",
  opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
};
/** Claude Code takes this off a model's name before it asks for the model. */
const WIDE_CONTEXT = /\[1m\]$/i;

/**
 * What an account runs under Claude Code's names for models, where its `env` says that is something else: each name with
 * the real one. A name that is not in it means what it says. "" is what runs when no model is picked, once any is mapped.
 */
export function mappedModels(account: Account): Record<string, string> {
  if (account.vendor !== "claude") return {};
  const given = (variable: string) => {
    const value = account.env?.[variable];
    return typeof value === "string" ? value.trim().replace(WIDE_CONTEXT, "") : "";
  };
  const mapped = Object.fromEntries(Object.entries(MAPPED_BY).flatMap(([name, variable]) => (given(variable) ? [[name, given(variable)]] : [])));
  const usual = given("ANTHROPIC_MODEL") || "opus";
  const unpicked = mapped[usual] ?? (usual === "opus" ? undefined : usual);
  return unpicked ? { ...mapped, "": unpicked } : mapped;
}

/**
 * Whether an account is meant to run a model under this name. With the vendor itself every name works, mapped or not. A
 * gateway may not have the vendor's models, or have them at a price the user did not ask for, so once the account maps any
 * name only the mapped ones count there.
 */
export function offers(account: Account, model: string): boolean {
  const mapped = mappedModels(account);
  return gatewayOf(account) === null || model in mapped || !Object.keys(mapped).some((name) => name !== "");
}

/** What a CLI passes on of a gateway's no. */
export interface Refusal {
  /** The HTTP status, or null when the CLI got something it could not read. */
  status: number | null;
  /** The gateway's own words, or the CLI's where it keeps those to itself. */
  said: string;
  /** The model that was asked for, by its real name, or null when that is not known. */
  model: string | null;
}

/** The statuses after which the account cannot go on, whatever is asked. */
const ACCOUNT_REFUSED = new Set([401, 402, 403, 429]);
const SAID_CHARS = 300;

/** Says in plain words what went wrong at a gateway and what the user can do. None of it is a plan limit with a reset. */
export function gatewayTrouble({ status, said, model }: Refusal, gateway: Gateway): Extract<TurnOutcome, { status: "error" }> {
  const words = said.trim().replace(/\s+/g, " ");
  const quote = words ? ` It says: "${words.length > SAID_CHARS ? `${words.slice(0, SAID_CHARS - 1)}…` : words}"` : "";
  const name = model ?? "the model of this session";
  const noModel = status === 404 || (status === 400 && /\bmodel\b/i.test(words) && /not a valid|not found|unknown|does ?n[o']t exist|no such/i.test(words));
  const detail = () => {
    if (status === 402) return `No credit left at the gateway for this request (402).${quote} Add credit there, then retry.`;
    if (status === 429) return `The gateway's rate limit is reached (429).${quote} This is no plan limit, so KerfL does not know when it ends. Wait a while and retry, or pick another model.`;
    if (status === 401) return `The gateway does not accept this account's key (401).${quote} Check the key that config.json gives or names for it.`;
    if (status === 403) return `The gateway does not let this account's key do this (403).${quote} The key may have a spending limit of its own that is reached, or may not use this model.`;
    if (noModel) {
      const list = gateway.host === "openrouter.ai" ? " Models that take tools: https://openrouter.ai/models?supported_parameters=tools" : "";
      return (
        `The gateway cannot run ${name} (${status}). Either it has no model of that name, or none of the providers you allow there serves it with tool calls, which a coding agent always needs.` +
        `${quote} Check the name in config.json or pick another model.${list}`
      );
    }
    if (status !== null && status >= 500) return `The gateway, or the company that runs ${name} for it, failed (${status}).${quote} The request was tried several times. Retry later, or pick another model.`;
    if (status !== null) return `The gateway refused the request (${status}).${quote}`;
    return `The gateway sent an answer that could not be read.${quote} It may have failed in the middle of the answer; its own activity page can say why.`;
  };
  return { status: "error", detail: detail(), gateway: status !== null && ACCOUNT_REFUSED.has(status) ? "refused" : "failed" };
}
