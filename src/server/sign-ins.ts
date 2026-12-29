import { hideSecrets } from "./secrets.ts";
import { childEnv } from "./spawn.ts";
import type { Store, WaitingLists } from "./store.ts";

/** A command-line program's sign-in that KerfL knows: how its end looks, how the user renews it, and how to see whether it works. */
interface KnownSignIn {
  /** What the user calls it, as in "the AWS sign-in". */
  name: string;
  /** What commands print once it has run out. */
  ranOut: RegExp;
  /** The command the user signs in again with, for one of the program's profiles or for the one it takes by itself. */
  signIn(profile: string | null): string;
  /** A cheap command that changes nothing and succeeds only while the sign-in works. */
  check(profile: string | null): string[];
  /** The profiles a command line names. */
  profilesIn(command: string): string[];
  /** The command that prints which other profile this one gets its sign-in from. It fails when there is none. */
  sourceOf?(profile: string | null): string[];
}

/** A profile name that can be typed into a shell as it is. One with anything else in it is not taken from a command. */
const PROFILE_NAME = String.raw`[A-Za-z0-9_][\w.@+=,/-]*`;
const PLAIN_PROFILE = new RegExp(`^${PROFILE_NAME}$`);
const AWS_PROFILE = new RegExp(String.raw`(?:^|[\s;&|("'])(?:AWS_(?:DEFAULT_)?PROFILE=|--profile(?:=|\s+))(["']?)(${PROFILE_NAME})\1(?=$|[\s;&|)"'])`, "g");
const withProfile = (profile: string | null) => (profile === null ? [] : ["--profile", profile]);

/**
 * The sign-ins KerfL looks after, by the id they are kept under. To add one, write down what its program prints and try
 * the check with a sign-in that works and one that has run out: a notice shows only once the check has printed `ranOut` too.
 */
export const SIGN_INS: Record<string, KnownSignIn> = {
  aws: {
    name: "AWS",
    // The AWS CLI's words for `aws login`, and those of the AWS SDKs for JavaScript and Go, which scripts and Terraform print.
    ranOut: /re-?authenticate\b[^\n]{0,60}\baws login\b|your session has expired\. please reauthenticate|login session is invalid, please reauthenticate/i,
    signIn: (profile) => ["aws", "login", ...withProfile(profile)].join(" "),
    check: (profile) => ["aws", "sts", "get-caller-identity", ...withProfile(profile)],
    profilesIn: (command) => [...command.matchAll(AWS_PROFILE)].map(([, , name]) => name!),
    // A profile that takes on a role has no sign-in of its own, and `aws login` refuses it.
    sourceOf: (profile) => ["aws", "configure", "get", "source_profile", ...withProfile(profile)],
  },
};
/** The profile the AWS CLI takes when none is named. */
const DEFAULT_PROFILE = "default";
/** How many profiles may take their sign-in from one another in a row. */
const MAX_SOURCES = 5;

/** While a notice is up its check runs this often, and an answer counts for as long. */
export const CHECK_EVERY_MS = 60_000;
/** The check of a sign-in that works takes a second or two, and longer on a busy Mac. */
const CHECK_TIMEOUT_MS = 30_000;
/** How many commands that end in the shell have the check run at once after the button was used. A new shell starts with some of its own. */
const LOOKS_AFTER_TYPING = 3;
/** For how long after the button was used KerfL watches that shell for the command's end. */
export const WATCH_SHELL_MS = 15 * 60_000;

/** A failed step's sign-in, and the profiles its command named. */
export interface SignedOut {
  kind: string;
  profiles: string[];
}

/** A sign-in that has run out and that the user was told of. `since` is when KerfL noticed, in ms. */
export interface SignInNotice {
  id: string;
  kind: string;
  /** Null for the one the program takes by itself. */
  profile: string | null;
  since: number;
}

/** A notice as the window and the morning report show it. */
export interface SignInView {
  id: string;
  name: string;
  command: string;
  since: number;
}

/** The agents' tools that hand over what a command printed, by the names Claude Code uses and the one KerfL gives Codex's shell. */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["Bash", "Shell", "BashOutput", "TaskOutput"]);
/** Where Claude Code keeps what a background command prints, for its agent to read with the Read tool. */
const BACKGROUND_OUTPUT = /\/tasks\/[^/]+\.output$/;

/**
 * The sign-in that a tool's result says has run out, or null. Only what commands print counts: a page, a file or another
 * agent may well quote the same words.
 */
export function signedOut(tool: string, input: { command?: unknown; file_path?: unknown }, result: string): SignedOut | null {
  if (!COMMAND_TOOLS.has(tool) && !(tool === "Read" && BACKGROUND_OUTPUT.test(String(input.file_path ?? "")))) return null;
  const found = Object.entries(SIGN_INS).find(([, { ranOut }]) => ranOut.test(result));
  if (!found) return null;
  const [kind, { profilesIn }] = found;
  return { kind, profiles: [...new Set(profilesIn(String(input.command ?? "")))].filter((name) => name !== DEFAULT_PROFILE) };
}

