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
  /** Why it is missing, as KerfL last saw it before the user's click. */
  standing: Standing;
  since: number;
  /** When the user last clicked the button that repairs it, or null when they have not yet. */
  askedAt: number | null;
  /**
   * KerfL Screen's row in the list, as macOS had it on record when KerfL last looked after that click. Null when macOS does not
   * say, and missing when KerfL has not looked.
   */
  row?: OnRecord | null;
  /** Whether KerfL showed KerfL Screen in Finder at that click, for the user to drag into the list. */
  isInFinder?: boolean;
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
  never_asked: (name) => `macOS has not given ${ROW} the permission ${name} yet. Click Add to the list: KerfL has macOS add ${ROW}, looks whether it is there,`,
  refused: (name) => `${name} is switched off for ${ROW} in macOS. Click Repair: KerfL removes that entry, has macOS add a new one, looks whether it is there,`,
  stale: (name) =>
    `${name} is switched on for ${ROW}, but macOS gave it to an older build and refuses this one. Switching it off and on does not help. ` +
    "Click Repair: KerfL removes the old entry, has macOS add a new one, looks whether it is there,",
  unclear: (name) =>
    `macOS refuses ${ROW} the permission ${name} and does not say why. Click Repair: KerfL removes what macOS has on record for ${ROW}, has macOS add it anew,`,
};

/**
 * What to do after the click. It names the row only as far as KerfL knows of it: a user who is sent to a row that is not there
 * looks for it in vain.
 */
function nextStep({ row, isInFinder }: PermissionNotice, list: string): string {
  const drag = `Drag it there from the Finder window that KerfL opened, or click + under the list and pick it.`;
  if (row === "off") return `${ROW} is in the list ${list} in System Settings, switched off. Switch it on there.`;
  if (row === "on") {
    return `${ROW} is switched on in the list ${list} in System Settings, but macOS gave that to an older build and refuses this one. Select it there, remove it with the minus button and click Try again here.`;
  }
  if (row === "nothing") return `${ROW} is not in the list ${list} in System Settings. ${isInFinder ? `macOS did not add it. ${drag} Then switch it on.` : "Click Try again, and KerfL has macOS add it."}`;
  if (row === undefined) return `KerfL has not looked yet whether ${ROW} is in the list ${list} in System Settings.`;
  return `This macOS does not tell KerfL whether ${ROW} is in the list ${list} in System Settings. If it is there, switch it on, and if it is on already, remove it with the minus button and click Try again. If it is not there, ${isInFinder ? drag.replace("Drag", "drag") : "click Try again."}`;
}

/** A notice in the words the user reads. */
export function permissionWords(notice: PermissionNotice, system = release()): Pick<PermissionView, "text" | "detail" | "buttons"> {
  const { switchName, title } = KNOWN[notice.permission];
  const list = `“${listName(notice.permission, system)}”`;
  const oldRow = notice.hasOldRow ? " The row KerfL there is from an older build and does not count." : "";
  if (notice.askedAt === null) {
    const label = notice.standing === "never_asked" ? "Add to the list" : "Repair";
    return { text: title, detail: `${REASONS[notice.standing](switchName)} and opens the list ${list} in System Settings. What to do there then stands here.${oldRow}`, buttons: [{ label, action: "repair" }] };
  }
  const again = { label: "Try again", action: "repair" } as const;
  return {
    text: title,
    detail: `${nextStep(notice, list)} KerfL notices by itself when ${ROW} may ${KNOWN[notice.permission].may}.${oldRow}`,
    buttons: notice.row === "nothing" && !notice.isInFinder ? [again] : [{ label: "Open System Settings", action: "settings" }, again],
  };
}

/** Every notice that is up, the oldest first. A session that is archived or deleted is taken off them; see `Store`. */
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
    `So do not ask them for it, and do not send them to System Settings yourself, as ${ROW} may not be in the list there yet: if they ask, point them to that item. ` +
    "Its button has macOS add it, and the item then says what to do. " +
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

/** Whether macOS says that the app has a row in the list. */
const hasRow = (row: OnRecord | null) => row === "on" || row === "off";

