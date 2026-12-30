import { contextLimit, gatewayOf } from "./gateway.ts";
import type { Account } from "./types.ts";

/** A model of a gateway that an agent can work with, as the gateway's own list describes it. */
export interface GatewayModel {
  id: string;
  name: string;
  /** How many tokens a conversation may hold there, or null when the list does not say. */
  context: number | null;
  /** Dollars for a million tokens the model reads, or null when the list gives no fixed price. */
  priceIn: number | null;
  /** The same for a million tokens it writes. */
  priceOut: number | null;
}

/** What the model menu knows of the gateway an account goes through. */
export interface ModelList {
  /** The models that take tools, by id. Empty when the list could not be had. */
  models: GatewayModel[];
  /** When the gateway gave the list, in ms, or null when there is none. */
  readAt: number | null;
  /** Why the gateway gave no list when it was last asked, as the end of a sentence, or null. `models` may be from before. */
  problem: string | null;
  /** How many tokens the account's agent lets a conversation grow to before it summarizes, or null when that is not known. */
  contextLimit: number | null;
}

/** How long a list is kept before the gateway is asked again. New models come out every few days, prices change less often. */
const KEPT_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 15_000;
/** The name goes to a CLI as an argument, so one that starts with a dash or holds a space is none that KerfL can use. */
const USABLE_ID = /^[^\s-]\S{0,199}$/;
/** Where a model answers a conversation. One that is served elsewhere only, such as in batches, is of no use to an agent. */
const CONVERSES = /\/(messages|responses|chat\/completions)$/;

/**
 * Where a gateway gives the list of its models: beside the address its account's CLI sends messages to. Whatever the
 * address holds of a login or a key stays out. Null when the address is not known.
 */
export function listAddress(account: Account): string | null {
  const url = URL.parse(gatewayOf(account)?.url ?? "");
  if (!url) return null;
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}${account.vendor === "codex" ? "" : "/v1"}/models`;
}

/** Dollars per token, as the list writes them, for a million tokens. A router's price is below zero: it depends on the model it picks. */
function perMillion(price: unknown): number | null {
  const dollars = typeof price === "string" && price.trim() ? Number(price) : price;
  return typeof dollars === "number" && dollars >= 0 && Number.isFinite(dollars) ? Number((dollars * 1_000_000).toPrecision(6)) : null;
}

/**
 * Reads the models an agent can work with out of a gateway's list, in the form OpenRouter gives it.
 * @throws {Error} whose message ends a sentence about the gateway, when the answer is no such list or names no such model.
 */
export function readModels(answer: unknown): GatewayModel[] {
  const given = (answer as { data?: unknown } | null)?.data;
  if (!Array.isArray(given)) throw new Error("its answer is not a list of models");
  const entries = given.filter((entry): entry is Record<string, any> => typeof entry?.id === "string" && USABLE_ID.test(entry.id));
  if (!entries.some((entry) => Array.isArray(entry.supported_parameters))) throw new Error("its list does not say which models take tools");
  const usable = entries.filter(({ supported_parameters: takes, endpoints }) => {
    const converses = !Array.isArray(endpoints) || endpoints.length === 0 || endpoints.some((path) => CONVERSES.test(String(path)));
    return Array.isArray(takes) && takes.includes("tools") && converses;
  });
  if (usable.length === 0) throw new Error("its list has no model that takes tools");
  const models = usable.map(({ id, name, context_length: context, pricing }): GatewayModel => ({
    id,
    name: typeof name === "string" && name.trim() ? name.trim() : id,
    context: typeof context === "number" && context > 0 ? context : null,
    priceIn: perMillion(pricing?.prompt),
    priceOut: perMillion(pricing?.completion),
  }));
  return [...new Map(models.map((model) => [model.id, model])).values()].sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
}

/**
 * The lists of models the gateways give, each read when the user first opens a menu there and kept for a day. A gateway is
 * asked without a key and without anything about the user, so one that wants a key for its list gives none.
 */
export class ModelLists {
  private readonly kept = new Map<string, { models: GatewayModel[]; readAt: number }>();
  /** The requests under way, by address: menus that open meanwhile wait for the same one. */
  private readonly asking = new Map<string, Promise<void>>();

  constructor(
    private readonly ask: (url: string, init: RequestInit) => Promise<Response> = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** The list for an account on a gateway. With `again` the gateway is asked now, whatever is kept. It never throws. */
  async of(account: Account, again = false): Promise<ModelList> {
    const limit = contextLimit(account);
    const address = listAddress(account);
    if (!address) return { models: [], readAt: null, problem: "KerfL does not know its address", contextLimit: limit };
    const before = this.kept.get(address);
    let problem: string | null = null;
    if (again || !before || this.now() - before.readAt >= KEPT_MS) {
      try {
        await this.read(address);
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error);
      }
    }
    const { models, readAt } = this.kept.get(address) ?? { models: [], readAt: null };
    return { models, readAt, problem, contextLimit: limit };
  }

  private read(address: string): Promise<void> {
    const underWay = this.asking.get(address);
    if (underWay) return underWay;
    const reading = this.request(address)
      .then((models) => void this.kept.set(address, { models, readAt: this.now() }))
      .finally(() => this.asking.delete(address));
    this.asking.set(address, reading);
    return reading;
  }

  private async request(address: string): Promise<GatewayModel[]> {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const cutShort = (otherwise: string) => new Error(signal.aborted ? `it gave no answer within ${TIMEOUT_MS / 1000} seconds` : otherwise);
    const response = await this.ask(address, { signal, headers: { accept: "application/json" } }).catch(() => {
      throw cutShort("it could not be reached");
    });
    if (!response.ok) {
      const wantsKey = response.status === 401 || response.status === 403;
      throw new Error(wantsKey ? `it wants a key for its list, and KerfL sends none (${response.status})` : `it answered with an error (${response.status})`);
    }
    const answer = await response.json().catch(() => {
      throw cutShort("its answer is not a list of models");
    });
    return readModels(answer);
  }
}
