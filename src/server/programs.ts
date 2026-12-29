import { dlopen, ptr } from "bun:ffi";

/** What macOS's kernel says of a running program. Nothing here is the program's own word but `signedAs` without a `signer`. */
export interface Program {
  /** The file it was started from, with links resolved. Another file may have taken that place since. */
  path: string;
  /**
   * The kernel's number for this one run. Every start gets a number of its own, also when a program starts another one in its
   * place, so neither a link, a file that was replaced, a program of the same name nor another script in the same interpreter
   * can have it.
   */
  run: string;
  /** The id its linker gave this build of it, or "". Copying, renaming and signing the file again leave it as it is. */
  build: string;
  /** Who signed what runs: `APPLE`, or a developer by the team id Apple gave them. Null when nobody whom Apple knows did. */
  signer: string | null;
  /** The id it was signed under, or "". Without a `signer` anyone can have chosen it. */
  signedAs: string;
}

export type ProgramLookup = (pid: number) => Program | null;

/** The `signer` of what Apple ships with macOS. */
export const APPLE = "Apple";
/** The `signer` of a program whose signature by a developer names no team, as some old ones do. */
export const NO_TEAM = "a developer without a team id";

/** The kind of answer that holds a process's numbers, `proc_uniqidentifierinfo` in macOS's kernel, and its size. */
const PROC_PIDUNIQIDENTIFIERINFO = 17;
const NUMBERS_SIZE = 56;
/** Where in it stand the number of the process, which macOS does not use again until it restarts, and that of the program running in it. */
const PROCESS_AT = 16;
const PROGRAM_AT = 32;
const BUILD_SIZE = 16;
const LONGEST_PATH = 4096;

/** What `csops` is asked for, by the names in macOS's `cs_blobs.h` and `codesign.h`. */
const CS_OPS_STATUS = 0;
const CS_OPS_IDENTITY = 11;
const CS_OPS_TEAMID = 14;
const CS_OPS_VALIDATION_CATEGORY = 17;
/** The kernel still finds the code that runs as it was signed. */
const CS_VALID = 1;
const FROM_APPLE = 1;
/** TestFlight, development, App Store, enterprise and Developer ID: the certificates Apple gives to developers. */
const FROM_DEVELOPERS = new Set([2, 3, 4, 5, 6]);
/** Before the words in an answer of `csops` stand their kind and length, four bytes each. */
const WORDS_AT = 8;
const LONGEST_WORDS = 1024;

function openLibraries() {
  return {
    ...dlopen("/usr/lib/libproc.dylib", {
      proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
      proc_pidpath: { args: ["i32", "ptr", "u32"], returns: "i32" },
    }).symbols,
    ...dlopen("/usr/lib/libSystem.B.dylib", { csops: { args: ["i32", "u32", "ptr", "usize"], returns: "i32" } }).symbols,
  };
}

let library: ReturnType<typeof openLibraries> | undefined;

function runOf(pid: number): { run: string; build: string } | null {
  const numbers = new Uint8Array(NUMBERS_SIZE);
  if (library!.proc_pidinfo(pid, PROC_PIDUNIQIDENTIFIERINFO, 0, ptr(numbers), NUMBERS_SIZE) !== NUMBERS_SIZE) return null;
  const view = new DataView(numbers.buffer);
  const ofProcess = view.getBigUint64(PROCESS_AT, true);
  const ofProgram = view.getUint32(PROGRAM_AT, true);
  const build = numbers.subarray(0, BUILD_SIZE);
  return ofProcess && ofProgram ? { run: `${ofProcess}.${ofProgram}`, build: build.some((byte) => byte !== 0) ? build.toHex() : "" } : null;
}

function numberFrom(pid: number, question: number): number | null {
  const answer = new Uint32Array(1);
  return library!.csops(pid, question, ptr(answer), answer.byteLength) === 0 ? answer[0]! : null;
}

/** The words `csops` answers with, or "" when it has none, or more than any real signature holds. */
function wordsFrom(pid: number, question: number): string {
  const answer = new Uint8Array(LONGEST_WORDS);
  if (library!.csops(pid, question, ptr(answer), answer.length) !== 0) return "";
  const end = answer.indexOf(0, WORDS_AT);
  return end === -1 ? "" : new TextDecoder().decode(answer.subarray(WORDS_AT, end));
}

function signatureOf(pid: number): Pick<Program, "signer" | "signedAs"> {
  const signedAs = wordsFrom(pid, CS_OPS_IDENTITY);
  const status = numberFrom(pid, CS_OPS_STATUS);
  const category = numberFrom(pid, CS_OPS_VALIDATION_CATEGORY);
  if (!signedAs || status === null || !(status & CS_VALID) || category === null) return { signer: null, signedAs };
  if (category === FROM_APPLE) return { signer: APPLE, signedAs };
  return { signer: FROM_DEVELOPERS.has(category) ? wordsFrom(pid, CS_OPS_TEAMID) || NO_TEAM : null, signedAs };
}

/** Which program runs as this process and who signed it, or null when macOS does not say, as when it has quit. */
export function programOf(pid: number): Program | null {
  try {
    library ??= openLibraries();
    const before = runOf(pid);
    const path = new Uint8Array(LONGEST_PATH);
    const length = library.proc_pidpath(pid, ptr(path), LONGEST_PATH);
    const signature = signatureOf(pid);
    // Asked again at the end, so that all of it is of the same program.
    if (!before || length <= 0 || runOf(pid)?.run !== before.run) return null;
    return { path: new TextDecoder().decode(path.subarray(0, length)), ...before, ...signature };
  } catch {
    return null;
  }
}
