/** An app as the check needs it: `pid` is there when it runs. */
export interface CheckedApp {
  bundleId: string;
  pid?: number;
}

/**
 * Prints the ids of the apps that open both http and https links, as JSON. It asks macOS which apps it offers for such
 * links, and reads what each running app says it opens in its own Info.plist, because macOS offers no app that runs
 * from a temporary folder. Opening HTML files does not count: editors do that too, and some browsers do not say so.
 */
const SCRIPT = `
ObjC.import("AppKit");
function run() {
  const workspace = $.NSWorkspace.sharedWorkspace;
  const offeredFor = (link) => {
    const urls = workspace.URLsForApplicationsToOpenURL($.NSURL.URLWithString(link));
    const ids = [];
    for (let i = 0; i < urls.count; i++) {
      const bundle = $.NSBundle.bundleWithURL(urls.objectAtIndex(i));
      if (!bundle.isNil() && !bundle.bundleIdentifier.isNil()) ids.push(ObjC.unwrap(bundle.bundleIdentifier));
    }
    return ids;
  };
  const https = offeredFor("https://example.com");
  const found = offeredFor("http://example.com").filter((id) => https.includes(id));
  const running = workspace.runningApplications;
  for (let i = 0; i < running.count; i++) {
    const app = running.objectAtIndex(i);
    // Numbers from macOS arrive here as text; 0 is an app with a Dock icon.
    if (Number(app.activationPolicy) !== 0 || app.bundleURL.isNil() || app.bundleIdentifier.isNil()) continue;
    const bundle = $.NSBundle.bundleWithURL(app.bundleURL);
    if (bundle.isNil()) continue;
    const types = [].concat(ObjC.deepUnwrap(bundle.objectForInfoDictionaryKey("CFBundleURLTypes")) || []);
    const schemes = types.flatMap((type) => [].concat((type && type.CFBundleURLSchemes) || [])).map((scheme) => String(scheme).toLowerCase());
    if (schemes.includes("http") && schemes.includes("https")) found.push(ObjC.unwrap(app.bundleIdentifier));
  }
  return JSON.stringify(found);
}`;

const ASK_TIMEOUT_MS = 10_000;

/** Asks macOS for the ids of the apps registered for web links. It needs no permission and takes about 0.1 seconds. */
export async function askMacOS(): Promise<string[]> {
  const proc = Bun.spawn(["/usr/bin/osascript", "-l", "JavaScript", "-e", SCRIPT], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: ASK_TIMEOUT_MS });
  const printed = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) throw new Error("osascript failed");
  return JSON.parse(printed) as string[];
}

/** Knows which apps are registered with macOS for web links, which is what makes an app KerfL has never heard of a browser. */
export class WebLinkApps {
  /** Processes found not to be registered. What an app says it opens stays the same while it runs, so each is asked about once. */
  private readonly cleared = new Set<string>();

  constructor(private readonly ask: () => Promise<string[]> = askMacOS) {}

  /**
   * The ids of those of `apps` that are registered. Without a usable answer it throws, so that nobody takes a browser for
   * another app; no app at all is no usable answer, since every Mac has Safari.
   */
  async among(apps: CheckedApp[]): Promise<Set<string>> {
    const open = apps.filter((app) => !this.cleared.has(processKey(app)));
    if (open.length === 0) return new Set();
    const registered = new Set((await this.ask().catch(() => [])).map((id) => id.toLowerCase()));
    if (registered.size === 0) throw new Error("KerfL could not ask macOS which apps are web browsers, and it does not click or type in an app before it knows. Try again.");
    const found = new Set<string>();
    for (const app of open) {
      if (registered.has(app.bundleId.toLowerCase())) found.add(app.bundleId);
      else if (app.pid !== undefined) this.cleared.add(processKey(app));
    }
    return found;
  }
}

function processKey(app: CheckedApp): string {
  return `${app.pid ?? "not running"}:${app.bundleId}`;
}
