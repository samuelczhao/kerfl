import { clock } from "./clock.ts";
import type { LidClosed } from "./config.ts";
import { REFUSED, type Holder, type Mac, type Power } from "./mac-sleep.ts";

/** What KerfL has to do now and next, as far as the Mac's sleep is concerned. */
export interface Work {
  /** Sessions at work, in the chat or in a terminal. */
  working: number;
  /** Sessions whose turn waits for the user's yes or answer. */
  waitingOnUser: number;
  /** Terminals that are open while nothing happens in them. */
  quietTerminals: number;
  /** What starts by itself next, and when, in ms. */
  next: { at: number; what: "wake-up" | "usage" } | null;
}

/** What the page says about the Mac's sleep. */
export interface AwakeLine {
  /** Why KerfL keeps the Mac awake; null when it does not. */
  why: string | null;
  /** What closing the lid does now; null when there is no lid or KerfL does not know yet. */
  lid: string | null;
  /** What went wrong and needs the user. */
  trouble: string | null;
}

/**
 * How long before a wake-up or a usage reset a closed Mac is kept awake for it. A closed Mac on AC power wakes by itself
 * for some seconds about every 15 minutes, 18 at most in a week's log, and KerfL takes hold in the first of those.
 */
const DUE_SOON_MS = 60 * 60_000;
/**
 * How long the Mac stays awake after the last work. A closed Mac sleeps within a second of being let go, and work can
 * follow by itself: a lead takes up a report, a finish line is judged.
 */
const LINGER_MS = 2 * 60_000;
/** How old a reading of the Mac's power may get while the page says what closing the lid does. */
const POWER_READ_MS = 30_000;
/** How long KerfL waits before it tries again what macOS refused. */
const REFUSED_RETRY_MS = 10 * 60_000;

const TROUBLE = "KerfL switched this Mac's sleep off and could not switch it on again. Run this in a terminal: sudo pmset -a disablesleep 0";

const counted = (count: number, one: string, more: string) => (count === 1 ? one : `${count} ${more}`);

/** Holds something once while it is wanted, and starts it again when it ended by itself. */
export class Hold {
  private holder: Holder | null = null;

  constructor(private readonly start: () => Holder | null) {}

  get on(): boolean {
    return this.holder !== null;
  }

  set(wanted: boolean): void {
    if (wanted && !this.holder) {
      const holder = this.start();
      if (!holder) return;
      this.holder = holder;
      void holder.exited.then(() => {
        if (this.holder === holder) this.holder = null;
      });
    } else if (wanted) {
      this.holder?.beat?.();
    } else if (this.holder) {
      this.holder.kill();
      this.holder = null;
    }
  }
}

/**
 * Keeps the Mac awake while KerfL has work, and says so. Three holds do it, from the mildest up: one against falling
 * asleep when idle, one against sleeping when the lid closes, which macOS honours on AC power only, and, if the user
 * allows it, the Mac's own sleep switch while it is on battery.
 */
export class KeepAwake {
  /** What the page shows, or null when there is nothing to say. */
  line: AwakeLine | null = null;

  private readonly idle: Hold;
  private readonly lid: Hold;
  private readonly battery: Hold;
  private work: Work = { working: 0, waitingOnUser: 0, quietTerminals: 0, next: null };
  private power: Power | null = null;
  private lookedAt = -Infinity;
  private readAt = -Infinity;
  private neededAt = -Infinity;
  private neededClosedAt = -Infinity;
  private refusedAt = -Infinity;
  private undoneAt = -Infinity;
  private trouble: string | null = null;
  private released = false;

  constructor(
    private readonly mac: Mac,
    private readonly settings: LidClosed,
    private readonly changed: () => void = () => {},
  ) {
    this.idle = new Hold(() => mac.holdIdle());
    this.lid = new Hold(() => mac.holdLidClosed());
    this.battery = new Hold(() => {
      const holder = mac.switchSleepOff();
      void holder?.exited.then((code) => {
        if (code === REFUSED) this.refusedAt = this.lookedAt;
      });
      return holder;
    });
  }

