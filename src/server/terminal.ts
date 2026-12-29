const SCROLLBACK_BYTES = 1024 * 1024;
export const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;

/**
 * What a terminal shows as plain text: its last `lines` lines, with colours and cursor codes removed, and each
 * line as it ended up after carriage returns redrew it.
 */
export function terminalText(chunks: Uint8Array[], lines: number): string {
  const decoder = new TextDecoder();
  const raw = chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("") + decoder.decode();
  const shown = raw
    .replace(ANSI, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      let text = line.slice(line.lastIndexOf("\r") + 1);
      while (text.includes("\x08")) text = text.replace(/[^\x08]?\x08/, "");
      return text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trimEnd();
    });
  while (shown.length > 0 && shown.at(-1) === "") shown.pop();
  return shown.slice(-lines).join("\n");
}
const KILL_GRACE_MS = 3000;

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface TerminalListener {
  data(chunk: Uint8Array): void;
  exit(exitCode: number): void;
}

interface Live {
  proc: Bun.Subprocess;
  scrollback: Uint8Array[];
  scrollbackBytes: number;
  size: TerminalSize;
  /** When the program last printed something, in ms. */
  printedAt: number;
  /** Set while the program is being swapped for another, so viewers are not told it exited. */
  swapping: boolean;
}

/** Keeps `size` within what a terminal can be, falling back to 80 by 24 for anything unusable. */
export function clampSize(cols: unknown, rows: unknown): TerminalSize {
  const clamp = (value: unknown, fallback: number, max: number) => {
    const number = Math.floor(Number(value));
    return Number.isFinite(number) && number >= 2 ? Math.min(number, max) : fallback;
  };
  return { cols: clamp(cols, 80, 500), rows: clamp(rows, 24, 300) };
}

/**
 * Programs running in pseudo-terminals, one per key. A program keeps running with nobody attached, and
 * whoever attaches later is first given what it printed so far. Viewers belong to the key, so they stay
 * attached when one program is swapped for another.
 */
export class Terminals {
  private readonly live = new Map<string, Live>();
  private readonly viewers = new Map<string, Set<TerminalListener>>();

  openKeys(): string[] {
    return [...this.live.keys()];
  }

  /** How many of the running programs have printed something since `time`, in ms. An agent's app does so all the time while it works. */
  printedSince(time: number): number {
    return [...this.live.values()].filter((entry) => entry.printedAt >= time).length;
  }

  isOpen(key: string): boolean {
    return this.live.has(key);
  }

  /** Whether the shell under `key` runs a command, which then has the terminal to itself: what is typed goes to that. */
  async isBusy(key: string): Promise<boolean> {
    const entry = this.live.get(key);
    if (!entry) return false;
    const probe = Bun.spawn(["/bin/ps", "-o", "pgid=,tpgid=", "-p", String(entry.proc.pid)], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [own, inFront] = (await new Response(probe.stdout).text()).trim().split(/\s+/);
    return inFront !== undefined && inFront !== own;
  }

  /** What the program under `key` has printed, as far back as the scrollback reaches, or null when none is running. */
  output(key: string): Uint8Array[] | null {
    const entry = this.live.get(key);
    return entry ? [...entry.scrollback] : null;
  }

  /**
   * Starts `cmd` in a new pseudo-terminal. `onExit` is called once, after every listener has been told.
   * @throws {Error} when a program is already running under `key`.
   */
  open(key: string, spec: { cmd: string[]; cwd: string; env: Record<string, string> }, size: TerminalSize, onExit: (exitCode: number) => void): void {
    if (this.live.has(key)) throw new Error("A terminal is already open.");
    const entry: Live = { proc: undefined as unknown as Bun.Subprocess, scrollback: [], scrollbackBytes: 0, size, printedAt: Date.now(), swapping: false };
    entry.proc = Bun.spawn(spec.cmd, {
      cwd: spec.cwd,
      env: spec.env,
      terminal: {
        cols: size.cols,
        rows: size.rows,
        data: (_terminal, chunk) => {
          const copy = new Uint8Array(chunk);
          entry.printedAt = Date.now();
          entry.scrollback.push(copy);
          entry.scrollbackBytes += copy.byteLength;
          while (entry.scrollbackBytes > SCROLLBACK_BYTES && entry.scrollback.length > 1) {
            entry.scrollbackBytes -= entry.scrollback.shift()!.byteLength;
          }
          for (const listener of this.viewers.get(key) ?? []) listener.data(copy);
        },
      },
    });
    this.live.set(key, entry);
    void entry.proc.exited.then((exitCode) => {
      this.live.delete(key);
      try {
        entry.proc.terminal?.close();
      } catch {}
      if (!entry.swapping) this.release(key, exitCode);
      onExit(exitCode);
    });
  }

  /** Subscribes to a running program. Returns what it has printed so far and a function that unsubscribes, or null when none is running. */
  attach(key: string, listener: TerminalListener): { replay: Uint8Array[]; detach: () => void } | null {
    const entry = this.live.get(key);
    if (!entry) return null;
    const viewers = this.viewers.get(key) ?? new Set();
    this.viewers.set(key, viewers);
    viewers.add(listener);
    return { replay: [...entry.scrollback], detach: () => viewers.delete(listener) };
  }

  /** Tells the key's viewers that nothing runs there any more, and lets them go. */
  release(key: string, exitCode: number): void {
    const viewers = this.viewers.get(key);
    this.viewers.delete(key);
    for (const listener of viewers ?? []) listener.exit(exitCode);
  }

  /**
   * Ends the running program while keeping its viewers, who see a cleared screen with `notice` on it.
   * The caller then either opens another program under the key or calls `release`. Returns the size the
   * program had, or null when none was running.
   */
  async swapOut(key: string, notice: string): Promise<TerminalSize | null> {
    const entry = this.live.get(key);
    if (!entry) return null;
    entry.swapping = true;
    await this.close(key);
    const screen = new TextEncoder().encode(`\x1bc\x1b[2m${notice}\x1b[0m\r\n`);
    for (const listener of this.viewers.get(key) ?? []) listener.data(screen);
    return entry.size;
  }

  write(key: string, data: string): void {
    this.live.get(key)?.proc.terminal?.write(data);
  }

  resize(key: string, size: TerminalSize): void {
    const entry = this.live.get(key);
    if (!entry) return;
    entry.size = size;
    entry.proc.terminal?.resize(size.cols, size.rows);
  }

  /** Hangs up on the program, kills it if it has not gone after a grace period, and resolves once it has exited. */
  async close(key: string): Promise<void> {
    const entry = this.live.get(key);
    if (!entry) return;
    entry.proc.kill("SIGHUP");
    const timer = setTimeout(() => entry.proc.kill("SIGKILL"), KILL_GRACE_MS);
    await entry.proc.exited;
    clearTimeout(timer);
  }

  /** Kills every program at once, for when the server itself is going away. */
  killAll(): void {
    for (const entry of this.live.values()) entry.proc.kill("SIGKILL");
  }
}
