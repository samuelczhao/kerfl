import { dlopen, ptr } from "bun:ffi";

/** What macOS says of a running program. */
export interface Program {
  /** The file it was started from, with links resolved. Another file may have taken that place since. */
  path: string;
  /**
   * The kernel's number for this one run. Every start gets a number of its own, also when a program starts another one in its
   * place, so neither a link, a file that was replaced, a program of the same name nor another script in the same interpreter
   * can have it.
   */
  run: string;
}

export type ProgramLookup = (pid: number) => Program | null;

/** The kind of answer that holds a process's numbers, `proc_uniqidentifierinfo` in macOS's kernel, and its size. */
const PROC_PIDUNIQIDENTIFIERINFO = 17;
const NUMBERS_SIZE = 56;
/** Where in it stand the number of the process, which macOS does not use again until it restarts, and that of the program running in it. */
const PROCESS_AT = 16;
const PROGRAM_AT = 32;
const LONGEST_PATH = 4096;

function openLibrary() {
  return dlopen("/usr/lib/libproc.dylib", {
    proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
    proc_pidpath: { args: ["i32", "ptr", "u32"], returns: "i32" },
  }).symbols;
}

let library: ReturnType<typeof openLibrary> | undefined;

function runOf(pid: number): string | null {
  const numbers = new Uint8Array(NUMBERS_SIZE);
  if (library!.proc_pidinfo(pid, PROC_PIDUNIQIDENTIFIERINFO, 0, ptr(numbers), NUMBERS_SIZE) !== NUMBERS_SIZE) return null;
  const view = new DataView(numbers.buffer);
  const ofProcess = view.getBigUint64(PROCESS_AT, true);
  const ofProgram = view.getUint32(PROGRAM_AT, true);
  return ofProcess && ofProgram ? `${ofProcess}.${ofProgram}` : null;
}

/** Which program runs as this process, or null when macOS does not say, as when it has quit. */
export function programOf(pid: number): Program | null {
  try {
    library ??= openLibrary();
    const run = runOf(pid);
    const path = new Uint8Array(LONGEST_PATH);
    const length = library.proc_pidpath(pid, ptr(path), LONGEST_PATH);
    // Asked again after the path, so that the two are of the same program.
    if (!run || length <= 0 || runOf(pid) !== run) return null;
    return { path: new TextDecoder().decode(path.subarray(0, length)), run };
  } catch {
    return null;
  }
}
