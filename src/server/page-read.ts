import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { checkAddress, localLookup, PageError, publicLookup, type Place } from "./page-address.ts";
import { pageProcesses } from "./page-processes.ts";
import { pageText, SIGN_IN_PATH, type PageText } from "./page-text.ts";

/** One thing to do on a page of this computer. */
export type Step =
  | { action: "click"; target: string }
  | { action: "type"; target: string | null; text: string }
  | { action: "press"; key: string }
  | { action: "wait"; text: string | null; ms: number }
  | { action: "screenshot" };

/** What the engine asks of the process that reads one page. */
export interface PageRequest {
  url: string;
  steps: Step[];
  /** Whether to run the page's scripts even when its text seems complete without them. */
  runScripts: boolean;
  /** Whether to keep menus, sidebars and footers. */
  whole: boolean;
  /** How wide the page is shown, in its own pixels. */
  width: number;
  /** KerfL's own ports. */
  closedPorts: number[];
  /** How long the read may take in all. The engine ends it then, and the process itself a little later. */
  limitMs: number;
  /** How much memory a page with its scripts running may take, in all its processes together. */
  limitBytes: number;
}

/** How a page was read: as the text the site offers, from its HTML alone, or with its scripts run. */
export type Way = "text" | "download" | "view";

export interface PageRead {
  way: Way;
  /** Where the page was in the end, after any redirects. */
  url: string;
  title: string;
  text: string;
  leftOut: number;
  /** What KerfL has to say about this read, such as that the site answered 404. */
  notes: string[];
  /** What the page or its site has to say about those notes, such as the choices of a list. It is shown as theirs. */
  details: string[];
  /** Errors and warnings a page of this computer wrote to its console. */
  console: string[];
  /** Screenshots, as JPEG in base64. */
  images: string[];
}
/** Why a page was not read, in KerfL's words, and in `said` what its site had to say about it. */
export interface PageProblem {
  problem: string;
  needsChrome: boolean;
  said: string;
}
export type PageAnswer = { page: PageRead } | PageProblem;

/** The part of `Bun.WebView` that KerfL uses. */
export interface View {
  readonly url: string;
  navigate(url: string): Promise<void>;
  evaluate(script: string): Promise<unknown>;
  click(x: number, y: number): Promise<void>;
  type(text: string): Promise<void>;
  press(key: string, options?: { modifiers?: string[] }): Promise<void>;
  screenshot(options: { format: "jpeg"; quality: number; encoding: "base64" }): Promise<string>;
  close(): void;
}
export type OpenView = (width: number, onConsole: (type: string, ...values: unknown[]) => void) => View;

/** What a test hands in to have a server of its own stand for a public site, or a view that misbehaves. */
export interface Ways {
  lookup?: LookupFunction;
  openView?: OpenView;
}

/** A page's HTML or text beyond this is not read. The longest ordinary pages are a few MB. */
export const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 10;
const DOWNLOAD_MS = 12_000;
/** The site's own Markdown is worth this wait at most when its HTML is here already. */
const MARKDOWN_MS = 4_000;
const LOAD_MS = 8_000;
/** For how long a page's text has to stay as it is to count as drawn. */
const STILL_MS = 400;
/** The same for a page that says it is busy or shows next to nothing, since it is probably waiting for its data. */
const STILL_BUSY_MS = 1500;
/** The same after typing, which seldom changes more than the field. */
const STILL_TYPED_MS = 100;
const LOOK_EVERY_MS = 100;
const SETTLE_MS = 4_000;
/** How long one question to the page may take. One that takes longer has scripts that never let go. */
const EVALUATE_MS = 5_000;
const TARGET_MS = 5_000;
export const MAX_WAIT_MS = 10_000;
const VIEW_HEIGHT = 800;
/** How often the page's memory is looked at. A page can fill a GB in the meantime, but not much more. */
const MEMORY_EVERY_MS = 200;
const CONSOLE_LINES = 20;
const CONSOLE_CHARS = 300;

const ACCEPT = "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.9, text/plain;q=0.8, */*;q=0.5";
/** Says that this is a program and not a browser. It names neither KerfL nor the user. */
const USER_AGENT = "Mozilla/5.0 (compatible; page-reader)";

interface Download {
  url: URL;
  place: Place;
  status: number;
  headers: IncomingMessage["headers"];
  type: string;
  body: string;
  /** Whether the page went on past `MAX_PAGE_BYTES`. */
  cut: boolean;
}

function lookupFor(place: Place, ways: Ways): LookupFunction {
  return place === "local" ? localLookup : (ways.lookup ?? publicLookup);
}

/** Makes one request, with no cookies and nothing about the user in it. */
function requestOnce(url: URL, place: Place, accept: string, ways: Ways, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const request = send(
      url,
      {
        lookup: lookupFor(place, ways),
        signal,
        agent: false,
        headers: { accept, "accept-encoding": "gzip, br", "accept-language": "en, *;q=0.5", "user-agent": USER_AGENT },
        // A dev server's certificate is its own making, and what it sends does not leave this computer.
        ...(place === "local" ? { rejectUnauthorized: false } : {}),
      },
      resolve,
    );
    request.on("error", reject);
    request.end();
  });
}

const DECODERS: Record<string, () => NodeJS.ReadWriteStream> = { gzip: createGunzip, "x-gzip": createGunzip, br: createBrotliDecompress, deflate: createInflate };

