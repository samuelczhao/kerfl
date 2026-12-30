import { release } from "node:os";
import { join } from "node:path";
import { findScreenHelper, isOwnScreenHelper, ScreenHelper } from "./computer.ts";
import type { Store } from "./store.ts";

/** A macOS permission that KerfL Screen cannot do without: Screen Recording for screenshots, Accessibility for all else. */
export type Permission = "screen" | "accessibility";

/**
 * Why macOS does not let KerfL Screen do something:
 * - `never_asked`: it has nothing on record, and did not say no.
 * - `refused`: the switch is off.
 * - `stale`: the switch is on, but for a build of KerfL Screen with another signature. Only removing the entry helps then;
 *   switching it off and on keeps the old signature.
 * - `unclear`: no yes and no no, and this macOS does not say what it has on record.
 */
export type Standing = "never_asked" | "refused" | "stale" | "unclear";

/** A permission that is missing, which some sessions ran into and the user was shown. Times are in ms. */
export interface PermissionNotice {
  permission: Permission;
  standing: Standing;
  since: number;
  /** When the user last had macOS ask again, or null when they have not yet. */
  askedAt: number | null;
  /** Whether macOS did not let KerfL remove the old entry then, so that the user has to. */
  isStuck: boolean;
  /** Whether the list also has a row "KerfL" that is on, from when KerfL Screen was inside KerfL.app. It does nothing for it. */
  hasOldRow: boolean;
  /** The sessions that ran into it. One that `waits` is told when it works; one that the user stopped is not. */
  sessions: { id: string; waits: boolean }[];
}

/** What the buttons of a notice do. */
export const PERMISSION_ACTIONS = ["repair", "settings"] as const;
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];

/** A notice as the page shows it, on the to-do lists of `sessions`: those that ran into it and their leads. */
export interface PermissionView {
  permission: Permission;
  since: number;
  text: string;
  detail: string;
  buttons: { label: string; action: PermissionAction }[];
  sessions: string[];
}

/** The app that macOS files both permissions under, and the row it has in System Settings. */
const SCREEN_ID = "app.kerfl.screen";
const ROW = "KerfL Screen";
/** The app that KerfL Screen was inside before, under which macOS then filed its Screen Recording. */
const OLD_SCREEN_ID = "app.kerfl.KerfL";

const KNOWN: Record<Permission, { service: string; pane: string; switchName: string; title: string; may: string }> = {
  screen: {
    service: "ScreenCapture",
    pane: "Privacy_ScreenCapture",
    switchName: "Screen Recording",
    title: "Let KerfL take screenshots of your apps",
    may: "take screenshots",
  },
  accessibility: {
    service: "Accessibility",
    pane: "Privacy_Accessibility",
    switchName: "Accessibility",
    title: "Let KerfL read and use your apps",
    may: "read apps, click and type",
  },
};

/** What the list with the switches is called in System Settings. macOS 27.0 to 27.2 have a name of their own for Accessibility. */
export function listName(permission: Permission, system = release()): string {
  if (permission === "screen") return "Screen & System Audio Recording";
  return /^27\.[0-2]\./.test(system) ? "Device Control and Data Access" : "Accessibility";
}

/** Why it does not work, and what the button does about it, before the user has clicked. */
const REASONS: Record<Standing, (switchName: string) => string> = {
  never_asked: (name) => `macOS has not given ${ROW} the permission ${name} yet. Click Ask macOS.`,
  refused: (name) => `${name} is switched off for ${ROW} in macOS. Click Repair.`,
  stale: (name) =>
    `${name} is switched on for ${ROW}, but macOS gave it to an older build and refuses this one. Switching it off and on does not help. ` +
    "Click Repair: KerfL removes the old entry and has macOS ask again.",
  unclear: (name) => `macOS refuses ${ROW} the permission ${name} and does not say why. Click Repair: KerfL removes what macOS has on record for ${ROW} and has it ask again.`,
};

