/** An app as the check needs it: `pid` is there when it runs, `path` when it was looked up among the installed ones. */
export interface CheckedApp {
  bundleId: string;
  pid?: number;
  path?: string;
  /** The id it was signed under, which stays when somebody gives a browser another bundle id. */
  signedAs?: string;
}

/** A browser, which a website saved as an app counts as too, any other app, or one that macOS has not told KerfL enough about. */
export type AppKind = "browser" | "other" | "unknown";

/** What an app says of itself in its own Info.plist. */
export interface AppFacts {
  /** The kinds of links it opens, such as `https`. */
  schemes: string[];
  /** Whether it is a website that a browser saved as an app. */
  savedWebsite: boolean;
}

export interface MacAnswer {
  /** The ids of the apps macOS offers for both http and https links. */
  offered: string[];
  /** The facts of each app that was asked about, in their order, or null for one that could not be read. */
  facts: (AppFacts | null)[];
}

/**
 * The Info.plist keys by which an app says that it is a website saved from a browser. Every Chromium browser writes the first
 * one, whatever its name; Safari's web apps have the second, because macOS makes them from a template inside Safari.
 */
const SAVED_WEBSITE_KEYS = ["CrAppModeShortcutID", "LSTemplateApplication"];

/**
 * Prints a `MacAnswer` for the apps in its argument. It reads each app's own Info.plist besides asking macOS which apps it
 * offers for web links, because macOS offers no app that runs from a temporary folder, and no saved website at all.
 * Opening HTML files does not count: editors do that too, and some browsers do not say so.
 */
const SCRIPT = `
ObjC.import("AppKit");
const SAVED_WEBSITE_KEYS = ${JSON.stringify(SAVED_WEBSITE_KEYS)};

function offeredFor(link) {
  const urls = $.NSWorkspace.sharedWorkspace.URLsForApplicationsToOpenURL($.NSURL.URLWithString(link));
  const ids = [];
  for (let i = 0; i < urls.count; i++) {
    const bundle = $.NSBundle.bundleWithURL(urls.objectAtIndex(i));
    if (!bundle.isNil() && !bundle.bundleIdentifier.isNil()) ids.push(ObjC.unwrap(bundle.bundleIdentifier));
  }
  return ids;
}

function whereIs(asked) {
  if (asked.pid === undefined) return asked.path ? $.NSURL.fileURLWithPath(asked.path) : null;
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(asked.pid);
  return app.isNil() || app.bundleURL.isNil() ? null : app.bundleURL;
}

function factsOf(asked) {
  const url = whereIs(asked);
  if (!url) return null;
  const isFolder = Ref();
  if (!$.NSFileManager.defaultManager.fileExistsAtPathIsDirectory(url.path, isFolder)) return null;
  // A program without a bundle has no Info.plist, and is neither a browser nor a saved website.
  if (!isFolder[0]) return { schemes: [], savedWebsite: false };
  const bundle = $.NSBundle.bundleWithURL(url);
  // Without an Info.plist it says nothing, and with another id it is not the app that was asked about.
  if (bundle.isNil() || Number(bundle.infoDictionary.count) === 0) return null;
  const id = bundle.bundleIdentifier.isNil() ? "" : ObjC.unwrap(bundle.bundleIdentifier);
  if (id.toLowerCase() !== asked.bundleId.toLowerCase()) return null;
  const types = [].concat(ObjC.deepUnwrap(bundle.objectForInfoDictionaryKey("CFBundleURLTypes")) || []);
  const schemes = types.flatMap((type) => [].concat((type && type.CFBundleURLSchemes) || [])).map((scheme) => String(scheme).toLowerCase());
  return { schemes, savedWebsite: SAVED_WEBSITE_KEYS.some((key) => !bundle.objectForInfoDictionaryKey(key).isNil()) };
}

function run(argv) {
  const https = offeredFor("https://example.com");
  const offered = offeredFor("http://example.com").filter((id) => https.includes(id));
  return JSON.stringify({ offered, facts: JSON.parse(argv[0]).map(factsOf) });
}`;

const ASK_TIMEOUT_MS = 10_000;

/** Asks macOS about these apps. It needs no permission and takes about 0.1 seconds. */
export async function askMacOS(apps: CheckedApp[]): Promise<MacAnswer> {
  const asked = JSON.stringify(apps.map(({ bundleId, pid, path }) => ({ bundleId, pid, path })));
  const proc = Bun.spawn(["/usr/bin/osascript", "-l", "JavaScript", "-e", SCRIPT, asked], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: ASK_TIMEOUT_MS });
  const printed = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) throw new Error("osascript failed");
  return JSON.parse(printed) as MacAnswer;
}

/** Tells browsers, and the websites saved as apps from them, from other apps, also when KerfL has never heard of them. */
export class BrowserCheck {
  /**
   * Processes found to be no browser. What an app says of itself stays the same while it runs, so each is asked about once.
   * A program without a bundle id is asked about each time: the next one with its process number would look the same here.
   */
  private readonly cleared = new Set<string>();

  constructor(private readonly ask: (apps: CheckedApp[]) => Promise<MacAnswer> = askMacOS) {}

  /**
   * What each of `apps` is. An app stays unknown, and is asked about again the next time, when it could not be read and when
   * macOS gave no usable answer. An answer that offers no app at all for web links is not usable, since every Mac has Safari.
   */
  async kindsOf<T extends CheckedApp>(apps: T[]): Promise<Map<T, AppKind>> {
    const kinds = new Map<T, AppKind>(apps.map((app) => [app, this.cleared.has(processKey(app)) ? "other" : "unknown"]));
    const open = apps.filter((app) => kinds.get(app) === "unknown");
    if (open.length === 0) return kinds;
    const answer = await this.ask(open).catch(() => null);
    if (!answer || answer.offered.length === 0) return kinds;
    const offered = new Set(answer.offered.map((id) => id.toLowerCase()));
    for (const [index, app] of open.entries()) {
      const facts = answer.facts[index];
      if ([app.bundleId, app.signedAs].some((id) => id && offered.has(id.toLowerCase())) || (facts && isBrowser(facts))) kinds.set(app, "browser");
      else if (facts) {
        kinds.set(app, "other");
        if (app.pid !== undefined && app.bundleId) this.cleared.add(processKey(app));
      }
    }
    return kinds;
  }
}

function isBrowser(facts: AppFacts): boolean {
  return facts.savedWebsite || (facts.schemes.includes("http") && facts.schemes.includes("https"));
}

function processKey(app: CheckedApp): string {
  return `${app.pid}:${app.bundleId}`;
}
