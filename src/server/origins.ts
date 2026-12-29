import { closeSync, constants, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { APPLE, NO_TEAM, type Program, type ProgramLookup } from "./programs.ts";

/** An app as its origin is asked for: `pid` is there when it runs, `path` when it was looked up among the installed ones. */
export interface AskedApp {
  bundleId: string;
  pid?: number;
  path?: string;
}

/**
 * How an app is signed. `intact`: by Apple or a developer whom Apple knows, for its id and for every file in it. `changed`: by
 * one of them, but the app is not as they signed it, or their program runs as another app. `unsigned`: by nobody whom Apple
 * knows. `unclear`: macOS has not said yet.
 */
export type SignatureState = "intact" | "changed" | "unsigned" | "unclear";

/** Who made an app and whether it still is what they made, as far as macOS can tell. */
export interface Origin {
  state: SignatureState;
  /** Who signed what runs, as in `Program`. */
  signer: string | null;
  /** The id it was signed under. It counts for something only with a `signer`. */
  signedAs: string;
  /** The names it was signed with, once it runs and is `intact`. Empty while macOS has not said them. */
  names: string[];
  /** The apps KerfL knows that it is a copy of, by their ids. */
  copyOf: string[];
  /** The program that runs, or null when none does or macOS does not say. */
  program: Program | null;
}

/** What macOS shows of a running app: where it is, and what its Info.plist calls it. */
export interface Face {
  /** Its folder, or the file of a program without one, with links resolved. */
  place: string;
  names: string[];
}

/** What `origins.ts` asks macOS about apps and their files. Each answers null, or throws, when macOS gives no answer. */
export interface FileLookup {
  /** Whether Apple or a developer whom it knows signed the app or program at this path, and nothing in it changed since. */
  isIntact(path: string): Promise<boolean | null>;
  /** What the signature of the app at this path says, whether or not it holds. */
  signatureOf(path: string): Promise<{ signer: string | null; signedAs: string } | null>;
  /** The app that macOS takes this process for. Its program and environment decide that, so it may be another than the signed one. */
  faceOf(pid: number): Promise<Face | null>;
  /** The programs of the installed apps with these ids. */
  programsOf(ids: string[]): Promise<{ id: string; path: string }[]>;
}

const CODESIGN = "/usr/bin/codesign";
/** Every certificate Apple gives out, its own included. A certificate that somebody made themselves does not end there. */
const KNOWN_TO_APPLE = "anchor apple generic";
/** Reading all files of the largest apps takes minutes on a busy Mac. */
const VERIFY_TIMEOUT_MS = 300_000;
const ASK_TIMEOUT_MS = 10_000;

const SIGNATURE_SCRIPT = `
ObjC.import("Security");
function run(argv) {
  const code = Ref(), info = Ref();
  if ($.SecStaticCodeCreateWithPath($.NSURL.fileURLWithPath(argv[0]), 0, code) !== 0) return "null";
  if ($.SecCodeCopySigningInformation(code[0], ${1 << 1}, info) !== 0) return "null";
  const said = ObjC.castRefToObject(info[0]);
  const word = (key) => { const value = said.objectForKey(key); return value.isNil() ? null : String(ObjC.unwrap(value)); };
  return JSON.stringify({ signedAs: word("identifier"), team: word("teamid"), platform: word("platform-identifier") });
}`;

const FACE_SCRIPT = `
ObjC.import("AppKit");
function run(argv) {
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(argv[0]));
  if (app.isNil() || app.bundleURL.isNil()) return "null";
  const bundle = $.NSBundle.bundleWithURL(app.bundleURL);
  const keys = bundle.isNil() ? [] : ["CFBundleDisplayName", "CFBundleName"];
  // The one in the user's language, and the one that stands in the file itself.
  const names = keys.flatMap((key) => [bundle.objectForInfoDictionaryKey(key), bundle.infoDictionary.objectForKey(key)]);
  return JSON.stringify({ place: ObjC.unwrap(app.bundleURL.path), names: [...new Set(names.filter((name) => !name.isNil()).map((name) => String(ObjC.unwrap(name))))] });
}`;

const PROGRAMS_SCRIPT = `
ObjC.import("AppKit");
function run(argv) {
  const found = [];
  for (const id of JSON.parse(argv[0])) {
    const urls = $.NSWorkspace.sharedWorkspace.URLsForApplicationsWithBundleIdentifier(id);
    for (let i = 0; i < urls.count; i++) {
      const bundle = $.NSBundle.bundleWithURL(urls.objectAtIndex(i));
      if (!bundle.isNil() && !bundle.executablePath.isNil()) found.push({ id, path: ObjC.unwrap(bundle.executablePath) });
    }
  }
  return JSON.stringify(found);
}`;

async function askMacOS(script: string, argument: string): Promise<any> {
  const proc = Bun.spawn(["/usr/bin/osascript", "-l", "JavaScript", "-e", script, argument], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: ASK_TIMEOUT_MS });
  const printed = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) throw new Error("osascript failed");
  return JSON.parse(printed);
}