/** A notice in the words the user reads. */
export function permissionWords({ permission, standing, askedAt, isStuck, hasOldRow }: PermissionNotice, system = release()): Pick<PermissionView, "text" | "detail" | "buttons"> {
  const { switchName, title } = KNOWN[permission];
  const list = `“${listName(permission, system)}”`;
  const oldRow = hasOldRow ? " The row KerfL there is from an older build and does not count." : "";
  if (askedAt === null) {
    const label = standing === "never_asked" ? "Ask macOS" : "Repair";
    return { text: title, detail: `${REASONS[standing](switchName)} System Settings then opens at ${list}: switch on ${ROW} there.${oldRow}`, buttons: [{ label, action: "repair" }] };
  }
  const detail = isStuck
    ? `macOS did not let KerfL remove the old entry. In System Settings at ${list}, select ${ROW}, remove it with the minus button and click Ask again here.${oldRow}`
    : `System Settings opens at ${list}: switch on ${ROW} there.${oldRow} macOS also shows a window that asks the same, and its button Open System Settings leads to that list too. ` +
      `KerfL notices by itself when ${ROW} is on.`;
  return {
    text: title,
    detail,
    buttons: [
      { label: "Open System Settings", action: "settings" },
      { label: "Ask again", action: "repair" },
    ],
  };
}

/** Every notice that is up, the oldest first. One that only deleted sessions ran into is on nobody's list. */
export function permissionViews(store: Pick<Store, "listPermissionNotices" | "getSession">): PermissionView[] {
  return store.listPermissionNotices().map((notice) => {
    const sessions = new Set<string>();
    for (const { id } of notice.sessions) {
      for (let at = store.getSession(id); at && !sessions.has(at.id); at = at.parentId ? store.getSession(at.parentId) : null) sessions.add(at.id);
    }
    return { permission: notice.permission, since: notice.since, ...permissionWords(notice), sessions: [...sessions] };
  });
}

function missingNote(permission: Permission): string {
  return (
    `macOS does not let ${ROW} ${KNOWN[permission].may} yet. KerfL has already shown the user why, with a button that repairs it, under "Needs you" on this session's task list. ` +
    `So do not ask them for it, and do not send them to System Settings: if they ask, the row that counts there is "${ROW}" under "${listName(permission)}", and the button leads to it. ` +
    "Carry on with whatever does not need it, and say in your report what waits for it. KerfL tells you here once it works."
  );
}

function worksNote(permission: Permission): string {
  return `[From KerfL: macOS lets ${ROW} ${KNOWN[permission].may} now. Carry on with what waited for it.]`;
}

const WORKS_NOTES = new Set((Object.keys(KNOWN) as Permission[]).map(worksNote));

/** Whether what waits to go to a session is a line of KerfL's about a permission. */
export function isPermissionNote(text: string): boolean {
  return WORKS_NOTES.has(text);
}

/** What macOS answers for a permission: see `standing` in mac/screen-helper.swift. */
export type Answer = "granted" | "refused" | "unknown";

/** What macOS has on record for an app and a permission, whatever build it was for: a switch that is on or off, or nothing. */
export type OnRecord = "on" | "off" | "nothing";

/** What KerfL asks and has macOS do about KerfL Screen's permissions. */
export interface PrivacyPort {
  /** How macOS answers now. It asks nothing of the user. */
  check(permission: Permission): Promise<Answer>;
  /** What macOS has on record for this app. Null when this macOS does not say, or says something KerfL does not know. */
  onRecord(permission: Permission, bundleId: string): Promise<OnRecord | null>;
  /** Removes what macOS has on record for KerfL Screen and this permission, and nothing else. False when macOS did not let it. */
  forget(permission: Permission): Promise<boolean>;
  /** Has macOS ask the user, in a window of its own. */
  ask(permission: Permission): Promise<void>;
  /** Lets go of what `ask` left running. */
  endAsking(): void;
  /** Opens System Settings at the list with the switch. */
  openSettings(permission: Permission): Promise<void>;
}

/** Why a permission is missing, by what is on record, when macOS itself does not say that it refuses. */
const STANDINGS: Record<OnRecord, Standing> = { on: "stale", off: "refused", nothing: "never_asked" };

const LAUNCH_SERVICES = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const TOOLS = { tccutil: "/usr/bin/tccutil", open: "/usr/bin/open", lsregister: LAUNCH_SERVICES };
const TOOL_TIMEOUT_MS = 10_000;
/** How long KerfL waits for the call that has macOS ask. macOS shows its window meanwhile, and the user may leave it open. */
const ASK_MS = 1_500;

/**
 * The real macOS. `tools` is a folder with stand-ins for its programs, for the checks that run a whole engine: what these
 * change is the user's own privacy settings, so no check may reach them.
 */
export class MacPrivacy implements PrivacyPort {
  private asker: ScreenHelper | null = null;

