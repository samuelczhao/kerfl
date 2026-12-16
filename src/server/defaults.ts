import type { Effort, Vendor } from "./types.ts";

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