/** The real answers. They need no permission, and take 0.02 to 0.2 seconds for most apps. */
export const macFiles: FileLookup = {
  async isIntact(path) {
    const proc = Bun.spawn([CODESIGN, "--verify", `-R=${KNOWN_TO_APPLE}`, path], { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: VERIFY_TIMEOUT_MS });
    const code = await proc.exited;
    // 1 is a signature that does not hold and 3 one by nobody whom Apple knows; anything else is no answer.
    return code === 0 ? true : code === 1 || code === 3 ? false : null;
  },
  async signatureOf(path) {
    const said = (await askMacOS(SIGNATURE_SCRIPT, path)) as { signedAs: string | null; team: string | null; platform: string | null } | null;
    return said && { signer: said.platform ? APPLE : (said.team ?? NO_TEAM), signedAs: said.signedAs ?? "" };
  },
  async faceOf(pid) {
    const face = (await askMacOS(FACE_SCRIPT, String(pid))) as Face | null;
    return face && { ...face, place: resolved(face.place) };
  },
  programsOf: (ids) => askMacOS(PROGRAMS_SCRIPT, JSON.stringify(ids)),
};

/** How long an answer waits for macOS to read all files of an app. The reading goes on meanwhile, for the next time. */
const PATIENCE_MS = 15_000;

type Verdict = Pick<Origin, "state" | "names">;

/** Finds out who made an app, and which app a program really is that has no bundle id or another one than it should. */
export class Origins {
  /** Runs found to be as their developer signed them. Only this is kept: an app that is being updated can look changed for a moment. */
  private readonly intact = new Map<string, Verdict>();
  /** Checks that go on, by run or path. */
  private readonly checking = new Map<string, Promise<Verdict | null>>();
  /** What each run is a copy of. */
  private readonly copies = new Map<string, string[]>();
  private known: Promise<Map<string, Set<string>>> | null = null;

  /** `knownIds` are the apps that KerfL allows less in than in others; `isKnown` says so of an id. */
  constructor(
    private readonly whichProgram: ProgramLookup,
    private readonly files: FileLookup,
    private readonly knownIds: string[],
    private readonly isKnown: (id: string) => boolean,
    private readonly patienceMs = PATIENCE_MS,
  ) {}

  async of(app: AskedApp): Promise<Origin> {
    if (app.pid === undefined) return this.ofInstalled(app);
    const program = this.whichProgram(app.pid);
    if (!program) return { state: "unclear", signer: null, signedAs: "", names: [], copyOf: [], program };
    const { signer, signedAs } = program;
    const { state, names }: Verdict = signer ? await this.verdictOn(app, signedAs, program.path, program.run) : { state: "unsigned", names: [] };
    // An app that is signed under the id of a known one is that app, and needs no comparing.
    const copyOf = signer && this.isKnown(signedAs) ? [] : await this.copiedFrom(program);
    return { state: copyOf ? state : "unclear", signer, signedAs, names, copyOf: copyOf ?? [], program };
  }

  private async ofInstalled(app: AskedApp): Promise<Origin> {
    const signature = app.path === undefined ? null : await this.files.signatureOf(app.path).catch(() => null);
    if (!signature) return { state: "unclear", signer: null, signedAs: "", names: [], copyOf: [], program: null };
    const { signer, signedAs } = signature;
    const { state } = await this.verdictOn(app, signedAs, app.path!, null);
    // Without a check that holds, what the signature says are only words.
    if (state !== "intact") return { state: state === "changed" && signer === NO_TEAM ? "unsigned" : state, signer: null, signedAs, names: [], copyOf: [], program: null };
    return { state, signer, signedAs, names: [], copyOf: [], program: null };
  }

  private async verdictOn(app: AskedApp, signedAs: string, path: string, run: string | null): Promise<Verdict> {
    if (app.bundleId && app.bundleId !== signedAs) return { state: "changed", names: [] };
    const found = run === null ? undefined : this.intact.get(run);
    if (found) return found;
    const verdict = await Promise.race([this.check(app.pid, path, run), Bun.sleep(this.patienceMs).then(() => null)]);
    // An app KerfL knows has its level by the id it was signed under, so nothing in its files could raise it.
    return verdict ?? { state: this.isKnown(signedAs) ? "intact" : "unclear", names: [] };
  }

  /** Has macOS read the files at this path and say what the process looks like, once for all who wait for it; null without an answer. */
  private check(pid: number | undefined, path: string, run: string | null): Promise<Verdict | null> {
    const key = run ?? path;
    const going = this.checking.get(key);
    if (going) return going;
    const isIntact = this.files.isIntact(path).catch(() => null);
    const face = pid === undefined ? null : this.files.faceOf(pid).catch(() => null);
    const check = Promise.all([isIntact, face]).then(([isIntact, face]): Verdict | null => {
      this.checking.delete(key);
      if (isIntact === false || (face && !isAt(face.place, path))) return { state: "changed", names: [] };
      if (isIntact === null || (pid !== undefined && !face)) return null;
      const verdict: Verdict = { state: "intact", names: face?.names ?? [] };
      if (run) this.intact.set(run, verdict);
      return verdict;
    });
    this.checking.set(key, check);
    return check;
  }

