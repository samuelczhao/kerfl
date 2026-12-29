import { dlopen, ptr } from "bun:ffi";

/** A process that a windowless page takes: the one that reads it, the one that holds its view, or one of WebKit's helpers. */
export interface PageProcess {
  pid: number;
  /** "reader", "view", or WebKit's name for its helper, such as "WebContent". */
  name: string;
  /** What macOS counts as its memory. It holds what a canvas takes too, which the number `ps` gives leaves out. */
  bytes: number;
}

/** The kind of answer that holds a process's use of the Mac, `rusage_info_v0` in macOS's kernel, and its size. */
const RUSAGE_INFO_V0 = 0;
const USE_SIZE = 96;
const FOOTPRINT_AT = 72;

const openLibrary = () => dlopen("/usr/lib/libproc.dylib", { proc_pid_rusage: { args: ["i32", "i32", "ptr"], returns: "i32" } }).symbols;
let library: ReturnType<typeof openLibrary> | undefined;

function memoryOf(pid: number): number {
  library ??= openLibrary();
  const use = new Uint8Array(USE_SIZE);
  // It has quit when macOS does not say.
  return library.proc_pid_rusage(pid, RUSAGE_INFO_V0, ptr(use)) === 0 ? Number(new DataView(use.buffer).getBigUint64(FOOTPRINT_AT, true)) : 0;
}

const outputOf = (...cmd: string[]) => Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", env: {} }).stdout.text();

/**
 * Finds the processes behind the pages that process `reader` has open. WebKit's helpers are children of macOS itself, which
 * lists them under the process they work for and ends them with it.
 */
export async function pageProcesses(reader: number): Promise<PageProcess[]> {
  const views = (await outputOf("/usr/bin/pgrep", "-P", String(reader))).split("\n").filter(Boolean).map(Number);
  const found = await Promise.all(
    views.map(async (view) => {
      const helpers = [...(await outputOf("/bin/launchctl", "print", `pid/${view}`)).matchAll(/^\s+([1-9]\d*)\s+\S+\s+com\.apple\.WebKit\.(\w+)\./gm)];
      return helpers.length > 0 ? [{ pid: view, name: "view" }, ...helpers.map(([, pid, name]) => ({ pid: Number(pid), name: name! }))] : [];
    }),
  );
  return [{ pid: reader, name: "reader" }, ...found.flat()].map((one) => ({ ...one, bytes: memoryOf(one.pid) }));
}
