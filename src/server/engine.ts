import type { Config } from "./config.ts";
import { nextSameVendorAccount, withCatchUp } from "./handoff.ts";
import { truncate } from "./spawn.ts";
import type { Store } from "./store.ts";
import type { Account, AgentEvent, Driver, Message, Session, Vendor } from "./types.ts";

const CONTINUE_PROMPT =
  "The previous attempt at this turn was cut off before it finished. Continue the task from where it stopped.";
const PICK_UP_PROMPT =
  "Pick up this conversation: carry on with the user's most recent request above from where the previous agent stopped.";
const DEFAULT_LIMIT_MS = 60 * 60 * 1000;

export const AVAILABILITIES = ["ok", "limited", "logged_out"] as const;
export type Availability = (typeof AVAILABILITIES)[number];

export interface AccountStatus {
  id: string;
  vendor: Vendor;
  label: string;
  availability: Availability;
  limitedUntil: number | null;
  usage: { window: string; utilization: number | null; resetsAt: number | null } | null;
}

export type UiEvent =
  | { kind: "message"; message: Message }
  | { kind: "agent"; event: AgentEvent }
  | { kind: "state"; running: boolean; session: Session }
  | { kind: "needs_switch"; detail: string; options: AccountStatus[] }
  | { kind: "accounts"; accounts: AccountStatus[] };

/** A driver that can make a conversation begun under one account resumable under another of the same vendor. */
export interface AdoptingDriver extends Driver {
  adoptSession(nativeSessionId: string, from: Account, to: Account): Promise<boolean>;
}

interface AccountState {
  limitedUntil: number | null;
  loggedOut: boolean;
  usage: AccountStatus["usage"];
}

/**
 * Runs turns for sessions and decides what happens when an account cannot continue: another account of
 * the same vendor takes over on its own, while a move to a different vendor always waits for the user.
 */
