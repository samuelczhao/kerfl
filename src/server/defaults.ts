import { EFFORTS, type Account, type Effort, type Vendor } from "./types.ts";

export interface ModelChoice {
  model: string | null;
  effort: Effort | null;
}

/**
 * The model and effort a new Claude session starts on: the strongest model for sessions the user starts,
 * Opus for sub-sessions. Family aliases follow each family's newest model. Other vendors keep their own defaults.
 */
const STARTING_MODEL: Partial<Record<Vendor, { main: ModelChoice; sub: ModelChoice }>> = {
  claude: {
    main: { model: "fable", effort: "xhigh" },
    sub: { model: "opus", effort: "xhigh" },
  },
};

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
export function mappedModels(account: Pick<Account, "vendor" | "env">): Record<string, string> {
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

/** Whether an account is meant to run a model under this name: one of those it maps, or any when it maps none. */
export function offers(mapped: Record<string, string>, model: string): boolean {
  return model in mapped || !Object.keys(mapped).some((name) => name !== "");
}

/**
 * The starting model for a vendor, or null when KerfL leaves it to the vendor's app. On an account that maps some of the
 * names to other models it is one of those, so that a session never starts on a model the user did not choose to pay for.
 */
export function startingModel(vendor: Vendor, subSession: boolean, account?: Pick<Account, "vendor" | "env">): ModelChoice | null {
  const choice = STARTING_MODEL[vendor]?.[subSession ? "sub" : "main"];
  if (!choice) return null;
  const mapped = account ? mappedModels(account) : {};
  if (offers(mapped, choice.model!)) return choice;
  return { ...choice, model: ["opus", "sonnet", "haiku", "fable"].find((name) => name in mapped)! };
}

/** The name to run KerfL's own small jobs under, such as titles: the smallest model, or the smallest one the account maps. */
export function smallModel(account: Pick<Account, "vendor" | "env">): string {
  const mapped = mappedModels(account);
  return offers(mapped, "haiku") ? "haiku" : ["sonnet", "opus", "fable"].find((name) => name in mapped)!;
}

/** The models KerfL offers for each vendor, as [value, name]. A vendor with none runs on its app's own default. */
export const MODEL_CHOICES: Partial<Record<Vendor, [string, string][]>> = {
  claude: [
    ["fable", "Fable"],
    ["opus", "Opus"],
    ["sonnet", "Sonnet"],
    ["haiku", "Haiku"],
  ],
  codex: [],
};

/**
 * Checks a model and effort a lead asked for against what KerfL offers for the vendor, on the account when it is given;
 * one left out comes back undefined.
 * @throws {Error} naming the valid choices when one is not among them.
 */
export function checkChoice(vendor: Vendor, wanted: { model?: string; effort?: string }, account?: Account): { model?: string; effort?: Effort } {
  const mapped = account ? mappedModels(account) : {};
  const models = (MODEL_CHOICES[vendor] ?? []).map(([value]) => value).filter((value) => offers(mapped, value));
  if (wanted.model !== undefined && !models.includes(wanted.model)) {
    const valid = models.length > 0 ? `Valid models for ${vendor}: ${models.join(", ")}.` : `KerfL offers no choice of model for ${vendor}, so leave model out.`;
    throw new Error(`Unknown model for ${vendor}: ${wanted.model}. ${valid}`);
  }
  if (wanted.effort !== undefined && !(EFFORTS as readonly string[]).includes(wanted.effort)) {
    throw new Error(`Unknown effort for ${vendor}: ${wanted.effort}. Valid efforts for ${vendor}: ${EFFORTS.join(", ")}.`);
  }
  return { model: wanted.model, effort: wanted.effort as Effort | undefined };
}