/** What KerfL asks and has macOS do about KerfL Screen's permissions. */
export interface PrivacyPort {
  /** How macOS answers now. It asks nothing of the user. */
  check(permission: Permission): Promise<Answer>;
  /** What macOS has on record for this app. Null when this macOS does not say, or says something KerfL does not know. */
  onRecord(permission: Permission, bundleId: string): Promise<OnRecord | null>;
  /** Removes what macOS has on record for KerfL Screen and this permission, and nothing else. False when macOS did not let it. */
  forget(permission: Permission): Promise<boolean>;
  /** Has macOS put KerfL Screen in the list with the switch when it is not there, and says what macOS then has on record for it. */
  enlist(permission: Permission): Promise<OnRecord | null>;
  /** Lets go of what `enlist` left running. */
  endAsking(): void;
  /** Opens System Settings at the list with the switch. */
  openSettings(permission: Permission): Promise<void>;
  /** Shows KerfL Screen in Finder, selected. False when Finder did not. */
  showInFinder(): Promise<boolean>;
}

/** Why a permission is missing, by what is on record. */
const STANDINGS: Record<OnRecord, Standing> = { on: "stale", off: "refused", nothing: "never_asked" };
const standingOf = (record: OnRecord | null): Standing => (record === null ? "unclear" : STANDINGS[record]);