/** Reads an answer's body up to `MAX_PAGE_BYTES`, counted after unpacking, so that a small answer cannot grow without end. */
async function bodyOf(answer: IncomingMessage): Promise<{ bytes: Buffer; cut: boolean }> {
  const decoder = DECODERS[String(answer.headers["content-encoding"] ?? "").trim().toLowerCase()];
  const stream = decoder ? answer.pipe(decoder()) : answer;
  if (decoder) answer.on("error", (error) => (stream as unknown as { destroy(error: Error): void }).destroy(error));
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_PAGE_BYTES) {
      answer.destroy();
      break;
    }
  }
  return { bytes: Buffer.concat(chunks).subarray(0, MAX_PAGE_BYTES), cut: size > MAX_PAGE_BYTES };
}

function decoded(bytes: Buffer, type: string): string {
  const named = type.match(/charset\s*=\s*"?([\w-]+)/i)?.[1] ?? bytes.subarray(0, 2048).toString("latin1").match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i)?.[1];
  try {
    return new TextDecoder((named ?? "utf-8") as "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** What kind of file an answer is. The site's own word for it is not passed on, since it can be any text. */
function fileKind(type: string): string {
  const kinds: [RegExp, string][] = [[/^application\/pdf/i, "a PDF"], [/^image\//i, "an image"], [/^video\//i, "a video"], [/^audio\//i, "a sound"], [/zip|compressed|x-tar/i, "an archive"]];
  return kinds.find(([pattern]) => pattern.test(type))?.[1] ?? "a file";
}

const isReadable = (type: string) => type === "" || /^text\/|[/+](json|xml|javascript|yaml|x-yaml|toml|markdown)\b|^application\/(x-)?(sh|ndjson)/i.test(type);
const isHtml = ({ type, body }: Download) => /^(text\/html|application\/xhtml\+xml)/i.test(type) || (type === "" && /^\s*</.test(body));

/** Where a site sends the reader on to, if it may be opened. */
function ledTo(location: string, from: URL, closedPorts: number[]): { url: URL; place: Place } {
  const next = URL.parse(location, from);
  if (!next) throw new PageError("The site sends the reader on to something that is not a web address.", false, `Address: ${location}`);
  try {
    return checkAddress(next, closedPorts);
  } catch (error) {
    throw new PageError(`The site sends the reader on to another address. ${wordsFor(error).problem}`, false, `Address: ${next.href}`);
  }
}

/** An error as KerfL may tell it. What an unknown one says can come from the page, whose scripts can throw what they like. */
function wordsFor(error: unknown): PageProblem {
  if (error instanceof PageError) return { problem: error.message, needsChrome: error.needsChrome, said: error.said };
  return { problem: "Something went wrong while the page was read.", needsChrome: false, said: error instanceof Error ? error.message : String(error) };
}

/** Downloads a page, following redirects only to addresses the reader may open. A public site cannot lead to this computer. */
async function download(address: string, request: Pick<PageRequest, "closedPorts">, ways: Ways, accept = ACCEPT, limitMs = DOWNLOAD_MS): Promise<Download> {
  const signal = AbortSignal.timeout(limitMs);
  let { url, place } = checkAddress(address, request.closedPorts);
  const asked = url.href;
  const problem = (words: string, needsChrome = false) => new PageError(words, needsChrome, url.href === asked ? "" : `Address: ${url.href}`);
  for (let hops = 0; ; hops++) {
    try {
      const answer = await requestOnce(url, place, accept, ways, signal);
      const status = answer.statusCode ?? 0;
      const location = answer.headers.location;
      if (status >= 300 && status < 400 && location) {
        answer.destroy();
        if (hops >= MAX_REDIRECTS) throw problem("The site keeps sending the reader on to another address, as sites do that need a cookie.", place === "public");
        const next = ledTo(location, url, request.closedPorts);
        if (place === "public" && next.place === "local") throw new PageError("The site sends the reader on to an address on this computer, which it does not follow.", false, `Address: ${next.url.href}`);
        ({ url, place } = next);
        continue;
      }
      const type = String(answer.headers["content-type"] ?? "").trim();
      if (!isReadable(type)) {
        answer.destroy();
        throw problem(`This is ${fileKind(type)} and not a page. The page reader downloads no files; use your shell for that.`);
      }
      const { bytes, cut } = await bodyOf(answer);
      return { url, place, status, headers: answer.headers, type, body: decoded(bytes, type), cut };
    } catch (error) {
      if (error instanceof PageError) throw error;
      if (signal.aborted) throw problem(`The site did not answer within ${limitMs / 1000} seconds.`);
      const { code } = error as { code?: unknown };
      // The rest of the message can quote the site, such as the names in its certificate.
      const known = typeof code === "string" && /^[A-Z][A-Z_\d]{2,60}$/.test(code) ? ` (${code})` : "";
      throw new PageError(`The site could not be reached${known}.`, false, wordsFor(error).said);
    }
  }
}

/** Beyond this a page has something to say besides a refusal, a check or a sign-in form. */
const NOTICE_CHARS = 1500;
const REFUSALS = [401, 402, 403, 407, 429, 451];
const CHECK_TITLE = /^(just a moment|attention required|one moment|access denied|access to this page has been denied|verify(ing)? (you are|that you are|you're)|are you (a )?(robot|human)|pardon our interruption|security (check|verification)|human verification|bot verification|robot check|please wait)/i;
const CHECK_PARTS = /challenge-platform|cf-chl|cf-turnstile|captcha-delivery|px-captcha|g-recaptcha|h-captcha|awswaf|_Incapsula_Resource|geo\.captcha/i;
const CHECK_WORDS = /(verify|confirm|prove|checking)\b.{0,40}\b(human|robot|bot|browser)|unusual traffic|complete the captcha/i;
/** Hosts that are there to sign in on, such as accounts.google.com. */
const SIGN_IN_HOST = /^(log-?in|sign-?in|sso|accounts?)\.[^.]+\./i;
/** Hosts that people sign in on, and that can have pages to read as well. */
const MAYBE_SIGN_IN_HOST = /^(auth|idp?|identity)\.[^.]+\.|\.(okta|oktapreview|auth0|onelogin|b2clogin|ciamlogin|amazoncognito)\.com$/i;

const siteOf = ({ hostname }: URL) => hostname.replace(/^www\./, "");
const pathOf = ({ pathname }: URL) => pathname.toLowerCase().replace(/\/+$/, "");

/**
 * Tells whether a site sent the reader from the page it asked for to its sign-in. An address that is named after signing in
 * is not enough, since guides on that subject have one too, and a page with much to say has to be on a host for it as well.
 */
function sentToSignIn(asked: URL, now: URL, offersSignIn: boolean, short: boolean): boolean {
  const elsewhere = siteOf(asked) !== siteOf(now);
  // The same page with https, another case or a slash at the end is no other page.
  if (!elsewhere && pathOf(asked) === pathOf(now)) return false;
  const named = SIGN_IN_PATH.test(now.pathname);
  if (elsewhere && SIGN_IN_HOST.test(siteOf(now)) && (named || short)) return true;
  if (!named || !short) return false;
  if (elsewhere && MAYBE_SIGN_IN_HOST.test(siteOf(now))) return true;
  // A sign-in is told where to go back to.
  const leadsBack = [...now.searchParams.values()].some((value) => {
    const back = /^(\/|https?:)/i.test(value) ? URL.parse(value, now) : null;
    return back !== null && (value.startsWith("/") ? pathOf(back) === pathOf(asked) : siteOf(back) === siteOf(asked));
  });
  return offersSignIn || leadsBack;
}

/**
 * Refuses a public page that is only for the user's own browser. The reader does not try to get past any of these.
 * @throws {PageError} for a refusal, a check for robots or a sign-in page.
 */
function leaveToChrome(asked: string, page: { url: URL; status: number; challenged: boolean; html: string }, { title, text, asksForSignIn, offersSignIn }: PageText): void {
  const leave = (why: string) => new PageError(why, true, page.url.href === new URL(asked).href ? "" : `Address: ${page.url.href}`);
  const short = text.length < NOTICE_CHARS;
  const hasCheck = CHECK_PARTS.test(page.html);
  const refused = page.status >= 400;
  if (page.challenged || (short && (CHECK_TITLE.test(title) || (hasCheck && refused) || (CHECK_WORDS.test(text) && (hasCheck || refused))))) throw leave("The site shows a check for robots.");
  if (page.status === 401) throw leave("The site asks for a sign-in.");
  if (REFUSALS.includes(page.status)) throw leave(`The site refuses the page reader (it answered ${page.status}).`);
  if ((short && asksForSignIn) || sentToSignIn(new URL(asked), page.url, offersSignIn, short)) throw leave("The site shows a sign-in page.");
}

/** Where the site says its own Markdown of this page is, if that is on the same site. */
function ownMarkdown(page: Download, parsed: PageText): string | null {
  const header = String(page.headers.link ?? "").match(/<([^>]+)>[^,]*\btype="?text\/(?:x-)?markdown/i)?.[1];
  const address = parsed.markdownAt ?? (header ? URL.parse(header, page.url)?.href : null);
  return address && new URL(address).host === page.url.host ? address : null;
}

/**
 * Reads one page: the site's own text if it offers one, else its HTML turned into text, else what it shows once its scripts
 * have run. `ways` is for tests.
 * @throws {PageError} when the page cannot or may not be read.
 */
export async function readPage(request: PageRequest, ways: Ways = {}): Promise<PageRead> {
  const { place } = checkAddress(request.url, request.closedPorts);
  if (request.steps.length > 0) {
    if (place === "public") throw new PageError("Clicking, typing and screenshots work only on pages served from this computer.", true);
    return readInView(request.url, 200, request, ways);
  }

  const page = await download(request.url, request, ways);
  if (page.place === "local" && TAB_LIST.test(page.body)) throw new PageError(DEBUGGED);
  const notes: string[] = [];
  if (page.status >= 400) notes.push(`The site answered ${page.status}.`);
  if (page.cut) notes.push(`The page is longer than ${MAX_PAGE_BYTES / 1024 / 1024} MB; what comes after that was not read.`);
  const details: string[] = [];
  const read = { url: page.url.href, notes, details, console: [], images: [] };
  if (!isHtml(page)) {
    if (page.place === "public" && REFUSALS.includes(page.status)) throw new PageError(`The site refuses the page reader (it answered ${page.status}).`, true);
    return { ...read, way: "text", title: "", text: page.body, leftOut: 0 };
  }

  const parsed = pageText(page.body, page.url.href, { whole: request.whole, controls: page.place === "local" });
  const { title, leftOut } = parsed;
  if (page.place === "public") {
    const challenged = page.headers["cf-mitigated"] === "challenge" || page.headers["x-amzn-waf-action"] !== undefined;
    leaveToChrome(request.url, { url: page.url, status: page.status, challenged, html: page.body }, parsed);
  }
  const markdownAt = page.status < 400 ? ownMarkdown(page, parsed) : null;
  if (markdownAt && !request.runScripts) {
    const own = await download(markdownAt, request, ways, ACCEPT, MARKDOWN_MS).catch(() => null);
    if (own && own.status === 200 && !isHtml(own) && own.body.trim()) return { ...read, way: "text", title, text: own.body, leftOut: 0 };
  }
  if (!request.runScripts && !parsed.needsScripts) return { ...read, way: "download", title, text: parsed.text, leftOut };

  try {
    if (page.place === "public" && page.url.protocol !== "https:") throw new PageError(ONLY_HTTPS);
    const shown = await readInView(page.url.href, page.status, request, ways);
    return { ...shown, notes: [...notes, ...shown.notes] };
  } catch (error) {
    if (error instanceof PageError && error.needsChrome) throw error;
    const { problem, said } = wordsFor(error);
    if (said) details.push(said);
    notes.push(`The page seems to need its scripts, and KerfL could not run them: ${problem} This is only what its HTML holds. If that is not enough, the page needs the user's Chrome.`);
    return { ...read, way: "download", title, text: parsed.text, leftOut };
  }
}

/**
 * The one rule that WebKit helps with: it asks for names itself, so one could lead it to this computer after KerfL looked it
 * up, but no server here can prove to be that site. It also keeps an https page from reading what a dev server on http says.
 */
const ONLY_HTTPS = "KerfL runs the scripts of a public page only over https.";

/** A browser that is being debugged lists its tabs as JSON, on whatever port it was given. */
const TAB_LIST = /^\s*[[{][^]*"webSocketDebuggerUrl"/;
const DEBUGGED = "A browser is debugged on this port. The page reader does not open it.";

/** Opens a page in WebKit without a window. Its store is its own and kept in memory only. */
const openWebKit: OpenView = (width, onConsole) => {
  const { WebView } = Bun as unknown as { WebView?: new (options: object) => View };
  if (!WebView) throw new PageError("This version of Bun has no windowless browser.");
  if (process.platform !== "darwin") throw new PageError("The windowless browser is there only on macOS.");
  return new WebView({ backend: "webkit", dataStore: "ephemeral", width, height: VIEW_HEIGHT, console: onConsole });
};

/** Waits for `work`, but not longer than `limitMs`. */
async function within<T>(work: Promise<T>, limitMs: number, problem: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PageError(problem)), limitMs);
  });
  return Promise.race([work, tooLong]).finally(() => clearTimeout(timer));
}

/** How far the page is, whether it lists a browser's tabs, and where it is, as a line that changes when its text does. */
const HOW_FAR = `(() => {
  const text = document.body ? document.body.innerText.trim() : "";
  const busy = text.length < 40 || /^(loading|please wait)/i.test(text) || document.querySelector('[aria-busy="true"], [role="progressbar"]');
  return [document.readyState, busy ? "busy" : "still", ${TAB_LIST}.test(text) ? "tabs" : "page", text.length, location.href].join(" ");
})()`;

/**
 * Tells whether a field is for a password, a code or payment details, by its type and by what the page calls it. A field
 * that shows a password after a click on an eye is no longer of that type, but keeps its name.
 */
const IS_SECRET = `((field) => {
  if (!/^(INPUT|TEXTAREA|SELECT)$/.test(field.tagName) && !field.isContentEditable) return false;
  if (field.type === "password" || /password|one-time-code|\\bcc-/i.test(field.getAttribute("autocomplete") || "")) return true;
  const names = [field.getAttribute("name"), field.id, field.getAttribute("placeholder"), field.getAttribute("aria-label"), ...[...(field.labels || [])].map((label) => label.textContent)];
  return /pass ?(word|code|phrase)|card ?(number|num|no)\\b|\\bcc ?(number|num|no|exp|csc|cvv)|\\b(pwd|cvv2?|cvc2?|csc|iban|otp|totp|ssn)\\b|(security|verification|one time|authentication) code|\\bpin ?(code|number)|(account|routing) number|sort code/i
    .test(names.filter(Boolean).join(" | ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[\\s_-]+/g, " "));
})`;

/** The page as HTML, without what it does not show and with what its fields hold now, except in password fields. */
const SHOWN_HTML = `(() => {
  const root = document.documentElement;
  if (!root) return "";
  const copy = root.cloneNode(true);
  const from = root.querySelectorAll("*"), to = copy.querySelectorAll("*");
  for (let i = 0; i < from.length; i++) {
    const element = from[i], twin = to[i], tag = element.tagName;
    if (!twin) break;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") { if (!document.head || !document.head.contains(element)) twin.setAttribute("hidden", ""); }
    if (tag === "INPUT") {
      if (element.type === "checkbox" || element.type === "radio") twin.toggleAttribute("checked", element.checked);
      else twin.setAttribute("value", element.type === "password" ? (element.value ? "x" : "") : element.value);
    } else if (tag === "TEXTAREA") twin.textContent = element.value;
    else if (tag === "OPTION") twin.toggleAttribute("selected", element.selected);
  }
  return "<!doctype html>" + copy.outerHTML.slice(0, ${MAX_PAGE_BYTES});
})()`;

/**
 * Finds the element a step is about: by CSS selector, or by its words when the target starts with `text=`. Scrolls it to
 * the middle and answers where to click, or what is in the way.
 */
const findTarget = (target: string) => `((target) => {
  const at = location.href;
  const words = target.startsWith("text=") ? target.slice(5).replace(/\\s+/g, " ").trim().toLowerCase() : null;
  const shown = (element) => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0 && getComputedStyle(element).visibility !== "hidden"; };
  let found;
  if (words === null) {
    try { found = [...document.querySelectorAll(target)]; } catch { return { at, problem: "selector" }; }
  } else {
    const said = (element) => [element.innerText, element.getAttribute("aria-label"), element.placeholder, /^(submit|button|reset)$/.test(element.type) ? element.value : ""].filter(Boolean).map((text) => String(text).replace(/\\s+/g, " ").trim().toLowerCase());
    const usable = [...document.querySelectorAll("a, button, input, select, textarea, label, summary, [role], [onclick], [tabindex]")];
    found = usable.filter((element) => said(element).includes(words));
    if (!found.some(shown)) found = usable.filter((element) => said(element).some((text) => text.includes(words)));
    if (!found.some(shown)) found = [...document.querySelectorAll("body *")].filter((element) => said(element)[0] === words).reverse();
  }
  const element = found.find(shown);
  if (!element) return { at, problem: found.length > 0 ? "hidden" : "missing" };
  const field = element.tagName === "LABEL" && element.control ? element.control : element;
  const kind = field.tagName.toLowerCase(), type = String(field.type || "").toLowerCase();
  if (kind === "iframe" || kind === "frame") return { at, problem: "frame" };
  element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const box = element.getBoundingClientRect();
  const x = Math.min(Math.max(box.left + box.width / 2, 1), innerWidth - 1), y = Math.min(Math.max(box.top + box.height / 2, 1), innerHeight - 1);
  const top = document.elementFromPoint(x, y);
  if (!top || !(element.contains(top) || top.contains(element))) return { at, problem: "covered", by: top ? "<" + top.tagName.toLowerCase() + (top.id ? " id=" + top.id : "") + ">" : "" };
  return { at, x, y, kind, type, secret: ${IS_SECRET}(field), editable: field.isContentEditable || kind === "textarea" || kind === "input" };
})(${JSON.stringify(target)})`;

/** What can be wrong with a step's target, in KerfL's words. A page can make its answer say anything, so it only picks one. */
const TARGET_PROBLEMS = new Map([
  ["selector", "is not a valid CSS selector"],
  ["missing", "is not on the page"],
  ["hidden", "is not visible"],
  ["frame", "is another page inside this one, which the reader does not reach into"],
  ["covered", "is covered by something else"],
]);

interface Target {
  at: string;
  problem?: string;
  /** What covers it. */
  by?: string;
  x: number;
  y: number;
  kind: string;
  type: string;
  secret: boolean;
  editable: boolean;
}

/**
 * Tells what has the cursor: "none", a "field" or something else that can have it, a "secret" field, another page in a
 * "frame", or a part that is "closed" to the page's own scripts too. With `select` also selects what the field holds, so that
 * typing replaces it.
 */
const cursorAt = (select: boolean) => `((select) => {
  let field = document.activeElement;
  while (field && field.shadowRoot && field.shadowRoot.activeElement) field = field.shadowRoot.activeElement;
  if (!field || field === document.body || field === document.documentElement) return "none";
  if (/^(IFRAME|FRAME|OBJECT|EMBED)$/.test(field.tagName)) return "frame";
  if (field.tagName.includes("-") && !field.shadowRoot && !field.isContentEditable) return "closed";
  if (${IS_SECRET}(field)) return "secret";
  if (select && typeof field.select === "function") field.select();
  else if (select && field.isContentEditable) getSelection().selectAllChildren(field);
  return "field";
})(${select})`;

/** Sets the list of choices or the date at a point, which cannot be typed into, and tells the page as a user's choice would. */
const setField = ({ x, y }: Target, value: string) => `((x, y, value) => {
  let field = document.elementFromPoint(x, y)?.closest("select, input, label");
  if (field && field.tagName === "LABEL") field = field.control;
  if (!field) return { problem: "gone" };
  if (field.tagName === "SELECT") {
    const wanted = value.trim().toLowerCase();
    const option = [...field.options].find((one) => one.text.trim().toLowerCase() === wanted || one.value.toLowerCase() === wanted);
    if (!option) return { problem: "choice", choices: [...field.options].slice(0, 20).map((one) => one.text.trim()).join(" / ").slice(0, 500) };
    field.value = option.value;
  } else {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, value);
    if (field.value !== value) return { problem: "value" };
  }
  field.dispatchEvent(new Event("input", { bubbles: true }));
  field.dispatchEvent(new Event("change", { bubbles: true }));
  return null;
})(${Number(x)}, ${Number(y)}, ${JSON.stringify(value)})`;
const SET_NOT_TYPED = /^(date|time|month|week|datetime-local|color|range)$/;

const MODIFIERS: Record<string, string> = { shift: "Shift", ctrl: "Control", control: "Control", alt: "Alt", option: "Alt", cmd: "Meta", command: "Meta", meta: "Meta" };
const KEYS = ["Enter", "Tab", "Space", "Backspace", "Delete", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"];

/** Reads a key such as `Enter` or `Meta+a`. */
export function parseKey(value: string): { key: string; modifiers: string[] } {
  const parts = value.split("+").map((part) => part.trim());
  const last = parts.pop() ?? "";
  const key = KEYS.find((name) => name.toLowerCase() === last.toLowerCase()) ?? ([...last].length === 1 ? last : null);
  const modifiers = parts.map((part) => MODIFIERS[part.toLowerCase()]);
  if (!key || modifiers.includes(undefined)) throw new PageError(`There is no key ${JSON.stringify(value)}. Use one of ${KEYS.join(", ")}, or a character, with Shift, Control, Alt or Meta before it, such as Meta+a.`);
  if (modifiers.includes("Meta") && /^[cvx]$/i.test(key)) throw new PageError("The page reader keeps away from the user's clipboard, so it does not press the keys to copy, cut or paste.");
  return { key, modifiers: modifiers as string[] };
}

/** Whether a key only leaves the field or part that has the cursor. */
const leaves = (key: string, modifiers: string[]) => (key === "Tab" && modifiers.every((modifier) => modifier === "Shift")) || (key === "Escape" && modifiers.length === 0);

/** A page open in the windowless browser, for as long as one read takes. */
class OpenPage {
  readonly console: string[] = [];
  private readonly view: View;
  private failure: Error | null = null;
  private loaded = false;
  /** The addresses the page was at that may be read. */
  private readonly allowed = new Map<string, { url: URL; place: Place }>();

  constructor(
    private readonly address: string,
    private readonly place: Place,
    private readonly closedPorts: number[],
    private readonly lookup: LookupFunction,
    width: number,
    open: OpenView,
  ) {
    this.view = open(width, (type, ...values) => this.note(type, values));
  }

  close(): void {
    this.view.close();
  }

  /** Opens the page and waits until it is drawn. A page that never finishes loading is taken as it is. Returns whether it finished. */
  async load(): Promise<boolean> {
    const loading = this.view.navigate(this.address).then(
      () => void (this.loaded = true),
      (error: Error) => void (this.failure = error),
    );
    let seen: string | null = null;
    for (const end = Date.now() + LOAD_MS; !this.loaded && !this.failure && Date.now() < end; ) {
      await Promise.race([loading, Bun.sleep(LOOK_EVERY_MS)]);
      // Scripts that are busy while the page loads may still finish in time.
      seen = (await this.look().catch((error: Error) => (error.message === STUCK ? null : Promise.reject(error)))) ?? seen;
    }
    if (this.failure) throw new PageError("The page did not open.", false, (this.failure as Error).message);
    if (!this.loaded && (seen === null || seen.endsWith(" about:blank"))) throw new PageError(`The page did not open within ${LOAD_MS / 1000} seconds.`);
    await this.settle(this.loaded ? SETTLE_MS : STILL_MS);
    return this.loaded;
  }

  /**
   * Makes sure that the page is still one the reader may open, since a page can lead anywhere by itself. Both the browser
   * and the page say where it is, and a page can only lie about the second.
   */
  async check(): Promise<{ url: URL; place: Place }> {
    return this.checkFrom(String(await this.ask(HOW_FAR)));
  }

  /** `how` is what `HOW_FAR` answered. */
  private async checkFrom(how: string): Promise<{ url: URL; place: Place }> {
    const [, , kind, , ...address] = how.split(" ");
    const known = this.view.url && this.view.url !== "about:blank" ? await this.allow(this.view.url) : null;
    const now = await this.allow(address.join(" "));
    if (now.place === "local" && kind === "tabs") throw new PageError(DEBUGGED);
    return known?.place === "public" ? known : now;
  }

  /**
   * Refuses an address the page may not be at. For a public one its host's name is not enough, since that can lead to this
   * computer or the local network: it has to be https and to lead outside.
   */
  private async allow(address: string): Promise<{ url: URL; place: Place }> {
    const before = this.allowed.get(address);
    if (before) return before;
    const refuse = (why: string) => new PageError(`The page went on to another address. ${why}`, false, `Address: ${address}`);
    let now: { url: URL; place: Place };
    try {
      now = checkAddress(address, this.closedPorts);
    } catch (error) {
      throw refuse(wordsFor(error).problem);
    }
    if (now.place === "local" && this.place === "public") throw refuse("It is on this computer, and the reader does not follow a public page there.");
    if (now.place === "public") {
      if (now.url.protocol !== "https:") throw refuse(ONLY_HTTPS);
      const problem = isIP(now.url.hostname.replace(/^\[|\]$/g, "")) === 0 ? await this.lookUp(now.url.hostname) : null;
      if (problem) throw refuse(problem);
    }
    this.allowed.set(address, now);
    return now;
  }

  /** Why a public name may not be opened, or null when it leads to a public site. */
  private lookUp(host: string): Promise<string | null> {
    const looking = new Promise<string | null>((resolve) => {
      this.lookup(host, { all: true }, (error) => resolve(error ? (error instanceof PageError ? error.message : "KerfL could not find out where its name leads.") : null));
    });
    return within(looking, EVALUATE_MS, "Looking up the page's address took too long.");
  }

  /** How far the page is (see `HOW_FAR`), once it is sure that it may be where it is. Null while it changes over to another. */
  private async look(): Promise<string | null> {
    const now = (await this.ask(HOW_FAR).catch(this.unlessStuck)) as string | null;
    if (now === null) return null;
    if (!String(now).endsWith(" about:blank")) await this.checkFrom(String(now));
    return String(now);
  }

  /** What the page shows, and where it is. Both are asked at once, so that it cannot go elsewhere in between. */
  async read(): Promise<{ html: string; url: URL; place: Place }> {
    const [how, html] = (await this.ask(`[${HOW_FAR}, ${SHOWN_HTML}]`)) as [unknown, unknown];
    return { html: String(html).slice(0, MAX_PAGE_BYTES), ...(await this.checkFrom(String(how))) };
  }

  /** Waits until the page's text stays the same for a moment, or `limitMs` is over. */
  async settle(limitMs: number, stillMs = STILL_MS): Promise<void> {
    let last = "";
    let since = Date.now();
    for (const end = Date.now() + limitMs; Date.now() < end; await Bun.sleep(LOOK_EVERY_MS)) {
      const now = String(await this.look());
      if (now !== last) since = Date.now();
      last = now;
      if (now.startsWith("complete ") && Date.now() - since >= (now.startsWith("complete busy ") ? Math.max(stillMs, STILL_BUSY_MS) : stillMs)) return;
    }
  }

  async run(step: Step): Promise<string | null> {
    // Whatever the page led to since the last step, no step touches a page the reader may not act on.
    if ((await this.check()).place !== "local") throw new PageError("The page went on to a public site, where the reader does not click or type.", true);
    if (step.action === "screenshot") {
      const image = await within(this.view.screenshot({ format: "jpeg", quality: 75, encoding: "base64" }), EVALUATE_MS, "The screenshot took too long.");
      // It may show where the page went just before it was taken.
      await this.check();
      return image;
    }
    if (step.action === "wait") await this.wait(step);
    else {
      if (step.action === "press") {
        const { key, modifiers } = parseKey(step.key);
        if (!leaves(key, modifiers)) refuseAt(await this.ask(cursorAt(false)));
        await this.act(this.view.press(key, { modifiers }));
      } else if (step.action === "click") await this.click(step.target);
      else await this.type(step);
      await this.settle(SETTLE_MS, step.action === "type" ? STILL_TYPED_MS : STILL_MS);
    }
    return null;
  }

  private async wait({ text, ms }: { text: string | null; ms: number }): Promise<void> {
    if (text === null) return Bun.sleep(Math.min(ms, MAX_WAIT_MS));
    const limit = Math.min(ms || TARGET_MS, MAX_WAIT_MS);
    for (const end = Date.now() + limit; Date.now() < end; await Bun.sleep(LOOK_EVERY_MS)) {
      if (await this.ask(`(document.body ? document.body.innerText : "").toLowerCase().includes(${JSON.stringify(text.toLowerCase())})`).catch(this.unlessStuck)) return;
    }
    throw new PageError(`${JSON.stringify(text)} did not show within ${limit / 1000} seconds.`);
  }

  private async click(target: string): Promise<Target> {
    const found = await this.find(target);
    if (found.type === "file") throw new PageError(`${target} picks a file, and the page reader hands over no files.`);
    await this.act(this.view.click(found.x, found.y));
    return found;
  }

  private async type({ target, text }: { target: string | null; text: string }): Promise<void> {
    if (target !== null) {
      const found = await this.find(target);
      if (found.secret) throw new PageError(`${target} is for a password, a code or payment details, which the page reader does not type.`);
      if (found.kind === "select" || SET_NOT_TYPED.test(found.type)) {
        const wrong = (await this.ask(setField(found, text))) as { problem?: string; choices?: unknown } | null;
        if (!wrong) return;
        if (wrong.problem === "choice") throw new PageError(`${target} has no choice ${JSON.stringify(text)}.`, false, `Its choices: ${wrong.choices}`);
        throw new PageError(`${target} does not take ${JSON.stringify(text)}.`);
      }
      if (!found.editable || /^(checkbox|radio|file|submit|button|reset|image)$/.test(found.type)) throw new PageError(`${target} is not a field to type in.`);
      await this.act(this.view.click(found.x, found.y));
    }
    // Also after a click on the target, since the page may have put the cursor elsewhere.
    const cursor = await this.ask(cursorAt(true));
    refuseAt(cursor);
    if (cursor !== "field") throw new PageError("No field has the cursor. Give the field as target.");
    await this.act(text === "" ? this.view.press("Backspace") : this.view.type(text));
  }

  /** Waits for an element to be there, visible and free. */
  private async find(target: string): Promise<Target> {
    let problem = "is not on the page";
    let by = "";
    for (const end = Date.now() + TARGET_MS; Date.now() < end; await Bun.sleep(LOOK_EVERY_MS)) {
      const found = (await this.ask(findTarget(target)).catch(this.unlessStuck)) as Target | null;
      if (!found) continue;
      if ((await this.allow(String(found.at))).place !== "local") throw new PageError("The page went on to a public site, where the reader does not click or type.", true);
      if (!found.problem) return found;
      problem = TARGET_PROBLEMS.get(found.problem) ?? problem;
      by = found.by ? `Covering it: ${found.by}` : "";
    }
    throw new PageError(`${target} ${problem}.`, false, by);
  }

  private act(work: Promise<void>): Promise<void> {
    return within(work, EVALUATE_MS, STUCK);
  }

  private ask(script: string): Promise<unknown> {
    return within(this.view.evaluate(script), EVALUATE_MS, STUCK);
  }

  /** Lets a question fail because the page was just changing, but not because its scripts never let go. */
  private readonly unlessStuck = (error: Error): null => {
    if (error instanceof PageError) throw error;
    return null;
  };

  private note(type: string, values: unknown[]): void {
    if ((type !== "error" && type !== "warn") || this.console.length >= CONSOLE_LINES) return;
    this.console.push(`${type}: ${values.map((value) => (typeof value === "string" ? value : JSON.stringify(value))).join(" ")}`.slice(0, CONSOLE_CHARS));
  }
}

const STUCK = "The page's scripts keep it too busy to answer.";

/** Refuses to write or change anything where the cursor is, when that is no place for it. `cursor` is what `cursorAt` answered. */
function refuseAt(cursor: unknown): void {
  const only = "where the page reader types nothing and presses only Tab and Escape.";
  if (cursor === "secret") throw new PageError(`The cursor is in a field for a password, a code or payment details, ${only}`);
  if (cursor === "frame") throw new PageError(`The cursor is in another page inside this one, ${only}`);
  if (cursor === "closed") throw new PageError(`The cursor is in a part of the page that KerfL cannot look into, ${only}`);
}

/** Fails once the page that this process reads takes more memory than `limit`, and looks no more once it is `done`. */
async function tooMuchMemory(limit: number, done: AbortSignal): Promise<never> {
  while (!done.aborted) {
    await Bun.sleep(MEMORY_EVERY_MS);
    // Where macOS does not say, the time limit still holds.
    const taken = (await pageProcesses(process.pid).catch(() => [])).reduce((sum, { bytes }) => sum + bytes, 0);
    if (taken > limit) throw new PageError(`The page took more than ${Math.round(limit / 1024 / 1024)} MB of memory, so KerfL stopped it.`);
  }
  return new Promise(() => {});
}

/** Reads a page with its scripts run, after the request's steps. `address` is where its download ended. */
export async function readInView(address: string, status: number, request: PageRequest, ways: Ways): Promise<PageRead> {
  const { place } = checkAddress(address, request.closedPorts);
  let page: OpenPage;
  try {
    page = new OpenPage(address, place, request.closedPorts, ways.lookup ?? publicLookup, request.width, ways.openView ?? openWebKit);
  } catch (error) {
    throw new PageError(`KerfL's windowless browser did not start. ${error instanceof Error ? error.message : String(error)}`);
  }
  const done = new AbortController();
  try {
    const reading = readOpened(page, status, request);
    return await (ways.openView ? reading : Promise.race([reading, tooMuchMemory(request.limitBytes, done.signal)]));
  } finally {
    done.abort();
    page.close();
  }
}

async function readOpened(page: OpenPage, status: number, request: PageRequest): Promise<PageRead> {
  const notes: string[] = [];
  const details: string[] = [];
  const images: string[] = [];
  if (!(await page.load())) notes.push(`The page was still loading after ${LOAD_MS / 1000} seconds; this is what it showed.`);
  for (const [index, step] of request.steps.entries()) {
    try {
      const image = await page.run(step);
      if (image) images.push(image);
    } catch (error) {
      if (error instanceof PageError && error.needsChrome) throw error;
      // What the page shows now is the best help to see why the step failed.
      const { problem, said } = wordsFor(error);
      notes.push(`Step ${index + 1} (${step.action}) failed, and the steps after it were not done: ${problem}`);
      if (said) details.push(said);
      break;
    }
  }
  const { html, url, place: now } = await page.read();
  const parsed = pageText(html, url.href, { whole: request.whole, controls: now === "local" });
  if (now === "public") leaveToChrome(request.url, { url, status, challenged: false, html }, parsed);
  return { way: "view", url: url.href, title: parsed.title, text: parsed.text, leftOut: parsed.leftOut, notes, details, console: now === "local" ? page.console : [], images };
}

const LEFT_ALONE_MS = 1_000;

/** Has the engine's program read one page and exit, and start no engine. */
export const READ_FLAG = "--read-page";

/**
 * What the engine starts for each page: takes a request on stdin and answers on stdout. A page thus never runs in the
 * engine's own process, and whatever it holds on to goes with the process.
 */
export async function readOnePage(): Promise<never> {
  let answer: PageAnswer;
  try {
    const request = (await Bun.stdin.json()) as PageRequest;
    // The engine may be gone by then, and a page whose scripts never let go would run on without it.
    setTimeout(() => process.exit(1), request.limitMs + LEFT_ALONE_MS);
    answer = { page: await readPage(request) };
  } catch (error) {
    answer = wordsFor(error);
  }
  await Bun.write(Bun.stdout, JSON.stringify(answer));
  process.exit(0);
}
