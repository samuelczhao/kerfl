import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { checkAddress, localLookup, PageError, publicLookup, type Place } from "./page-address.ts";
import { pageText, type PageText } from "./page-text.ts";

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
  /** Errors and warnings a page of this computer wrote to its console. */
  console: string[];
  /** Screenshots, as JPEG in base64. */
  images: string[];
}
export type PageAnswer = { page: PageRead } | { problem: string; needsChrome: boolean };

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

const isReadable = (type: string) => type === "" || /^text\/|[/+](json|xml|javascript|yaml|x-yaml|toml|markdown)\b|^application\/(x-)?(sh|ndjson)/i.test(type);
const isHtml = ({ type, body }: Download) => /^(text\/html|application\/xhtml\+xml)/i.test(type) || (type === "" && /^\s*</.test(body));

/** Downloads a page, following redirects only to addresses the reader may open. A public site cannot lead to this computer. */
async function download(address: string, request: Pick<PageRequest, "closedPorts">, ways: Ways, accept = ACCEPT, limitMs = DOWNLOAD_MS): Promise<Download> {
  const signal = AbortSignal.timeout(limitMs);
  let { url, place } = checkAddress(address, request.closedPorts);
  for (let hops = 0; ; hops++) {
    try {
      const answer = await requestOnce(url, place, accept, ways, signal);
      const status = answer.statusCode ?? 0;
      const location = answer.headers.location;
      if (status >= 300 && status < 400 && location) {
        answer.destroy();
        if (hops >= MAX_REDIRECTS) throw new PageError(`${url.host} keeps sending the reader on to another address, as sites do that need a cookie.`, place === "public");
        const next = checkAddress(new URL(location, url), request.closedPorts);
        if (place === "public" && next.place === "local") throw new PageError(`${url.host} sends the reader on to an address on this computer, which it does not follow.`);
        ({ url, place } = next);
        continue;
      }
      const type = String(answer.headers["content-type"] ?? "").trim();
      if (!isReadable(type)) {
        answer.destroy();
        throw new PageError(`This is a file (${type.split(";")[0]}) and not a page. The page reader downloads no files; use your shell for that.`);
      }
      const { bytes, cut } = await bodyOf(answer);
      return { url, place, status, headers: answer.headers, type, body: decoded(bytes, type), cut };
    } catch (error) {
      if (error instanceof PageError) throw error;
      if (signal.aborted) throw new PageError(`${url.host} did not answer within ${limitMs / 1000} seconds.`);
      throw new PageError(`${url.host} could not be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Beyond this a page has something to say besides a refusal, a check or a sign-in form. */
const NOTICE_CHARS = 1500;
const REFUSALS = [401, 402, 403, 407, 429, 451];
const CHECK_TITLE = /^(just a moment|attention required|one moment|access denied|access to this page has been denied|verify(ing)? (you are|that you are|you're)|are you (a )?(robot|human)|pardon our interruption|security (check|verification)|human verification|bot verification|robot check|please wait)/i;
const CHECK_PARTS = /challenge-platform|cf-chl|cf-turnstile|captcha-delivery|px-captcha|g-recaptcha|h-captcha|awswaf|_Incapsula_Resource|geo\.captcha/i;
const CHECK_WORDS = /(verify|confirm|prove|checking)\b.{0,40}\b(human|robot|bot|browser)|unusual traffic|complete the captcha/i;
const SIGN_IN_ADDRESS = /(^|[./_-])(log-?in|sign-?in|sign_in|sso|oauth2?|authorize|auth|accounts?)([./_-]|$)/i;

/**
 * Why a public page is only for the user's own browser, or null when it can be read here. The reader does not try to get
 * past any of these.
 */
function whyChrome(asked: string, page: { url: URL; status: number; challenged: boolean; html: string }, { title, text, hasPasswordField }: PageText): string | null {
  const { host } = page.url;
  const short = text.length < NOTICE_CHARS;
  const hasCheck = CHECK_PARTS.test(page.html);
  const refused = page.status >= 400;
  if (page.challenged || (short && (CHECK_TITLE.test(title) || (hasCheck && refused) || (CHECK_WORDS.test(text) && (hasCheck || refused))))) return `${host} shows a check for robots`;
  if (page.status === 401) return `${host} asks for a sign-in`;
  if (REFUSALS.includes(page.status)) return `${host} refuses the page reader (it answered ${page.status})`;
  if (!short) return null;
  const sentOn = new URL(asked).pathname !== page.url.pathname || new URL(asked).host !== host;
  if (hasPasswordField || (sentOn && (SIGN_IN_ADDRESS.test(page.url.pathname) || SIGN_IN_ADDRESS.test(host)))) return `${host} shows a sign-in page`;
  return null;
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
  const notes: string[] = [];
  if (page.status >= 400) notes.push(`The site answered ${page.status}.`);
  if (page.cut) notes.push(`The page is longer than ${MAX_PAGE_BYTES / 1024 / 1024} MB; what comes after that was not read.`);
  const read = { url: page.url.href, notes, console: [], images: [] };
  if (!isHtml(page)) {
    if (page.place === "public" && REFUSALS.includes(page.status)) throw new PageError(`${page.url.host} refuses the page reader (it answered ${page.status}).`, true);
    refuseDebugger(page);
    return { ...read, way: "text", title: "", text: page.body, leftOut: 0 };
  }

  const parsed = pageText(page.body, page.url.href, { whole: request.whole, controls: page.place === "local" });
  const { title, leftOut } = parsed;
  if (page.place === "public") {
    const challenged = page.headers["cf-mitigated"] === "challenge" || page.headers["x-amzn-waf-action"] !== undefined;
    const why = whyChrome(request.url, { url: page.url, status: page.status, challenged, html: page.body }, parsed);
    if (why) throw new PageError(`${why}.`, true);
  }
  const markdownAt = page.status < 400 ? ownMarkdown(page, parsed) : null;
  if (markdownAt && !request.runScripts) {
    const own = await download(markdownAt, request, ways, ACCEPT, MARKDOWN_MS).catch(() => null);
    if (own && own.status === 200 && !isHtml(own) && own.body.trim()) return { ...read, way: "text", title, text: own.body, leftOut: 0 };
  }
  if (!request.runScripts && !parsed.needsScripts) return { ...read, way: "download", title, text: parsed.text, leftOut };

  try {
    // A name can lead a browser to this computer after it was checked, but no server here can prove to be the site over https.
    if (page.place === "public" && page.url.protocol !== "https:") throw new PageError("KerfL runs the scripts of a public page only over https.");
    const shown = await readInView(page.url.href, page.status, request, ways);
    return { ...shown, notes: [...notes, ...shown.notes] };
  } catch (error) {
    if (error instanceof PageError && error.needsChrome) throw error;
    const why = error instanceof Error ? error.message : String(error);
    notes.push(`The page seems to need its scripts, and KerfL could not run them: ${why} This is only what its HTML holds. If that is not enough, the page needs the user's Chrome.`);
    return { ...read, way: "download", title, text: parsed.text, leftOut };
  }
}

/** A browser that is being debugged lists its tabs as JSON, on whatever port it was given. */
function refuseDebugger({ place, body }: Download): void {
  if (place === "local" && body.includes('"webSocketDebuggerUrl"')) throw new PageError("A browser is debugged on this port. The page reader does not open it.");
}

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

/** How far the page is, as a line that changes when its text does. */
const HOW_FAR = `(() => {
  const text = document.body ? document.body.innerText.trim() : "";
  const busy = text.length < 40 || /^(loading|please wait)/i.test(text) || document.querySelector('[aria-busy="true"], [role="progressbar"]');
  return [document.readyState, busy ? "busy" : "still", location.href, text.length].join(" ");
})()`;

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
    try { found = [...document.querySelectorAll(target)]; } catch { return { at, problem: "is not a valid CSS selector" }; }
  } else {
    const said = (element) => [element.innerText, element.getAttribute("aria-label"), element.placeholder, /^(submit|button|reset)$/.test(element.type) ? element.value : ""].filter(Boolean).map((text) => String(text).replace(/\\s+/g, " ").trim().toLowerCase());
    const usable = [...document.querySelectorAll("a, button, input, select, textarea, label, summary, [role], [onclick], [tabindex]")];
    found = usable.filter((element) => said(element).includes(words));
    if (!found.some(shown)) found = usable.filter((element) => said(element).some((text) => text.includes(words)));
    if (!found.some(shown)) found = [...document.querySelectorAll("body *")].filter((element) => said(element)[0] === words).reverse();
  }
  const element = found.find(shown);
  if (!element) return { at, problem: found.length > 0 ? "is not visible" : "is not on the page" };
  const field = element.tagName === "LABEL" && element.control ? element.control : element;
  const kind = field.tagName.toLowerCase(), type = String(field.type || "").toLowerCase();
  if (kind === "iframe" || kind === "frame") return { at, problem: "is another page inside this one, which the reader does not reach into" };
  element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const box = element.getBoundingClientRect();
  const x = Math.min(Math.max(box.left + box.width / 2, 1), innerWidth - 1), y = Math.min(Math.max(box.top + box.height / 2, 1), innerHeight - 1);
  const top = document.elementFromPoint(x, y);
  if (!top || !(element.contains(top) || top.contains(element))) return { at, problem: "is covered by " + (top ? "<" + top.tagName.toLowerCase() + (top.id ? " id=" + top.id : "") + ">" : "nothing that can be clicked") };
  const secret = type === "password" || /one-time-code|cc-|password/i.test(field.autocomplete || "");
  return { at, x, y, kind, type, secret, editable: field.isContentEditable || kind === "textarea" || kind === "input" };
})(${JSON.stringify(target)})`;

interface Target {
  at: string;
  problem?: string;
  x: number;
  y: number;
  kind: string;
  type: string;
  secret: boolean;
  editable: boolean;
}

/** Selects what the focused field holds, so that typing replaces it. */
const SELECT_ALL = `(() => {
  const field = document.activeElement;
  if (!field || field === document.body) return false;
  if (typeof field.select === "function") field.select();
  else if (field.isContentEditable) getSelection().selectAllChildren(field);
  return true;
})()`;

/** Sets the list of choices or the date at a point, which cannot be typed into, and tells the page as a user's choice would. */
const setField = ({ x, y }: Target, value: string) => `((x, y, value) => {
  let field = document.elementFromPoint(x, y)?.closest("select, input, label");
  if (field && field.tagName === "LABEL") field = field.control;
  if (!field) return "is gone";
  if (field.tagName === "SELECT") {
    const wanted = value.trim().toLowerCase();
    const option = [...field.options].find((one) => one.text.trim().toLowerCase() === wanted || one.value.toLowerCase() === wanted);
    if (!option) return "has no choice " + JSON.stringify(value) + ". It has: " + [...field.options].slice(0, 20).map((one) => one.text.trim()).join(" / ") + ".";
    field.value = option.value;
  } else {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, value);
    if (field.value !== value) return "does not take " + JSON.stringify(value) + ".";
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
  return { key, modifiers: modifiers as string[] };
}

/** A page open in the windowless browser, for as long as one read takes. */
class OpenPage {
  readonly console: string[] = [];
  private readonly view: View;
  private failure: Error | null = null;
  private loaded = false;

  constructor(
    private readonly address: string,
    private readonly place: Place,
    private readonly closedPorts: number[],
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
    await Promise.race([loading, Bun.sleep(LOAD_MS)]);
    if (this.failure) throw new PageError(`The page did not open (${this.failure.message}).`);
    await this.settle(this.loaded ? SETTLE_MS : STILL_MS);
    return this.loaded;
  }

  /**
   * Makes sure that the page is still one the reader may open, since a page can lead anywhere by itself. Both the browser
   * and the page say where it is, and a page can only lie about the second.
   */
  async check(): Promise<{ url: URL; place: Place }> {
    const said = checkAddress(String(await this.ask("location.href")), this.closedPorts);
    const known = this.view.url && this.view.url !== "about:blank" ? checkAddress(this.view.url, this.closedPorts) : said;
    if (this.place === "public" && (said.place === "local" || known.place === "local")) throw new PageError("The page went on to an address on this computer, which the reader does not follow.");
    return known.place === "public" ? known : said;
  }

  async html(): Promise<string> {
    return String(await this.ask(SHOWN_HTML)).slice(0, MAX_PAGE_BYTES);
  }

  /** Waits until the page's text stays the same for a moment, or `limitMs` is over. */
  async settle(limitMs: number, stillMs = STILL_MS): Promise<void> {
    let last = "";
    let since = Date.now();
    for (const end = Date.now() + limitMs; Date.now() < end; await Bun.sleep(LOOK_EVERY_MS)) {
      // While the page changes over to another there is none to ask.
      const now = String(await this.ask(HOW_FAR).catch(this.unlessStuck));
      if (now !== last) since = Date.now();
      last = now;
      if (now.startsWith("complete ") && Date.now() - since >= (now.startsWith("complete busy ") ? Math.max(stillMs, STILL_BUSY_MS) : stillMs)) return;
    }
  }

  async run(step: Step): Promise<string | null> {
    // Whatever the page led to since the last step, no step touches a page the reader may not act on.
    if ((await this.check()).place !== "local") throw new PageError("The page went on to a public site, where the reader does not click or type.", true);
    if (step.action === "screenshot") return within(this.view.screenshot({ format: "jpeg", quality: 75, encoding: "base64" }), EVALUATE_MS, "The screenshot took too long.");
    if (step.action === "wait") await this.wait(step);
    else {
      if (step.action === "press") {
        const { key, modifiers } = parseKey(step.key);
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
        const problem = await this.ask(setField(found, text));
        if (problem) throw new PageError(`${target} ${String(problem).slice(0, 500)}`);
        return;
      }
      if (!found.editable || /^(checkbox|radio|file|submit|button|reset|image)$/.test(found.type)) throw new PageError(`${target} is not a field to type in.`);
      await this.act(this.view.click(found.x, found.y));
    } else if (await this.ask('/^password$/i.test((document.activeElement || {}).type || "")')) throw new PageError("The page reader does not type passwords.");
    if (!(await this.ask(SELECT_ALL))) throw new PageError("No field has the cursor. Give the field as target.");
    await this.act(text === "" ? this.view.press("Backspace") : this.view.type(text));
  }

  /** Waits for an element to be there, visible and free. */
  private async find(target: string): Promise<Target> {
    let problem = "is not on the page";
    for (const end = Date.now() + TARGET_MS; Date.now() < end; await Bun.sleep(LOOK_EVERY_MS)) {
      const found = (await this.ask(findTarget(target)).catch(this.unlessStuck)) as Target | null;
      if (!found) continue;
      if (checkAddress(found.at, this.closedPorts).place !== "local") throw new PageError("The page went on to a public site, where the reader does not click or type.", true);
      if (!found.problem) return found;
      problem = String(found.problem).slice(0, 200);
    }
    throw new PageError(`${target} ${problem}.`);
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

/** Reads a page with its scripts run, after the request's steps. `address` is where its download ended. */
export async function readInView(address: string, status: number, request: PageRequest, ways: Ways): Promise<PageRead> {
  const { place } = checkAddress(address, request.closedPorts);
  let page: OpenPage;
  try {
    page = new OpenPage(address, place, request.closedPorts, request.width, ways.openView ?? openWebKit);
  } catch (error) {
    throw new PageError(`KerfL's windowless browser did not start. ${error instanceof Error ? error.message : String(error)}`);
  }
  const notes: string[] = [];
  const images: string[] = [];
  try {
    if (!(await page.load())) notes.push(`The page was still loading after ${LOAD_MS / 1000} seconds; this is what it showed.`);
    for (const [index, step] of request.steps.entries()) {
      try {
        const image = await page.run(step);
        if (image) images.push(image);
      } catch (error) {
        if (error instanceof PageError && error.needsChrome) throw error;
        // What the page shows now is the best help to see why the step failed.
        notes.push(`Step ${index + 1} (${step.action}) failed, and the steps after it were not done: ${error instanceof Error ? error.message : String(error)}`);
        break;
      }
    }
    const { url, place: now } = await page.check();
    const html = await page.html();
    const parsed = pageText(html, url.href, { whole: request.whole, controls: now === "local" });
    if (now === "public") {
      const why = whyChrome(request.url, { url, status, challenged: false, html }, parsed);
      if (why) throw new PageError(`${why}.`, true);
    }
    return { way: "view", url: url.href, title: parsed.title, text: parsed.text, leftOut: parsed.leftOut, notes, console: now === "local" ? page.console : [], images };
  } finally {
    page.close();
  }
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
    const known = error instanceof PageError;
    answer = { problem: known ? error.message : `The page could not be read: ${error instanceof Error ? error.message : String(error)}`, needsChrome: known && error.needsChrome };
  }
  await Bun.write(Bun.stdout, JSON.stringify(answer));
  process.exit(0);
}