const LAUNCH_SERVICES = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const TOOLS = { tccutil: "/usr/bin/tccutil", open: "/usr/bin/open", lsregister: LAUNCH_SERVICES };
const TOOL_TIMEOUT_MS = 10_000;
/** How long KerfL waits for macOS to put KerfL Screen in the list. It took up to half a second on macOS 27.2. */
const LISTED_MS = 1_500;
const LOOK_AGAIN_MS = 100;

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
    const app = this.app();
    if (app) await this.run("lsregister", "-f", app);
    return (await this.run("tccutil", "reset", KNOWN[permission].service, SCREEN_ID)).code === 0;
  }

  /**
   * First without a window. When that added nothing, with macOS's public request, which adds the row only once its window is up:
   * see `enlist` in mac/screen-helper.swift. The KerfL Screen that asks so stays, so that its window does not go with it.
   */
  async enlist(permission: Permission): Promise<OnRecord | null> {
    this.endAsking();
    let row: OnRecord | null = null;
    for (const op of ["enlist", "ask"]) {
      this.asker ??= new ScreenHelper(this.locate, this.isOwn);
      const asked = this.asker.call(op, { permission }, TOOL_TIMEOUT_MS).catch(() => undefined);
      // The public request may last as long as the user leaves macOS's window open.
      await (op === "ask" ? Promise.race([asked, Bun.sleep(LISTED_MS)]) : asked);
      const until = Date.now() + LISTED_MS;
      while ((row = await this.onRecord(permission, SCREEN_ID)) === "nothing" && Date.now() < until) await Bun.sleep(LOOK_AGAIN_MS);
      if (hasRow(row)) {
        if (op === "enlist") this.endAsking();
        break;
      }
    }
    return row;
  }

  endAsking(): void {
    this.asker?.stop();
    this.asker = null;
  }

  async openSettings(permission: Permission): Promise<void> {
    await this.run("open", `x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?${KNOWN[permission].pane}`);
  }

  async showInFinder(): Promise<boolean> {
    const app = this.app();
    return app !== null && (await this.run("open", "-R", app)).code === 0;
  }

  /** The app that KerfL Screen's program is in. */
  private app(): string | null {
    return this.locate()?.replace(/\.app\/Contents\/MacOS\/[^/]+$/, ".app") ?? null;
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
    const about = known ?? { permission, since: this.now(), askedAt: null, sessions: [], ...(await this.diagnose(permission)) };
    // Another session may have run into it, the user clicked, or this session gone, while macOS was asked.
    const notice = this.notice(permission) ?? about;
    const session = this.store.getSession(sessionId);
    if (!session || session.archivedAt !== null) return missingNote(permission);
    this.keep({ ...notice, sessions: [...notice.sessions.filter(({ id }) => id !== sessionId), { id: sessionId, waits: true }] });
    // The list may have changed since the notice came up.
    if (known) await this.lookAtRows(permission);
    return missingNote(permission);
  }

  /**
   * Sees to it that KerfL Screen has a row for this permission that the user can switch on, and opens the list with it. An entry
   * that no longer fits is removed first. When macOS adds no row, or does not say, it shows KerfL Screen in Finder as well.
   * @throws {Error} when macOS allows it by now, or KerfL Screen cannot be started.
   */
  async repair(permission: Permission): Promise<void> {
    const repairing = this.repairing.get(permission) ?? this.listAnew(permission).finally(() => this.repairing.delete(permission));
    this.repairing.set(permission, repairing);
    return repairing;
  }

  async openSettings(permission: Permission): Promise<void> {
    await this.mac.openSettings(permission);
  }

  /** Looks after the notices that are up. The app calls this every few seconds. */
  look(): void {
    const notices = this.store.listPermissionNotices();
    // The last one can also go with the sessions that ran into it.
    if (notices.length === 0) this.mac.endAsking();
    for (const { permission, askedAt } of notices) {
      const isWatched = askedAt !== null && this.now() - askedAt < WATCH_MS;
      if (!isWatched && this.now() - (this.checkedAt.get(permission) ?? 0) < CHECK_EVERY_MS) continue;
      if (this.looking.has(permission) || this.repairing.has(permission)) continue;
      this.looking.add(permission);
      void this.check(permission)
        .then((answer) => (answer === "granted" ? this.works(permission) : this.lookAtRows(permission)))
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

  private async listAnew(permission: Permission): Promise<void> {
    if (!this.notice(permission)) throw new Error("macOS allows this by now.");
    const answer = await this.check(permission);
    if (answer === "granted") return this.works(permission);
    const found = await this.diagnose(permission);
    // Also one that is off, as it may be for another build: switched on, it would still not count.
    if (found.standing !== "never_asked") await this.mac.forget(permission);
    const row = await this.mac.enlist(permission);
    await this.mac.openSettings(permission);
    // Finder comes last, so that the app to drag is in front.
    const isInFinder = !hasRow(row) && (await this.mac.showInFinder());
    const notice = this.notice(permission);
    if (notice) this.keep({ ...notice, ...found, askedAt: this.now(), row, isInFinder });
  }

  /**
   * The rows can come and go while the notice is up: the user switches KerfL Screen off, removes it or drags it into the list.
   * Before the click the words go by why the permission is missing, after it by the row.
   */
  private async lookAtRows(permission: Permission): Promise<void> {
    const askedAt = this.notice(permission)?.askedAt;
    const row = await this.mac.onRecord(permission, SCREEN_ID);
    // The user may have switched it on since macOS was asked.
    if (row === "on" && (await this.check(permission)) === "granted") return this.works(permission);
    const hasOldRow = await this.hasOldRow(permission);
    const notice = this.notice(permission);
    // The notice may be gone, or the user have clicked, while macOS was asked. What the click found is newer.
    if (!notice || notice.askedAt !== askedAt || this.repairing.has(permission)) return;
    const seen = askedAt === null ? { ...notice, standing: standingOf(row), hasOldRow } : { ...notice, row, hasOldRow, isInFinder: notice.isInFinder && !hasRow(row) };
    if (seen.standing !== notice.standing || seen.row !== notice.row || seen.hasOldRow !== notice.hasOldRow) this.keep(seen);
  }

  /** By what is on record alone: macOS can answer "refused" for a switch that is on for another build too, as it does for Accessibility. */
  private async diagnose(permission: Permission): Promise<Pick<PermissionNotice, "standing" | "hasOldRow">> {
    const hasOldRow = await this.hasOldRow(permission);
    return { standing: standingOf(await this.mac.onRecord(permission, SCREEN_ID)), hasOldRow };
  }

  private async hasOldRow(permission: Permission): Promise<boolean> {
    return permission === "screen" && (await this.mac.onRecord(permission, OLD_SCREEN_ID)) === "on";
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
