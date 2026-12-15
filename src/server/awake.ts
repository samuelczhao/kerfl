interface Holder {
  kill(): void;
  exited: Promise<unknown>;
}

/**
 * Keeps the Mac from going to sleep on its own while KerfL has work, by holding `caffeinate -i` open. The
 * holder is tied to this process, so it also ends if KerfL dies. Closing a laptop's lid still sleeps it.
 */
export class KeepAwake {
  private holder: Holder | null = null;

  constructor(private readonly start: () => Holder | null = holdCaffeinate) {}

  get on(): boolean {
    return this.holder !== null;
  }

  set(busy: boolean): void {
    if (busy && !this.holder) {
      const holder = this.start();
      if (!holder) return;
      this.holder = holder;
      void holder.exited.then(() => {
        if (this.holder === holder) this.holder = null;
      });
    } else if (!busy && this.holder) {
      this.holder.kill();
      this.holder = null;
    }
  }
}

function holdCaffeinate(): Holder | null {
  if (process.platform !== "darwin") return null;
  return Bun.spawn(["/usr/bin/caffeinate", "-i", "-w", String(process.pid)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}