  constructor(
    private readonly locate: () => string | null = findScreenHelper,
    private readonly tools = process.env.KERFL_PRIVACY_TOOLS,
    private readonly isOwn = isOwnScreenHelper,
  ) {}

  /** A KerfL Screen that ran before may go on by what held when it started, so this asks a new one. */
  async check(permission: Permission): Promise<Answer> {
    const helper = new ScreenHelper(this.locate, this.isOwn);
    try {
      const answer = (await helper.call("status"))[permission];
      return answer === "granted" || answer === "refused" ? answer : "unknown";
    } finally {
      helper.stop();
    }
  }

  /** An older macOS has no `list` and prints how to use tccutil instead. A third answer that it knows is "limited". */
  async onRecord(permission: Permission, bundleId: string): Promise<OnRecord | null> {
    const { service } = KNOWN[permission];
    const said = (await this.run("tccutil", "list", "-s", service, "-b", bundleId)).out.trim();
    if (said === "granted") return "on";
    if (said !== "denied") return null;
    // It says that of an app it has nothing on record for as well. The list of the service has only those with a record, and
    // when there are none at all it is empty and tccutil ends with 1.
    const all = await this.run("tccutil", "list", "-s", service);
    if (all.code !== 0 && !(all.code === 1 && all.out === "")) return null;
    return all.out.split("\n").some((line) => line.trim() === bundleId) ? "off" : "nothing";
  }

  async forget(permission: Permission): Promise<boolean> {
    // tccutil knows only apps that are registered, and macOS registers those in the Applications folders by itself.
    const app = this.locate()?.replace(/\.app\/Contents\/MacOS\/[^/]+$/, ".app");
    if (app) await this.run("lsregister", "-f", app);
    return (await this.run("tccutil", "reset", KNOWN[permission].service, SCREEN_ID)).code === 0;
  }

  /** The one that asks stays, so that its window does not go with it. */
  async ask(permission: Permission): Promise<void> {
    this.endAsking();
    this.asker = new ScreenHelper(this.locate, this.isOwn);
    await Promise.race([this.asker.call("ask", { permission }).catch(() => undefined), Bun.sleep(ASK_MS)]);
  }

  endAsking(): void {
    this.asker?.stop();
    this.asker = null;
  }

  async openSettings(permission: Permission): Promise<void> {
    await this.run("open", `x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?${KNOWN[permission].pane}`);
  }

  private async run(tool: keyof typeof TOOLS, ...args: string[]): Promise<{ code: number | null; out: string }> {
    try {
      const process = Bun.spawn([this.tools ? join(this.tools, tool) : TOOLS[tool], ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: TOOL_TIMEOUT_MS });
      const out = await new Response(process.stdout).text();
      return { code: await process.exited, out };
    } catch {
      return { code: null, out: "" };
    }
  }
}

/** What the notices need of the sessions and of computer use. */
export interface PermissionPort {
  /** Gives a session's agent a line from KerfL, which starts a turn when it is idle. */
  tell(sessionId: string, text: string): void;
  /** Called when macOS allows more than it did, for a new KerfL Screen in place of the one that runs. */
  renew(): void;
  /** Called when a notice came, went or reads differently. */
  changed(): void;
}

/** While a notice is up its permission is checked this often, for a user who sees to it in System Settings by themselves. */
export const CHECK_EVERY_MS = 60_000;
/** After the user had macOS ask, it is checked each time `look` is called, for this long. */
export const WATCH_MS = 15 * 60_000;

/**
 * Finds out why macOS does not let KerfL Screen do something, shows it on the lists of the sessions that ran into it, and
 * repairs it when the user clicks. KerfL never does so by itself: it removes an entry of the user's privacy settings.
 */
export class Permissions {
  private readonly checkedAt = new Map<Permission, number>();
  private readonly looking = new Set<Permission>();
  private readonly repairing = new Map<Permission, Promise<void>>();

