import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Something that keeps the Mac awake until it is killed or ends by itself. */
export interface Holder {
  kill(): void;
  exited: Promise<unknown>;
  /** Tells a holder that would otherwise give up that KerfL is still there. */
  beat?(): void;
}

/** What the Mac runs on. */
export interface Power {
  onAc: boolean;
  /** How full the battery is, in percent; null on a Mac without one, which has no lid either. */
  battery: number | null;
  /** Whether someone other than KerfL has switched the Mac's sleep off altogether. */
  sleepOff: boolean;
}

/** The part of `MacSleep` that decides nothing, so that a test can put a made-up Mac in its place. */
export type Mac = Pick<MacSleep, "holdIdle" | "holdLidClosed" | "switchSleepOff" | "switchSleepOn" | "leftSleepOff" | "power">;

/** The exit code of the watcher when macOS did not let it switch sleep off. */
export const REFUSED = 3;

const TOOLS = { caffeinate: "/usr/bin/caffeinate", pmset: "/usr/bin/pmset", ioreg: "/usr/sbin/ioreg", sudo: "/usr/bin/sudo" };
const READ_TIMEOUT_MS = 5000;
/** How long the watcher goes without hearing from KerfL before it switches sleep on again. KerfL is heard every 3 seconds. */
const SILENCE_SECONDS = 60;

/**
 * Switches the Mac's sleep off, waits until KerfL closes its end of the pipe, dies or falls silent, and switches sleep on
 * again. The lid's closing was ignored meanwhile, so a Mac whose lid is closed by then is sent to sleep, as the lid would
 * have done. Gets sudo, pmset, ioreg, the note and the silence as arguments.
 */
const WATCHER = `
trap : HUP INT TERM
"$1" -n "$2" -a disablesleep 1 || { rm -f "$4"; exit ${REFUSED}; }
while read -r -t "$5" beat; do :; done
"$1" -n "$2" -a disablesleep 0 || exit 4
rm -f "$4"
lid=$("$3" -r -n IOPMrootDomain -d 1)
case "$lid" in *'"AppleClamshellState" = Yes'*) case "$lid" in *'"AppleClamshellCausesSleep" = Yes'*) "$2" sleepnow ;; esac ;; esac
exit 0
`;

/** Reads what `pmset -g batt` prints; null when it says nothing KerfL knows. */
export function readPower(text: string): Omit<Power, "sleepOff"> | null {
  const source = /Now drawing from '([^']+)'/.exec(text)?.[1];
  if (!source) return null;
  const battery = /InternalBattery.*?(\d+)%/.exec(text)?.[1];
  return { onAc: source === "AC Power", battery: battery === undefined ? null : Number(battery) };
}

/**
 * The macOS programs that keep the Mac awake.
 *
 * On AC power `caffeinate` does it, idle or with the lid closed, and it ends with KerfL. macOS ignores it on battery
 * once the lid is closed. What is left there is `pmset disablesleep`, a setting of the whole Mac that needs root and
 * outlasts whoever made it. So a process of its own holds that one, and a note in KerfL's folder says that KerfL made
 * it, for the case that both are killed or the Mac loses power.
 *
 * `tools` is a folder with stand-ins for the programs, for the checks that run a whole engine.
 */
export class MacSleep {
  private watcher: Bun.Subprocess | null = null;
  private undoing = false;
  private readonly note: string;

  constructor(
    home: string,
    private readonly tools = process.env.KERFL_POWER_TOOLS,
    private readonly silenceSeconds = SILENCE_SECONDS,
  ) {
    this.note = join(home, "sleep-switched-off");
  }

  /** Keeps the Mac from falling asleep on its own. Closing the lid still sleeps it. */
  holdIdle(): Holder | null {
    return this.caffeinate("-i");
  }

  /** Keeps the Mac from sleeping when its lid closes too, for as long as it is on AC power. */
  holdLidClosed(): Holder | null {
    return this.caffeinate("-s");
  }

  /**
   * Switches the Mac's sleep off until the holder is killed, or KerfL is gone or silent. Exits with `REFUSED` when it may
   * not. Gives null while an earlier switch is not undone yet: that undo takes away the note, which has to be this one's.
   */
  switchSleepOff(): Holder | null {
    if (this.watcher || this.undoing || existsSync(this.note)) return null;
    writeFileSync(this.note, `KerfL switched this Mac's sleep off on ${new Date().toISOString()} and switches it on again by itself.\nBy hand: sudo pmset -a disablesleep 0\n`);
    const watcher = this.start(["/bin/bash", "-c", WATCHER, "kerfl-sleep", this.tool("sudo"), this.tool("pmset"), this.tool("ioreg"), this.note, String(this.silenceSeconds)], {
      stdin: "pipe",
      detached: true,
    });
    if (!watcher) {
      rmSync(this.note, { force: true });
      return null;
    }
    this.watcher = watcher;
    void watcher.exited.then(() => (this.watcher = null));
    const pipe = watcher.stdin as Bun.FileSink;
    const say = (what: () => unknown) => {
      try {
        void Promise.resolve(what()).catch(() => {});
      } catch {}
    };
    return {
      exited: watcher.exited,
      beat: () => say(() => (pipe.write("\n"), pipe.flush())),
      kill: () => say(() => pipe.end()),
    };
  }

  /** Whether KerfL switched the Mac's sleep off and nothing is there that will switch it on again. */
  leftSleepOff(): boolean {
    return !this.watcher && !this.undoing && existsSync(this.note);
  }

  /** Switches the Mac's sleep on again after a KerfL that could not. Returns whether that worked. */
  async switchSleepOn(): Promise<boolean> {
    this.undoing = true;
    try {
      const run = this.start([this.tool("sudo"), "-n", this.tool("pmset"), "-a", "disablesleep", "0"], { timeout: READ_TIMEOUT_MS });
      if (!run || (await run.exited) !== 0) return false;
      rmSync(this.note, { force: true });
      return true;
    } finally {
      this.undoing = false;
    }
  }

  /** What the Mac runs on, or null when macOS does not say. `sleepOff` is only looked up on battery and when asked for. */
  async power(withSleepOff: boolean): Promise<Power | null> {
    const power = readPower(await this.read("pmset", "-g", "batt"));
    if (!power) return null;
    const isOthers = withSleepOff && !power.onAc && !existsSync(this.note);
    const sleepOff = isOthers && (await this.read("ioreg", "-r", "-n", "IOPMrootDomain", "-d", "1")).includes('"SleepDisabled" = Yes');
    return { ...power, sleepOff };
  }

  private caffeinate(flag: string): Holder | null {
    return this.start([this.tool("caffeinate"), flag, "-w", String(process.pid)]);
  }

  private tool(name: keyof typeof TOOLS): string {
    return this.tools ? join(this.tools, name) : TOOLS[name];
  }

  private async read(name: keyof typeof TOOLS, ...args: string[]): Promise<string> {
    const run = this.start([this.tool(name), ...args], { stdout: "pipe", timeout: READ_TIMEOUT_MS });
    return run ? new Response(run.stdout as ReadableStream).text() : "";
  }

  private start(cmd: string[], options: { stdin?: "pipe"; stdout?: "pipe"; detached?: boolean; timeout?: number } = {}): Bun.Subprocess | null {
    if (process.platform !== "darwin") return null;
    try {
      return Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore", ...options });
    } catch (error) {
      console.error(`Could not run ${cmd[0]}:`, error);
      return null;
    }
  }
}