  /** The ids of the known apps whose program or contents this one has, or null when macOS did not say which are installed. */
  private async copiedFrom(program: Program): Promise<string[] | null> {
    const found = this.copies.get(program.run);
    if (found) return found;
    this.known ??= this.marksOfKnown().finally(() => (this.known = null));
    const known = await this.known.catch(() => null);
    if (!known) return null;
    const marks = [program.build, contentsMark(program.path)].filter((mark) => mark !== "");
    const ids = [...new Set(marks.flatMap((mark) => [...(known.get(mark) ?? [])]))];
    this.copies.set(program.run, ids);
    return ids;
  }

  /** The known apps on this Mac by what a copy of them keeps. */
  private async marksOfKnown(): Promise<Map<string, Set<string>>> {
    const known = new Map<string, Set<string>>();
    for (const { id, path } of await this.files.programsOf(this.knownIds)) {
      // Apps built on Electron share one program, so what tells them apart is what they have it run.
      const contents = contentsMark(path);
      for (const mark of contents ? [contents] : buildsIn(path)) known.set(mark, (known.get(mark) ?? new Set()).add(id));
    }
    return known;
  }
}

/**
 * Whether the program at `path` is the one of the app at `place`. It is not when an app only links to it, or when it was
 * started with word that it belongs to another app: then the name, the id and the files it uses are those of the other app,
 * which its developer did not sign.
 */
function isAt(place: string, path: string): boolean {
  const folder = dirname(path);
  // An app made for iPhone has its program right in its folder.
  const app = folder.endsWith("/Contents/MacOS") ? dirname(dirname(folder)) : folder.endsWith(".app") ? folder : path;
  return place === app || place === path;
}

/** A place with links resolved, except that the file of a program without an app keeps its own name, since it may be a link too. */
function resolved(place: string): string {
  if (!statSync(place).isDirectory()) return join(realpathSync(dirname(place)), basename(place));
  // macOS puts a folder around an app made for iPhone, with a link to it.
  const inner = join(place, "WrappedBundle");
  return realpathSync(existsSync(inner) && !existsSync(join(inner, "Contents")) ? inner : place);
}

/** Reads from a file, or null when it cannot be read or ends before. A pipe in its place cannot hold KerfL up. */
function bytesOf(path: string, from: number, count: number, isWhole = true): Uint8Array | null {
  let file: number | undefined;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const bytes = new Uint8Array(count);
    const read = readSync(file, bytes, 0, count, from);
    return isWhole && read < count ? null : bytes.subarray(0, read);
  } catch {
    return null;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

/** The start of the files an Electron app keeps its own code in: a list of all its files, or its name and version. */
const CONTENTS = ["app.asar", join("app", "package.json")];
const CONTENTS_START = 65_536;

function contentsMark(program: string): string {
  for (const name of CONTENTS) {
    const start = bytesOf(join(dirname(program), "..", "Resources", name), 0, CONTENTS_START, false);
    if (start?.length) return `contents ${new Bun.CryptoHasher("sha256").update(start).digest("hex")}`;
  }
  return "";
}

/** Numbers in the layout of a program's file, by the names in macOS's `mach-o/fat.h` and `mach-o/loader.h`. */
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const MH_MAGIC_64 = 0xfeedfacf;
const LC_UUID = 0x1b;
const HEADER_SIZE = 32;
const MOST_KINDS = 8;
const MOST_COMMANDS_SIZE = 1 << 20;

/** The build ids in a program's file, as in `Program`: one for each kind of processor it was built for. */
export function buildsIn(path: string): string[] {
  const start = bytesOf(path, 0, 8);
  if (!start) return [];
  const magic = view(start).getUint32(0);
  if (magic !== FAT_MAGIC && magic !== FAT_MAGIC_64) return buildAt(path, 0);
  const isWide = magic === FAT_MAGIC_64;
  const size = isWide ? 32 : 20;
  const count = Math.min(view(start).getUint32(4), MOST_KINDS);
  const kinds = bytesOf(path, 8, size * count);
  if (!kinds) return [];
  return Array.from({ length: count }, (_, index) => {
    const at = index * size + 8;
    return buildAt(path, isWide ? Number(view(kinds).getBigUint64(at)) : view(kinds).getUint32(at));
  }).flat();
}

function buildAt(path: string, offset: number): string[] {
  const header = bytesOf(path, offset, HEADER_SIZE);
  if (!header || view(header).getUint32(0, true) !== MH_MAGIC_64) return [];
  const length = Math.min(view(header).getUint32(20, true), MOST_COMMANDS_SIZE);
  const commands = bytesOf(path, offset + HEADER_SIZE, length);
  if (!commands) return [];
  for (let at = 0; at + 24 <= length; ) {
    const size = view(commands).getUint32(at + 4, true);
    if (view(commands).getUint32(at, true) === LC_UUID) return [commands.subarray(at + 8, at + 24).toHex()];
    if (size < 8) break;
    at += size;
  }
  return [];
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
