import type { GatewayModel } from "../server/model-list.ts";

export function compactTokens(tokens: number): string {
  return tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M` : tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

/** A price for a million tokens, such as "$0.60", or a dash where the gateway's list gives no fixed one. */
export function priceWords(price: number | null): string {
  if (price === null) return "–";
  return price === 0 ? "free" : `$${price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
}

/** Warns of a model that takes less than the account's agent lets a conversation grow to, or null for one that takes enough. */
export function shortContextWords({ context }: GatewayModel, limit: number | null): string | null {
  if (context === null || limit === null || context >= limit) return null;
  return `Holds less than the ${compactTokens(limit)} this account counts on: a long conversation fails here`;
}

/** Whether every word the user typed is somewhere in the texts of an entry, in any order. */
export function matches(typed: string, ...texts: string[]): boolean {
  const all = texts.join(" ").toLowerCase();
  return typed.toLowerCase().split(/\s+/).every((word) => all.includes(word));
}

export interface ModelGroup {
  title: string;
  models: GatewayModel[];
}

/**
 * Models by the company that made them, which is the first part of an id such as "z-ai/glm-5.3". A group is called what
 * most names in it start with, as in "Z.ai: GLM 5.3", since an id alone can hide who that is. Models keep their order.
 */
export function byCompany(models: GatewayModel[]): ModelGroup[] {
  const groups = new Map<string, GatewayModel[]>();
  for (const model of models) {
    const company = model.id.includes("/") ? model.id.slice(0, model.id.indexOf("/")).replace(/^~/, "") : "";
    groups.set(company, [...(groups.get(company) ?? []), model]);
  }
  const titled = [...groups].map(([company, members]) => ({ title: company ? companyName(members) ?? company : "Others", models: members }));
  return titled.sort((a, b) => a.title.localeCompare(b.title, "en", { sensitivity: "base" }));
}

function companyName(models: GatewayModel[]): string | null {
  const counts = new Map<string, number>();
  for (const { name } of models) {
    const end = name.indexOf(": ");
    if (end > 0) counts.set(name.slice(0, end), (counts.get(name.slice(0, end)) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}