export class Engine {
  private readonly accountState = new Map<string, AccountState>();
  private readonly subscribers = new Map<string, Set<(event: UiEvent) => void>>();
  private readonly running = new Map<string, AbortController>();

  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly drivers: Partial<Record<Vendor, Driver | AdoptingDriver>>,
    private readonly checkpoint: (cwd: string, name: string) => Promise<string | null> = async () => null,
  ) {}

  subscribe(sessionId: string, listener: (event: UiEvent) => void): () => void {
    const set = this.subscribers.get(sessionId) ?? new Set();
    set.add(listener);
    this.subscribers.set(sessionId, set);
    return () => set.delete(listener);
  }

  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }

  accounts(): AccountStatus[] {
    const now = Date.now();
    return this.config.accounts.map((account) => {
      const state = this.accountState.get(account.id);
      const limited = Boolean(state?.limitedUntil && state.limitedUntil > now);
      return {
        id: account.id,
        vendor: account.vendor,
        label: account.label,
        availability: state?.loggedOut ? "logged_out" : limited ? "limited" : "ok",
        limitedUntil: limited ? state!.limitedUntil : null,
        usage: state?.usage ?? null,
      };
    });
  }

  /** Records the user's message and runs the turn; resolves when the turn has settled. */
  async send(sessionId: string, text: string): Promise<void> {
    if (this.isRunning(sessionId)) throw new Error("This session is already running a turn.");
    const session = this.store.requireSession(sessionId);
    if (session.title === "New session") this.store.updateSession(sessionId, { title: truncate(text.split("\n")[0] ?? text, 60) });
    const message = this.store.appendMessage(sessionId, { role: "user", vendor: null, accountId: null, text });
    this.emit(sessionId, { kind: "message", message });
    await this.runTurn(sessionId, text, message.seq);
  }

  /** Has the session's current vendor carry on with the last request, without a new user message. */
  async pickUp(sessionId: string): Promise<void> {
    if (this.isRunning(sessionId)) throw new Error("This session is already running a turn.");
    await this.runTurn(sessionId, PICK_UP_PROMPT, null);
  }

  stop(sessionId: string): void {
    this.running.get(sessionId)?.abort();
  }

  /**
   * Moves a session to another vendor or account at the user's request. A change of vendor first
   * snapshots the working folder so the handoff can be undone.
   * @throws {Error} when the session is mid-turn, or the vendor has no usable account or driver.
   */
  async switchTo(sessionId: string, vendor: Vendor, accountId?: string): Promise<Session> {
    if (this.isRunning(sessionId)) throw new Error("Stop the running turn before switching.");
    const session = this.store.requireSession(sessionId);
    if (!this.drivers[vendor]) throw new Error(`${vendor} is not set up yet.`);
    const target = accountId
      ? this.config.accounts.find((account) => account.id === accountId && account.vendor === vendor)
      : this.config.accounts.find((account) => account.vendor === vendor && !this.isUnavailable(account.id));
    if (!target) throw new Error(`No usable ${vendor} account.`);
    if (target.id === session.accountId) return session;

    let note = `Switched from ${this.label(session.accountId)} to ${target.label}.`;
    if (vendor === session.vendor) {
      await this.carryNativeSession(sessionId, vendor, this.account(session.accountId), target);
    } else {
      const ref = await this.checkpoint(session.cwd, `${sessionId}/${Date.now()}`);
      if (ref) note += ` Working folder snapshot: ${ref}.`;
    }
    const updated = this.store.updateSession(sessionId, { vendor, accountId: target.id, model: vendor === session.vendor ? session.model : null });
    this.system(sessionId, note);
    this.emit(sessionId, { kind: "state", running: false, session: updated });
    return updated;
  }

  private async runTurn(sessionId: string, prompt: string, promptSeq: number | null): Promise<void> {
    const controller = new AbortController();
    this.running.set(sessionId, controller);
    this.emit(sessionId, { kind: "state", running: true, session: this.store.requireSession(sessionId) });
    try {
      let attemptPrompt = prompt;
      let excludeSeq = promptSeq;
      const maxAttempts = this.config.accounts.length + 1;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const next = await this.attempt(sessionId, attemptPrompt, excludeSeq, controller.signal);
        if (!next) return;
        attemptPrompt = next.producedOutput ? CONTINUE_PROMPT : prompt;
        excludeSeq = next.producedOutput ? null : promptSeq;
      }
    } catch (error) {
      this.system(sessionId, `Turn failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running.delete(sessionId);
      this.emit(sessionId, { kind: "state", running: false, session: this.store.requireSession(sessionId) });
    }
  }

  /** Runs one attempt on the session's current account. Returns retry details when another same-vendor account took over. */
  private async attempt(
    sessionId: string,
    prompt: string,
    excludeSeq: number | null,
    signal: AbortSignal,
  ): Promise<{ producedOutput: boolean } | null> {
    const session = this.store.requireSession(sessionId);
    const account = this.account(session.accountId);
    const driver = this.drivers[session.vendor];
    if (!driver) {
      this.system(sessionId, `${session.vendor} is not set up yet.`);
      return null;
    }
    const cursor = this.store.getCursor(sessionId, session.vendor);
    const unseen = this.store.listMessages(sessionId).filter((message) => message.seq > cursor.seenSeq && message.seq !== excludeSeq);

    const result = await driver.runTurn({
      prompt: withCatchUp(prompt, unseen),
      cwd: session.cwd,
      account,
      nativeSessionId: cursor.nativeSessionId,
      model: session.model,
      access: session.access,
      signal,
      onEvent: (event) => {
        if (event.type === "usage") {
          this.state(account.id).usage = { window: event.window, utilization: event.utilization, resetsAt: event.resetsAt };
          this.emit(sessionId, { kind: "accounts", accounts: this.accounts() });
        }
        this.emit(sessionId, { kind: "agent", event });
      },
    });

    const producedOutput = result.text.trim().length > 0;
    let seenSeq = cursor.seenSeq;
    if (producedOutput) {
      const message = this.store.appendMessage(sessionId, { role: "assistant", vendor: session.vendor, accountId: account.id, text: result.text });
      this.emit(sessionId, { kind: "message", message });
      seenSeq = message.seq;
    } else if (result.outcome.status === "ok") {
      seenSeq = this.lastSeq(sessionId);
    }
    this.store.setCursor(sessionId, session.vendor, { nativeSessionId: result.nativeSessionId, seenSeq });

    const outcome = result.outcome;
    if (outcome.status === "ok") return null;
    if (outcome.status === "stopped") {
      this.system(sessionId, "Stopped.");
      return null;
    }
    if (outcome.status === "error") {
      this.system(sessionId, `${account.label} failed: ${outcome.detail}`);
      return null;
    }

    const state = this.state(account.id);
    if (outcome.status === "logged_out") state.loggedOut = true;
    else state.limitedUntil = outcome.resetsAt ? outcome.resetsAt * 1000 : Date.now() + DEFAULT_LIMIT_MS;
    this.emit(sessionId, { kind: "accounts", accounts: this.accounts() });
    const reason =
      outcome.status === "logged_out"
        ? `${account.label} is not logged in.`
        : `${account.label} is out of usage${state.limitedUntil ? ` until ${new Date(state.limitedUntil).toLocaleString()}` : ""}.`;

    const replacement = nextSameVendorAccount(this.config.accounts, session.vendor, account.id, (id) => this.isUnavailable(id));
    if (replacement) {
      await this.carryNativeSession(sessionId, session.vendor, account, replacement);
      const updated = this.store.updateSession(sessionId, { accountId: replacement.id });
      this.system(sessionId, `${reason} Continuing on ${replacement.label}.`);
      this.emit(sessionId, { kind: "state", running: true, session: updated });
      return { producedOutput };
    }

    const options = this.accounts().filter((status) => status.vendor !== session.vendor && status.availability === "ok" && this.drivers[status.vendor]);
    const detail = `${reason} No other ${session.vendor} account is available. Pick another model to continue.`;
    this.system(sessionId, detail);
    this.emit(sessionId, { kind: "needs_switch", detail, options });
    return null;
  }

  /** Keeps the vendor's native conversation when the new account can resume it; otherwise the new account starts from a full catch-up. */
  private async carryNativeSession(sessionId: string, vendor: Vendor, from: Account, to: Account): Promise<void> {
    const cursor = this.store.getCursor(sessionId, vendor);
    if (!cursor.nativeSessionId) return;
    const driver = this.drivers[vendor];
    const sameStore = (from.configDir ?? "") === (to.configDir ?? "");
    const adopted = sameStore || (driver && "adoptSession" in driver ? await driver.adoptSession(cursor.nativeSessionId, from, to) : false);
    if (!adopted) this.store.setCursor(sessionId, vendor, { nativeSessionId: null, seenSeq: 0 });
  }

  private isUnavailable(accountId: string): boolean {
    const state = this.accountState.get(accountId);
    return Boolean(state?.loggedOut || (state?.limitedUntil && state.limitedUntil > Date.now()));
  }

  private state(accountId: string): AccountState {
    let state = this.accountState.get(accountId);
    if (!state) {
      state = { limitedUntil: null, loggedOut: false, usage: null };
      this.accountState.set(accountId, state);
    }
    return state;
  }

  private account(accountId: string): Account {
    const account = this.config.accounts.find((candidate) => candidate.id === accountId);
    if (!account) throw new Error(`Account ${accountId} is not in the config.`);
    return account;
  }

  private label(accountId: string): string {
    return this.config.accounts.find((candidate) => candidate.id === accountId)?.label ?? accountId;
  }

  private lastSeq(sessionId: string): number {
    return this.store.listMessages(sessionId).at(-1)?.seq ?? 0;
  }

  private system(sessionId: string, text: string): void {
    const message = this.store.appendMessage(sessionId, { role: "system", vendor: null, accountId: null, text });
    this.emit(sessionId, { kind: "message", message });
  }

  private emit(sessionId: string, event: UiEvent): void {
    for (const listener of this.subscribers.get(sessionId) ?? []) listener(event);
  }
}