export function signInView({ id, kind, profile, since }: SignInNotice): SignInView {
  const { name, signIn } = SIGN_INS[kind]!;
  return { id, name: profile === null ? name : `${name} (${profile})`, command: signIn(profile), since };
}

/** Every notice that is up, the oldest first. */
export function signInViews(store: Pick<Store, "listSignIns">): SignInView[] {
  return store.listSignIns().filter(({ kind }) => kind in SIGN_INS).map(signInView);
}

function ranOutNote({ name, command }: SignInView): string {
  return (
    `[From KerfL: the ${name} sign-in on this Mac has run out. KerfL has told the user, who signs in again themselves: do not ask them to, and do not run \`${command}\` yourself. ` +
    "Carry on with whatever does not need it, and say in your report what waits for it. KerfL tells you here once it works again.]"
  );
}

function worksAgainNote({ name }: SignInView): string {
  return `[From KerfL: the ${name} sign-in works again. Carry on with what waited for it.]`;
}

const SIGN_IN_NOTE = /^\[From KerfL: the [^\]\n]+ sign-in (on this Mac has run out|works again)\. /;

/** Whether what waits to go to a session is a line of KerfL's about a sign-in. What another session sends starts otherwise. */
export function isSignInNote(text: string): boolean {
  return SIGN_IN_NOTE.test(text);
}

/** What a command came to: whether it succeeded, and what it printed. Null when it could not run or took too long. */
export type Ran = { ok: boolean; out: string; err: string } | null;

/**
 * Runs a command as an agent's own would run, without a shell, and with nothing of any account's `env`. A key KerfL looked
 * up is taken out of what it prints too, since a name read from there can end up in a notice.
 */
async function run(cmd: string[]): Promise<Ran> {
  try {
    const process = Bun.spawn(cmd, { cwd: "/", env: childEnv({ id: "", vendor: "claude" }), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: CHECK_TIMEOUT_MS });
    const [out, err] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text()]);
    await process.exited;
    return process.signalCode === null ? { ok: process.exitCode === 0, out: hideSecrets(out), err: hideSecrets(err) } : null;
  } catch {
    return null;
  }
}

/** What the notices need of the sessions and their shells. */
export interface SignInPort {
  /** Gives a session's agent a line from KerfL, which starts a turn when it is idle. */
  tell(sessionId: string, text: string): void;
  /** Types a command and Return into the user's shell of a session, and shows it. */
  type(sessionId: string, command: string): void;
  /** Whether a command runs in that shell now. */
  isShellBusy(sessionId: string): Promise<boolean>;
  /** Called when a notice came or went. */
  changed(): void;
}

/** "unknown" when the check says neither, as without a network, with a profile that does not exist or without the program. */
type Answer = "works" | "ran_out" | "unknown";

/** Where the user was sent to sign in, for seeing when that command ends. */
interface Typed {
  sessionId: string;
  at: number;
  running: boolean;
  looksLeft: number;
}

/**
 * Tells the user once of a sign-in that has run out, however many sessions run into it, and tells those sessions that the
 * user knows. The notice goes, and the sessions hear of it, when the sign-in works again. KerfL never signs in by itself.
 */
export class SignIns {
  private readonly answers = new Map<string, { answer: Answer; at: number }>();
  private readonly asking = new Map<string, Promise<Answer>>();
  private readonly typed = new Map<string, Typed>();
  /** The notices each session was told of, by id. */
  private readonly told: WaitingLists<string>;

  constructor(
    private readonly store: Store,
    private readonly port: SignInPort,
    private readonly runs: (cmd: string[]) => Promise<Ran> = run,
    private readonly now: () => number = Date.now,
  ) {
    this.told = store.waitingLists("signed_out");
  }

  /**
   * Takes note of a step that failed for want of a sign-in. The check has the last word, since a command may also print
   * the words from a file, or name a profile in a way KerfL cannot read. `sessionId` is null for a session that is told
   * nothing, and one whose turn was stopped meanwhile (`signal`) is not told either, as that would start it again.
   */
  async failed(sessionId: string | null, { kind, profiles }: SignedOut, signal: AbortSignal): Promise<void> {
    for (const named of [...profiles, null]) {
      const answer = await this.ask(kind, named);
      const profile = answer === "ran_out" ? await this.source(kind, named) : named;
      // While its notice is up, a check that says nothing, as on a lost network, does not make the failed step wrong.
      const notice = this.notice(idOf(kind, profile)) ?? (answer === "ran_out" ? this.raise(kind, profile) : null);
      if (!notice) continue;
      if (sessionId && !signal.aborted) this.tellOnce(sessionId, notice);
      return;
    }
  }

  /** Looks after the notices that are up. The app calls this every few seconds; the checks run once a minute at most. */
  look(): void {
    for (const notice of this.store.listSignIns()) {
      if (notice.kind in SIGN_INS) this.lookAt(notice).catch((error) => console.error(`[sign-in ${notice.id}]`, error));
    }
  }

