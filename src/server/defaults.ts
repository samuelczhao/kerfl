import { EFFORTS, type Effort, type Vendor } from "./types.ts";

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

/** The starting model for a vendor, or null when KerfL leaves it to the vendor's app. */
export function startingModel(vendor: Vendor, subSession: boolean): ModelChoice | null {
  const choice = STARTING_MODEL[vendor];
  if (!choice) return null;
  return subSession ? choice.sub : choice.main;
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
 * Checks a model and effort a lead asked for against what KerfL offers for the vendor; one left out comes back undefined.
 * @throws {Error} naming the valid choices when one is not among them.
 */
export function checkChoice(vendor: Vendor, wanted: { model?: string; effort?: string }): { model?: string; effort?: Effort } {
  const models = (MODEL_CHOICES[vendor] ?? []).map(([value]) => value);
  if (wanted.model !== undefined && !models.includes(wanted.model)) {
    const valid = models.length > 0 ? `Valid models for ${vendor}: ${models.join(", ")}.` : `KerfL offers no choice of model for ${vendor}, so leave model out.`;
    throw new Error(`Unknown model for ${vendor}: ${wanted.model}. ${valid}`);
  }
  if (wanted.effort !== undefined && !(EFFORTS as readonly string[]).includes(wanted.effort)) {
    throw new Error(`Unknown effort for ${vendor}: ${wanted.effort}. Valid efforts for ${vendor}: ${EFFORTS.join(", ")}.`);
  }
  return { model: wanted.model, effort: wanted.effort as Effort | undefined };
}
