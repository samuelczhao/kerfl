const SCROLLBACK_BYTES = 1024 * 1024;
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
  listeners: Set<TerminalListener>;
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
 * whoever attaches later is first given what it printed so far.
 */
export class Terminals {
  private readonly live = new Map<string, Live>();

  isOpen(key: string): boolean {
    return this.live.has(key);
  }

  /**
   * Starts `cmd` in a new pseudo-terminal. `onExit` is called once, after every listener has been told.
   * @throws {Error} when a program is already running under `key`.
   */
  open(key: string, spec: { cmd: string[]; cwd: string; env: Record<string, string> }, size: TerminalSize, onExit: (exitCode: number) => void): void {
    if (this.live.has(key)) throw new Error("A terminal is already open.");
    const entry: Live = { proc: undefined as unknown as Bun.Subprocess, scrollback: [], scrollbackBytes: 0, listeners: new Set() };
    entry.proc = Bun.spawn(spec.cmd, {
      cwd: spec.cwd,
      env: spec.env,
      terminal: {
        cols: size.cols,
        rows: size.rows,
        data: (_terminal, chunk) => {
          const copy = new Uint8Array(chunk);
          entry.scrollback.push(copy);
          entry.scrollbackBytes += copy.byteLength;
          while (entry.scrollbackBytes > SCROLLBACK_BYTES && entry.scrollback.length > 1) {
            entry.scrollbackBytes -= entry.scrollback.shift()!.byteLength;
          }
          for (const listener of entry.listeners) listener.data(copy);
        },
      },
    });
    this.live.set(key, entry);
    void entry.proc.exited.then((exitCode) => {
      this.live.delete(key);
      try {
        entry.proc.terminal?.close();
      } catch {}
      for (const listener of entry.listeners) listener.exit(exitCode);
      onExit(exitCode);
    });
  }

  /** Subscribes to a running program. Returns what it has printed so far and a function that unsubscribes, or null when none is running. */
  attach(key: string, listener: TerminalListener): { replay: Uint8Array[]; detach: () => void } | null {
    const entry = this.live.get(key);
    if (!entry) return null;
    entry.listeners.add(listener);
    return { replay: [...entry.scrollback], detach: () => entry.listeners.delete(listener) };
  }

  write(key: string, data: string): void {
    this.live.get(key)?.proc.terminal?.write(data);
  }

  resize(key: string, size: TerminalSize): void {
    this.live.get(key)?.proc.terminal?.resize(size.cols, size.rows);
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
