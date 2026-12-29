import { gatewayOf, mappedModels, offers } from "./gateway.ts";
import { EFFORTS, type Account, type Effort, type Session, type Vendor } from "./types.ts";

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

/**
 * The starting model for a vendor, or null when KerfL leaves it to the vendor's app. On a gateway's account that maps some
 * of the names to other models it is one of those, so that a session never starts on a model the user did not choose to pay for.
 */
export function startingModel(vendor: Vendor, subSession: boolean, account?: Account): ModelChoice | null {
  const choice = STARTING_MODEL[vendor]?.[subSession ? "sub" : "main"];
  if (!choice) return null;
  if (!account || offers(account, choice.model!)) return choice;
  const mapped = mappedModels(account);
  return { ...choice, model: ["opus", "sonnet", "haiku", "fable"].find((name) => name in mapped)! };
}

/** The name to run KerfL's own small jobs under, such as titles: the smallest model, or the smallest one a gateway's account maps. */
export function smallModel(account: Account): string {
  const mapped = mappedModels(account);
  return offers(account, "haiku") ? "haiku" : ["sonnet", "opus", "fable"].find((name) => name in mapped)!;
}

/**
 * What a session's model becomes when it moves to another account of its vendor. One of Claude Code's names is kept where
 * the new account runs something under it. A model's full name means nothing across a gateway's door. In the place of one
 * that does not fit comes the starting model.
 */
export function modelAfterMove({ model, vendor, parentId }: Session, from: Account, to: Account): string | null {
  if (model === null) return null;
  const isName = (MODEL_CHOICES[vendor] ?? []).some(([value]) => value === model);
  const fits = isName ? offers(to, model) : !gatewayOf(from) && !gatewayOf(to);
  return fits ? model : (startingModel(vendor, parentId !== null, to)?.model ?? null);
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
  const models = (MODEL_CHOICES[vendor] ?? []).map(([value]) => value).filter((value) => !account || offers(account, value));
  if (wanted.model !== undefined && !models.includes(wanted.model)) {
    const valid = models.length > 0 ? `Valid models for ${vendor}: ${models.join(", ")}.` : `KerfL offers no choice of model for ${vendor}, so leave model out.`;
    throw new Error(`Unknown model for ${vendor}: ${wanted.model}. ${valid}`);
  }
  if (wanted.effort !== undefined && !(EFFORTS as readonly string[]).includes(wanted.effort)) {
    throw new Error(`Unknown effort for ${vendor}: ${wanted.effort}. Valid efforts for ${vendor}: ${EFFORTS.join(", ")}.`);
  }
  return { model: wanted.model, effort: wanted.effort as Effort | undefined };
}