  constructor(
    private readonly store: Store,
    private readonly port: PermissionPort,
    private readonly mac: PrivacyPort = new MacPrivacy(),
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Takes note that a session's tool failed for want of a permission. Gives the words for its agent, or null when macOS
   * allows it by now: the next KerfL Screen can do it then.
   */
  async failed(sessionId: string, permission: Permission): Promise<string | null> {
    const answer = await this.check(permission);
    if (answer === "granted") {
      this.works(permission, sessionId);
      return null;
    }
    const known = this.notice(permission);
    const about = known ?? { permission, since: this.now(), askedAt: null, isStuck: false, sessions: [], ...(await this.diagnose(permission, answer)) };
    // Another session may have run into it, or the user clicked, while macOS was asked.
    const notice = this.notice(permission) ?? about;
    this.keep({ ...notice, sessions: [...notice.sessions.filter(({ id }) => id !== sessionId), { id: sessionId, waits: true }] });
    return missingNote(permission);
  }

  /**
   * Removes what macOS has on record for KerfL Screen and this permission, has it ask again and opens the list with the switch.
   * @throws {Error} when macOS allows it by now, or KerfL Screen cannot be started.
   */
  async repair(permission: Permission): Promise<void> {
    const repairing = this.repairing.get(permission) ?? this.askAnew(permission).finally(() => this.repairing.delete(permission));
    this.repairing.set(permission, repairing);
    return repairing;
  }

  async openSettings(permission: Permission): Promise<void> {
    await this.mac.openSettings(permission);
  }

  /** Looks after the notices that are up. The app calls this every few seconds. */
  look(): void {
    for (const { permission, askedAt } of this.store.listPermissionNotices()) {
      const isWatched = askedAt !== null && this.now() - askedAt < WATCH_MS;
      if (!isWatched && this.now() - (this.checkedAt.get(permission) ?? 0) < CHECK_EVERY_MS) continue;
      if (this.looking.has(permission) || this.repairing.has(permission)) continue;
      this.looking.add(permission);
      void this.check(permission)
        .then((answer) => {
          if (answer === "granted") this.works(permission);
        })
        .catch((error) => console.error(`[permission ${permission}]`, error))
        .finally(() => this.looking.delete(permission));
    }
  }

  /** Has a session that the user stopped hear nothing more of it. The notice stays on its list. */
  letGo(sessionId: string): void {
    for (const notice of this.store.listPermissionNotices()) {
      if (!notice.sessions.some(({ id, waits }) => id === sessionId && waits)) continue;
      this.store.keepPermissionNotice({ ...notice, sessions: notice.sessions.map((entry) => (entry.id === sessionId ? { ...entry, waits: false } : entry)) });
    }
  }

  /** Drops a deleted session, and with the last one the notice. */
  forget(sessionId: string): void {
    for (const notice of this.store.listPermissionNotices()) {
      const sessions = notice.sessions.filter(({ id }) => id !== sessionId);
      if (sessions.length === notice.sessions.length) continue;
      if (sessions.length > 0) this.store.keepPermissionNotice({ ...notice, sessions });
      else this.store.deletePermissionNotice(notice.permission);
    }
  }

  private async askAnew(permission: Permission): Promise<void> {
    if (!this.notice(permission)) throw new Error("macOS allows this by now.");
    const answer = await this.check(permission);
    if (answer === "granted") return this.works(permission);
    const found = await this.diagnose(permission, answer);
    const isGone = await this.mac.forget(permission);
    await this.mac.ask(permission);
    await this.mac.openSettings(permission);
    const notice = this.notice(permission);
    if (notice) this.keep({ ...notice, ...found, askedAt: this.now(), isStuck: !isGone && found.standing !== "never_asked" });
  }

  private async diagnose(permission: Permission, answer: Answer): Promise<Pick<PermissionNotice, "standing" | "hasOldRow">> {
    const hasOldRow = permission === "screen" && (await this.mac.onRecord(permission, OLD_SCREEN_ID)) === "on";
    if (answer === "refused") return { standing: "refused", hasOldRow };
    const record = await this.mac.onRecord(permission, SCREEN_ID);
    return { standing: record === null ? "unclear" : STANDINGS[record], hasOldRow };
  }

  private async check(permission: Permission): Promise<Answer> {
    this.checkedAt.set(permission, this.now());
    return this.mac.check(permission);
  }

  /** Takes the notice down and tells the sessions that wait, but for the one whose tool is tried again right now. */
  private works(permission: Permission, trying?: string): void {
    this.port.renew();
    const notice = this.notice(permission);
    if (!notice) return;
    this.store.deletePermissionNotice(permission);
    this.mac.endAsking();
    this.port.changed();
    for (const { id, waits } of notice.sessions) if (waits && id !== trying) this.port.tell(id, worksNote(permission));
  }

  private notice(permission: Permission): PermissionNotice | null {
    return this.store.listPermissionNotices().find((notice) => notice.permission === permission) ?? null;
  }

  private keep(notice: PermissionNotice): void {
    this.store.keepPermissionNotice(notice);
    this.port.changed();
  }
}