  /** Takes and lets go of the holds for the work there is. The app calls this every few seconds; `now` is in ms. */
  look(work: Work, now = Date.now()): void {
    if (this.released) return;
    this.work = work;
    this.lookedAt = now;
    if (work.working || work.waitingOnUser || work.quietTerminals || work.next) this.neededAt = now;
    if (this.settings.keepAwake && (work.working || this.isDueSoon(now))) this.neededClosedAt = now;
    this.idle.set(this.isNeeded(now));
    this.lid.set(this.isNeededClosed(now));
    // Without a fresh reading the sleep switch stays as it is: the Mac may have been plugged in or out since.
    const isStale = now - this.readAt >= POWER_READ_MS;
    if (!this.isNeededClosed(now) || !isStale) this.battery.set(this.wantsSwitch(now));
    if (isStale && this.isNeeded(now)) void this.readPower();
    if (!this.battery.on && this.mac.leftSleepOff() && now - this.undoneAt >= REFUSED_RETRY_MS) void this.undo();
    this.show();
  }

  /** Lets go of everything, for when the app is going away. */
  release(): void {
    this.released = true;
    for (const hold of [this.idle, this.lid, this.battery]) hold.set(false);
  }

  private isNeeded(now: number): boolean {
    return now - this.neededAt <= LINGER_MS;
  }

  private isNeededClosed(now: number): boolean {
    return now - this.neededClosedAt <= LINGER_MS;
  }

  private isDueSoon(now: number): boolean {
    return this.work.next !== null && this.work.next.at - now <= DUE_SOON_MS;
  }

  private wantsSwitch(now: number): boolean {
    const { power } = this;
    if (!this.isNeededClosed(now) || !this.settings.onBattery || !power || power.onAc || power.battery === null || power.battery < this.settings.batteryFloor) return false;
    // Sleep that somebody else switched off is theirs to switch on again.
    return this.battery.on || (!power.sleepOff && now - this.refusedAt >= REFUSED_RETRY_MS);
  }

  private async readPower(): Promise<void> {
    this.readAt = this.lookedAt;
    this.power = await this.mac.power(this.settings.onBattery);
    if (this.released) return;
    this.battery.set(this.wantsSwitch(this.lookedAt));
    this.show();
  }

  private async undo(): Promise<void> {
    this.undoneAt = this.lookedAt;
    const undone = await this.mac.switchSleepOn();
    if (undone) this.undoneAt = -Infinity;
    else console.error(TROUBLE);
    this.trouble = undone ? null : TROUBLE;
    this.show();
  }

  private show(): void {
    const now = this.lookedAt;
    const why = this.isNeeded(now) ? this.why(now) : null;
    const line = why || this.trouble ? { why, lid: why && this.aboutLid(now), trouble: this.trouble } : null;
    if (JSON.stringify(line) === JSON.stringify(this.line)) return;
    this.line = line;
    this.changed();
  }

  private why(now: number): string {
    const { working, waitingOnUser, quietTerminals, next } = this.work;
    if (working) return counted(working, "1 session is working", "sessions are working");
    if (next) return next.what === "usage" ? `usage is back at ${clock(next.at, now)}` : `a wake-up is due at ${clock(next.at, now)}`;
    if (waitingOnUser) return counted(waitingOnUser, "a session waits for you", "sessions wait for you");
    if (quietTerminals) return counted(quietTerminals, "a terminal is open", "terminals are open");
    return "the last session has just finished";
  }

  private aboutLid(now: number): string | null {
    const { power, settings } = this;
    if (!power || power.battery === null) return null;
    const isWaiting = !this.work.working && this.work.next !== null;
    // Not `isNeededClosed`: in the last minutes after the work the lid is about to count again.
    const isNow = this.neededClosedAt === now;
    if (!isNow && !(isWaiting && settings.keepAwake)) return "It still sleeps when you close the lid.";
    if (power.onAc) return isNow ? "You can close the lid." : "With the lid closed it sleeps until shortly before that.";
    if (isNow && (this.battery.on || power.sleepOff)) return `You can close the lid until the battery is below ${settings.batteryFloor}%.`;
    const loss = isWaiting ? "it sleeps through that with the lid closed, until you plug it in or open it" : "closing the lid stops the work";
    if (settings.onBattery && power.battery < settings.batteryFloor) return `The battery is below ${settings.batteryFloor}%, so ${loss}.`;
    if (settings.onBattery && now - this.refusedAt < REFUSED_RETRY_MS) return `On battery KerfL needs sudo without a password for pmset, so for now ${loss}.`;
    // On battery a closed Mac wakes for about 2 seconds at a time, which may be too short for KerfL to take hold.
    if (settings.onBattery && !isNow) return "On battery it may sleep through that with the lid closed.";
    return `On battery, ${loss}.`;
  }
}