  /**
   * Types the command that signs in again into the user's shell of a session, for the user to go on from there.
   * @throws {Error} when the sign-in works again, or a command runs in that shell and would get the text instead.
   */
  async signIn(sessionId: string, id: string): Promise<void> {
    const notice = this.notice(id);
    if (!notice) throw new Error("This sign-in works again.");
    const { command } = signInView(notice);
    if (await this.port.isShellBusy(sessionId)) {
      throw new Error(`Something still runs in this session's shell, so KerfL typed nothing. Finish that first, or run ${command} in another shell.`);
    }
    this.port.type(sessionId, command);
    this.typed.set(id, { sessionId, at: this.now(), running: false, looksLeft: LOOKS_AFTER_TYPING });
    this.askNow(notice).catch((error) => console.error(`[sign-in ${id}]`, error));
  }

  /** Has a session hear nothing more of the sign-ins it was told of, as when the user stopped it or deleted it. */
  forget(sessionId: string): void {
    this.told.delete(sessionId);
  }

  private async lookAt(notice: SignInNotice): Promise<void> {
    const typed = this.typed.get(notice.id);
    if (typed && this.now() - typed.at >= WATCH_SHELL_MS) this.typed.delete(notice.id);
    else if (typed) {
      const running = await this.port.isShellBusy(typed.sessionId);
      const ended = typed.running && !running;
      typed.running = running;
      if (ended) {
        if (--typed.looksLeft === 0) this.typed.delete(notice.id);
        await this.askNow(notice);
        return;
      }
    }
    await this.ask(notice.kind, notice.profile);
  }

  /** Runs the check now, whatever is known, and after one that is under way, which may have begun too early. */
  private async askNow({ id, kind, profile }: SignInNotice): Promise<void> {
    await this.asking.get(id);
    this.answers.delete(id);
    await this.ask(kind, profile);
  }

  /** What the check says, or said within the last minute. One that works takes its notice down. */
  private async ask(kind: string, profile: string | null): Promise<Answer> {
    const id = idOf(kind, profile);
    const known = this.answers.get(id);
    if (known && this.now() - known.at < CHECK_EVERY_MS) return known.answer;
    const asking = this.asking.get(id) ?? this.check(kind, profile).finally(() => this.asking.delete(id));
    this.asking.set(id, asking);
    return asking;
  }

  private async check(kind: string, profile: string | null): Promise<Answer> {
    const id = idOf(kind, profile);
    const { check, ranOut } = SIGN_INS[kind]!;
    const at = this.now();
    const ran = await this.runs(check(profile));
    // On success it prints whose account it is, which is nobody's business here.
    const answer = ran?.ok ? "works" : ran && ranOut.test(ran.err + ran.out) ? "ran_out" : "unknown";
    this.answers.set(id, { answer, at });
    const notice = this.notice(id);
    if (answer === "works" && notice) this.worksAgain(notice);
    return answer;
  }

  /**
   * The profile to sign in with for one whose sign-in ran out: the one it takes its sign-in from, if any. The default profile
   * may take it from another one too. That one's own check has to agree, or its notice would go at once and come back with
   * the next failed step.
   */
  private async source(kind: string, profile: string | null): Promise<string | null> {
    let at = profile;
    const { sourceOf } = SIGN_INS[kind]!;
    for (let steps = 0; sourceOf && steps < MAX_SOURCES; steps++) {
      const ran = await this.runs(sourceOf(at));
      const name = ran?.ok ? ran.out.trim() : "";
      const next = name === DEFAULT_PROFILE ? null : name;
      // One with keys of its own may name itself.
      if (!PLAIN_PROFILE.test(name) || next === at) break;
      at = next;
    }
    return at === profile || (await this.ask(kind, at)) === "ran_out" ? at : profile;
  }

  private notice(id: string): SignInNotice | null {
    return this.store.listSignIns().find((notice) => notice.id === id) ?? null;
  }

  private raise(kind: string, profile: string | null): SignInNotice {
    const notice = { id: idOf(kind, profile), kind, profile, since: this.now() };
    this.store.addSignIn(notice);
    this.port.changed();
    return notice;
  }

  private tellOnce(sessionId: string, notice: SignInNotice): void {
    const told = this.told.get(sessionId) ?? [];
    if (told.includes(notice.id)) return;
    this.told.set(sessionId, [...told, notice.id]);
    this.port.tell(sessionId, ranOutNote(signInView(notice)));
  }

  private worksAgain(notice: SignInNotice): void {
    this.store.deleteSignIn(notice.id);
    this.typed.delete(notice.id);
    // Those of profiles that take their sign-in from this one are out of date now too.
    this.answers.clear();
    this.port.changed();
    for (const sessionId of this.told.keys()) {
      const told = this.told.get(sessionId)!;
      if (!told.includes(notice.id)) continue;
      const left = told.filter((id) => id !== notice.id);
      if (left.length > 0) this.told.set(sessionId, left);
      else this.told.delete(sessionId);
      this.port.tell(sessionId, worksAgainNote(signInView(notice)));
    }
  }
}

const idOf = (kind: string, profile: string | null) => (profile === null ? kind : `${kind}:${profile}`);
