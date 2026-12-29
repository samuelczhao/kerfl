/** An element of a parsed page. Text is kept as it stood, with its entities decoded. */
interface Node {
  tag: string;
  attributes: Record<string, string>;
  children: (Node | string)[];
  parent: Node | null;
  /** Whether a block, such as a paragraph or a list, is somewhere inside. */
  hasBlock: boolean;
}

/** What the reader takes from a page's HTML. */
export interface PageText {
  title: string;
  /** The page as Markdown: its main content, or all of it when that was asked for. */
  text: string;
  /** How many characters outside the main content were left out, such as menus and footers. */
  leftOut: number;
  /** Where the page says its own Markdown version is. */
  markdownAt: string | null;
  /** Whether it has a password field, or a form that takes a user's name or email to sign in with. */
  asksForSignIn: boolean;
  /** Whether it has a button such as "Continue with Google". */
  offersSignIn: boolean;
  /** Whether the page has little to say until its scripts run. */
  needsScripts: boolean;
}

const words = (list: string) => new Set(list.split(" "));

const VOID = words("area base br col embed hr img input link meta param source track wbr");
/** Their content is text up to the end tag, whatever it looks like. */
const RAW = words("script style textarea title iframe noembed noframes xmp");
const BLOCK = words(
  "address article aside blockquote body center dd details dialog dir div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr html legend li main menu nav ol p pre search section summary table tbody td tfoot th thead tr ul",
);
/** Which open elements a start tag ends, because their own end tags may be left out. */
const ENDS: Record<string, Set<string>> = {
  li: words("li"),
  dt: words("dt dd"),
  dd: words("dt dd"),
  tr: words("tr td th"),
  td: words("td th"),
  th: words("td th"),
  tbody: words("thead tbody tfoot tr td th"),
  tfoot: words("thead tbody tfoot tr td th"),
  thead: words("thead tbody tfoot tr td th"),
  option: words("option"),
  optgroup: words("option optgroup"),
};
/** Looking for elements to end stops at these. */
const HOLDS = words("ul ol menu dl table select body html main article section");
/** Browsers stop nesting at about this depth too. */
const MAX_DEPTH = 400;

/** Never part of what a page says. */
const SILENT = words("script style noscript template svg canvas iframe object embed video audio map head link meta base noembed noframes datalist title");
/** What a page's head holds. Anything else begins the body, since the tags of both may be left out. */
const IN_HEAD = words("title meta link script style base noscript template");
const CONTROLS = words("button input select textarea");
/** Around the main content rather than in it. */
const AROUND = words("nav footer aside search dialog menu");
const AROUND_ROLES = words("navigation banner contentinfo complementary search dialog alertdialog menu menubar");
/** Links that serve the page itself and say nothing. */
const CHORE_LINK = /^(#|¶|§|🔗|edit|edit source|copy|copy link|permalink|link to this (heading|section)|skip to (the )?(main )?content)$/i;

const LATIN =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
const ENTITIES = new Map<string, string>([
  ...LATIN.split(" ").map((name, index) => [name, String.fromCharCode(160 + index)] as const),
  ...Object.entries({
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“", rdquo: "”", bdquo: "„",
    hellip: "…", bull: "•", prime: "′", Prime: "″", lsaquo: "‹", rsaquo: "›", euro: "€", trade: "™", larr: "←", uarr: "↑", rarr: "→", darr: "↓", harr: "↔",
    rArr: "⇒", lArr: "⇐", ensp: " ", emsp: " ", thinsp: " ", zwnj: "\u200c", zwj: "\u200d", minus: "−", le: "≤", ge: "≥", ne: "≠", asymp: "≈", infin: "∞",
    dagger: "†", Dagger: "‡", permil: "‰", OElig: "Œ", oelig: "œ", Scaron: "Š", scaron: "š", check: "✓", star: "☆", starf: "★", lbrace: "{", rbrace: "}",
    lbrack: "[", rbrack: "]", lpar: "(", rpar: ")", num: "#", colon: ":", comma: ",", period: ".", sol: "/", bsol: "\\", grave: "`", lowbar: "_", ast: "*",
    vert: "|", equals: "=", plus: "+", excl: "!", quest: "?", commat: "@", percnt: "%", dollar: "$", NewLine: "\n", Tab: "\t",
    alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", theta: "θ", lambda: "λ", mu: "μ", pi: "π", sigma: "σ", phi: "φ", omega: "ω", Delta: "Δ", Sigma: "Σ", Omega: "Ω",
  }),
]);

/** Turns `&amp;`, `&#39;` and the like into the characters they stand for. */
export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([a-zA-Z][a-zA-Z\d]{1,30}));?/g, (whole, decimal, hex, name) => {
    if (name) return ENTITIES.get(name) ?? whole;
    const code = decimal ? Number(decimal) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
  });
}

const ATTRIBUTE = /[\s/]*([^\s=>/][^\s=>/]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/y;

/** Reads a start tag's attributes from `at` on. Returns them and where the tag ends. */
function attributesFrom(html: string, at: number): { attributes: Record<string, string>; end: number } {
  const attributes: Record<string, string> = Object.create(null);
  for (;;) {
    ATTRIBUTE.lastIndex = at;
    const match = ATTRIBUTE.exec(html);
    if (!match) break;
    const name = match[1]!.toLowerCase();
    if (!(name in attributes)) attributes[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
    at = ATTRIBUTE.lastIndex;
  }
  const close = html.indexOf(">", at);
  return { attributes, end: close === -1 ? html.length : close + 1 };
}

const newNode = (tag: string, attributes: Record<string, string>, parent: Node | null): Node => ({ tag, attributes, children: [], parent, hasBlock: false });

/** The element that `tag` goes into when it is opened inside `open`, after ending those it ends. */
function placeFor(tag: string, open: Node): Node {
  let place = open;
  const ends = ENDS[tag];
  if (ends) {
    for (let at: Node | null = open; at && !HOLDS.has(at.tag); at = at.parent) if (ends.has(at.tag)) place = at.parent!;
  }
  if (BLOCK.has(tag)) {
    for (let at: Node | null = place; at; at = at.parent) {
      if (at.tag === "p") return at.parent!;
      if (BLOCK.has(at.tag)) break;
    }
  }
  return place;
}

/** The element that is open after an end tag. A stray one, or an inline one that would end a block, changes nothing. */
function afterEnd(tag: string, open: Node): Node {
  for (let at: Node | null = open; at?.parent; at = at.parent) {
    if (at.tag === tag) return at.parent;
    if (BLOCK.has(at.tag) && !BLOCK.has(tag)) return open;
  }
  return open;
}

/** Parses HTML as leniently as a browser would for the purpose of reading it. */
function parse(html: string): Node {
  const root = newNode("html", {}, null);
  let open = root;
  let depth = 0;
  let at = 0;
  const leaveHead = () => {
    if (open.tag !== "head") return;
    open = root;
    depth = 0;
  };
  const addText = (text: string) => {
    if (text.trim()) leaveHead();
    open.children.push(text);
  };
  while (at < html.length) {
    const next = html.indexOf("<", at);
    if (next === -1) {
      addText(decodeEntities(html.slice(at)));
      break;
    }
    if (next > at) addText(decodeEntities(html.slice(at, next)));
    const after = html[next + 1] ?? "";
    if (html.startsWith("<!--", next)) {
      const end = html.indexOf("-->", next + 4);
      at = end === -1 ? html.length : end + 3;
      continue;
    }
    if (after === "!" || after === "?" || after === "/") {
      const end = html.indexOf(">", next);
      const name = after === "/" ? html.slice(next + 2, next + 40).match(/^[a-zA-Z][^\s/>]*/)?.[0].toLowerCase() : undefined;
      if (name) {
        const now = afterEnd(name, open);
        for (let up: Node | null = open; up && up !== now; up = up.parent) depth--;
        open = now;
      }
      at = end === -1 ? html.length : end + 1;
      continue;
    }
    if (!/[a-zA-Z]/.test(after)) {
      addText("<");
      at = next + 1;
      continue;
    }
    const tag = html.slice(next + 1, next + 80).match(/^[^\s/>]+/)![0].toLowerCase();
    const { attributes, end } = attributesFrom(html, next + 1 + tag.length);
    at = end;
    if (tag === "html" || tag === "body") {
      Object.assign(root.attributes, attributes);
      if (tag === "body") leaveHead();
      continue;
    }
    if (!IN_HEAD.has(tag)) leaveHead();
    const place = placeFor(tag, open);
    for (let up: Node | null = open; up && up !== place; up = up.parent) depth--;
    open = place;
    const node = newNode(tag, attributes, open);
    open.children.push(node);
    if (BLOCK.has(tag)) for (let up: Node | null = open; up && !up.hasBlock; up = up.parent) up.hasBlock = true;
    if (VOID.has(tag)) continue;
    if (RAW.has(tag)) {
      const closing = new RegExp(`</${tag}[\\s/>]`, "gi");
      closing.lastIndex = at;
      const close = closing.exec(html);
      const inner = html.slice(at, close ? close.index : html.length);
      node.children.push(tag === "title" || tag === "textarea" ? decodeEntities(inner) : inner);
      const closed = close ? html.indexOf(">", close.index) : -1;
      at = closed === -1 ? html.length : closed + 1;
      continue;
    }
    if (depth < MAX_DEPTH) {
      open = node;
      depth++;
    }
  }
  return root;
}

/** Every element inside `node`, in the order of the page. */
function elements(node: Node, found: Node[] = []): Node[] {
  for (const child of node.children) {
    if (typeof child === "string") continue;
    found.push(child);
    elements(child, found);
  }
  return found;
}

const rawText = (node: Node): string => node.children.map((child) => (typeof child === "string" ? child : child.tag === "br" ? "\n" : rawText(child))).join("");
const roleOf = (node: Node) => (node.attributes.role ?? "").trim().toLowerCase();
const isAround = (node: Node) => AROUND.has(node.tag) || AROUND_ROLES.has(roleOf(node));

/**
 * What a visitor does not see. Hidden words are also where a page would put some that are meant only for an agent. Text that
 * is only transparent counts as shown, since many pages fade theirs in.
 */
function isHidden(node: Node): boolean {
  const { hidden, style, type } = node.attributes;
  if (hidden !== undefined || node.attributes["aria-hidden"] === "true") return true;
  if (node.tag === "input" && type?.toLowerCase() === "hidden") return true;
  return style !== undefined && /(display\s*:\s*none|visibility\s*:\s*hidden)/i.test(style);
}

/** Stands for a line break until white space has been folded. */
const BREAK = "\u0001";

/** Folds white space as a browser does, and keeps the line breaks that were meant. */
function fold(text: string): string {
  return text
    .replace(/[ \t\r\n\f\u00a0]+/g, " ")
    .replace(new RegExp(` ?${BREAK} ?`, "g"), "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const indent = (text: string, by: string) => text.replace(/\n(?!\n|$)/g, `\n${by}`);

/** Adds an inline element to the text before it. Links that only their style keeps apart get a space between them. */
const joined = (run: string, next: string) => (run.endsWith(")") && next.startsWith("[") ? `${run} ${next}` : run + next);

/** Whether a list only offers the page in other languages. */
function isLanguageMenu(list: Node): boolean {
  const items = list.children.filter((child): child is Node => typeof child !== "string" && child.tag === "li");
  return items.length > 2 && items.every((item) => elements(item).some(({ tag, attributes }) => tag === "a" && attributes.hreflang !== undefined));
}

/** Writes a parsed page as Markdown. */
class Writer {
  constructor(
    private readonly base: URL,
    /** Whether to show buttons and fields, for a page that the agent acts on. */
    private readonly controls: boolean,
    private readonly skips: (node: Node) => boolean,
  ) {}

  /** The blocks inside `node`. Text and inline elements between two blocks make a paragraph. */
  blocks(node: Node): string[] {
    const blocks: string[] = [];
    let run = "";
    const flush = () => {
      const paragraph = fold(run);
      if (paragraph) blocks.push(paragraph);
      run = "";
    };
    for (const child of node.children) {
      if (typeof child === "string") run += child;
      else if (this.leaves(child)) continue;
      else if ((BLOCK.has(child.tag) || child.hasBlock) && child.tag !== "a" && !CONTROLS.has(child.tag)) {
        flush();
        blocks.push(...this.block(child));
      } else run = joined(run, this.inline(child));
    }
    flush();
    return blocks;
  }

  private leaves(node: Node): boolean {
    if (SILENT.has(node.tag) || isHidden(node) || this.skips(node)) return true;
    // Questions in a list of answers are often buttons, and so are headings that fold.
    return node.tag === "button" && !this.controls && !/^(h[1-6]|dt|summary|legend)$/.test(node.parent?.tag ?? "");
  }

  private block(node: Node): string[] {
    const { tag } = node;
    const heading = tag.match(/^h([1-6])$/);
    if (heading) {
      const title = fold(this.within(node)).replaceAll("\n", " ");
      return title ? [`${"#".repeat(Number(heading[1]))} ${title}`] : [];
    }
    if (tag === "pre") return this.code(node);
    if (tag === "hr") return ["---"];
    if (tag === "ul" || tag === "ol" || tag === "menu") return this.list(node);
    if (tag === "table") return this.table(node);
    if (tag === "blockquote") {
      const quoted = this.blocks(node).join("\n\n");
      return quoted ? [quoted.replace(/^/gm, "> ").replace(/^> $/gm, ">")] : [];
    }
    if (tag === "dt") {
      const term = fold(this.within(node));
      return term ? [`**${term}**`] : [];
    }
    return this.blocks(node);
  }

  private code(node: Node): string[] {
    const code = rawText(node).replace(/^\n/, "").trimEnd();
    if (!code) return [];
    const named = elements(node, [node]).map(({ attributes }) => (attributes.class ?? "").match(/\b(?:language|lang|highlight-source)-([\w+#-]+)/)?.[1]).find(Boolean);
    const fence = code.includes("```") ? "````" : "```";
    return [`${fence}${named ?? ""}\n${code}\n${fence}`];
  }

  private list(node: Node): string[] {
    if (isLanguageMenu(node)) return [];
    let number = Number(node.attributes.start) || 1;
    const items: string[] = [];
    let loose = false;
    for (const child of node.children) {
      if (typeof child === "string" || this.leaves(child)) continue;
      const blocks = child.tag === "li" ? this.blocks(child) : this.block(child);
      if (blocks.length === 0) continue;
      const mark = node.tag === "ol" ? `${number++}. ` : "- ";
      // A nested list follows its item directly; other blocks need a line between them.
      const text = blocks.reduce((all, block) => `${all}${/^(- |\d+\. )/.test(block) ? "\n" : "\n\n"}${block}`);
      loose ||= text.includes("\n\n");
      items.push(mark + indent(text, " ".repeat(mark.length)));
    }
    return items.length > 0 ? [items.join(loose ? "\n\n" : "\n")] : [];
  }

  /** A table of data stays one. A table that only arranges the page is written as what is in it. */
  private table(node: Node): string[] {
    const rows: Node[] = [];
    const collect = (parent: Node) => {
      for (const child of parent.children) {
        if (typeof child === "string" || this.leaves(child)) continue;
        if (child.tag === "tr") rows.push(child);
        else if (child.tag !== "caption") collect(child);
      }
    };
    collect(node);
    const cells = rows
      .map((row) => row.children.filter((cell): cell is Node => typeof cell !== "string" && (cell.tag === "td" || cell.tag === "th") && !this.leaves(cell)))
      .filter((row) => row.some((cell) => fold(rawText(cell)) || cell.hasBlock || cell.children.some((child) => typeof child !== "string")));
    const width = Math.max(0, ...cells.map((row) => row.length));
    const inside = elements(node);
    const isData = inside.some(({ tag }) => tag === "th") || cells.every((row) => row.length === width);
    if (!isData || width < 2 || cells.length < 2 || inside.some(({ tag }) => tag === "table")) {
      return cells.flatMap((row) => {
        const written = row.map((cell) => this.blocks(cell)).filter((blocks) => blocks.length > 0);
        return written.every((blocks) => blocks.length === 1 && !blocks[0]!.includes("\n")) ? (written.length > 0 ? [written.map(([text]) => text).join(" ")] : []) : written.flat();
      });
    }
    const line = (row: Node[]) => `| ${Array.from({ length: width }, (_, index) => (row[index] ? this.cell(row[index]) : "")).join(" | ")} |`;
    const caption = node.children.find((child): child is Node => typeof child !== "string" && child.tag === "caption");
    const [head, ...body] = cells;
    const table = [line(head!), `|${" --- |".repeat(width)}`, ...body.map(line)].join("\n");
    return caption ? [fold(this.within(caption)), table].filter(Boolean) : [table];
  }

  private cell(node: Node): string {
    return this.blocks(node).join(" ").replace(/\s*\n\s*/g, " ").replaceAll("|", "\\|");
  }

  private within(node: Node): string {
    let run = "";
    for (const child of node.children) {
      if (typeof child === "string") run += child;
      else if (!this.leaves(child)) run = joined(run, BLOCK.has(child.tag) ? ` ${this.within(child)} ` : this.inline(child));
    }
    return run;
  }

  private inline(node: Node): string {
    const { tag, attributes } = node;
    if (tag === "br") return BREAK;
    if (tag === "img") {
      const alt = fold(attributes.alt ?? "");
      return alt.length > 2 ? ` [image: ${alt.slice(0, 200)}] ` : "";
    }
    if (CONTROLS.has(tag)) return this.control(node);
    if (tag === "code" || tag === "kbd" || tag === "samp") {
      const code = fold(rawText(node));
      return code ? `\`${code}\`` : "";
    }
    const inner = this.within(node);
    if (tag === "a") return this.link(node, inner);
    const mark = tag === "strong" || tag === "b" ? "**" : tag === "em" || tag === "i" ? "*" : tag === "del" || tag === "s" ? "~~" : "";
    const text = mark && fold(inner);
    // The mark has to touch the words, so the spaces around them go outside it.
    return text && !text.includes("\n") ? `${/^\s/.test(inner) ? " " : ""}${mark}${text}${mark}${/\s$/.test(inner) ? " " : ""}` : inner;
  }

  private link(node: Node, inner: string): string {
    const label = fold(inner).replaceAll("\n", " ") || fold(node.attributes["aria-label"] ?? node.attributes.title ?? "");
    if (!label || CHORE_LINK.test(label)) return "";
    const address = this.address(node.attributes.href);
    const link = address ? `[${label}](${address})` : label;
    return `${node.hasBlock || /^\s/.test(inner) ? " " : ""}${link}${node.hasBlock || /\s$/.test(inner) ? " " : ""}`;
  }

  /** A link's address, without the site's own name when it stays on the site, since those take up much of a page's length. */
  private address(href: string | undefined): string | null {
    if (!href || href.trim().startsWith("#")) return null;
    try {
      const url = new URL(href.trim(), this.base);
      if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "mailto:") return null;
      if (url.origin !== this.base.origin) return url.href;
      if (url.pathname === this.base.pathname && url.search === this.base.search) return null;
      return url.pathname + url.search + url.hash;
    } catch {
      return null;
    }
  }

  private control(node: Node): string {
    const { attributes, tag } = node;
    if (tag === "button" && !this.controls) return this.within(node);
    if (!this.controls) return "";
    const type = tag === "input" ? (attributes.type ?? "text").toLowerCase() : tag;
    const name = fold(attributes["aria-label"] ?? attributes.placeholder ?? attributes.name ?? attributes.id ?? "");
    const off = attributes.disabled === undefined ? "" : ", disabled";
    if (tag === "button" || type === "submit" || type === "button" || type === "reset") {
      return ` [button: ${fold(this.within(node)) || fold(attributes.value ?? "") || name || type}${off}] `;
    }
    if (type === "checkbox" || type === "radio") return ` [${type}${name ? ` ${name}` : ""}: ${attributes.checked === undefined ? "off" : "on"}${off}] `;
    if (tag === "select") {
      const options = elements(node).filter((option) => option.tag === "option");
      const chosen = options.find((option) => option.attributes.selected !== undefined) ?? options[0];
      return ` [choice ${name}: ${chosen ? fold(rawText(chosen)) : "none"}, one of ${options.slice(0, 20).map((option) => fold(rawText(option))).join(" / ")}${off}] `;
    }
    const value = type === "password" ? (attributes.value ? "(hidden)" : "") : tag === "textarea" ? rawText(node) : (attributes.value ?? "");
    return ` [field ${name}: ${fold(value) || "empty"}${off}] `;
  }
}

/** Below this many characters a page with scripts probably shows more once they have run. */
const THIN_CHARS = 250;
/** A main part this short is still empty. */
const EMPTY_CHARS = 40;
/** React sends slow parts of a page last, hidden, and a script then moves them into place. */
const MOVED_LATER = /^S:[\da-f]+$/;
/** Where a page's scripts put everything they draw, by the names the common frameworks use. */
const MOUNTS = words("root app __next __nuxt ___gatsby svelte q-app main-app");
const ASKS_FOR_SCRIPTS = /(enable|requires?|needs?|turn on|without)\b.{0,40}\b(javascript|js)\b|javascript.{0,40}\b(disabled|required|is off|enabled)/i;
const ASKS_FOR_SCRIPTS_CHARS = 1500;
/** A main part with less than this share of the page's text is not where the content is. */
const MAIN_SHARE = 0.1;

/** The part of an address that is named after signing in. Guides on that subject have such addresses too. */
export const SIGN_IN_PATH = /(^|\/)(wp-)?(log[-_]?(in|on)|sign[-_]?(in|on)|sso|authorize)(\.\w+)?(\/|$)/i;
const SIGN_IN_BUTTON = /^(log|sign)[ -]?(in|on)\b/i;
const SIGN_IN_WITH = /^((log|sign)[ -]?(in|on)|continue) with (an? |your )?(google|apple|microsoft|github|gitlab|bitbucket|facebook|slack|linkedin|okta|sso|saml|single sign|passkey|e-?mail)\b/i;
const NAMES_USER = /user|log-?in|e-?mail|identifier/i;

const isButton = ({ tag, attributes }: Node) => tag === "button" || attributes.role === "button" || (tag === "input" && /^(submit|button)$/i.test(attributes.type ?? ""));
const buttonWords = (node: Node) => fold(rawText(node)) || fold(node.attributes.value ?? node.attributes["aria-label"] ?? "");

/** Tells a form to sign in with from one that takes an email for something else, such as a newsletter, by what it is sent with. */
function isSignInForm(form: Node, base: URL): boolean {
  const parts = elements(form);
  const namesUser = parts.some(({ tag, attributes }) => tag === "input" && !/^(hidden|submit|button|checkbox|radio)$/i.test(attributes.type ?? "") && NAMES_USER.test([attributes.type, attributes.name, attributes.id, attributes.autocomplete].join(" ")));
  const { action } = form.attributes;
  const goesToSignIn = action !== undefined && SIGN_IN_PATH.test(URL.parse(action, base)?.pathname ?? "");
  return namesUser && (goesToSignIn || parts.some((part) => isButton(part) && SIGN_IN_BUTTON.test(buttonWords(part))));
}

const visible = (node: Node, skips: (node: Node) => boolean): number =>
  node.children.reduce((sum, child) => sum + (typeof child === "string" ? child.replace(/\s+/g, " ").trim().length : SILENT.has(child.tag) || isHidden(child) || skips(child) ? 0 : visible(child, skips)), 0);

/** The element with a page's main content, if the page marks one. */
function mainPart(root: Node, all: Node[]): Node | null {
  const largest = (nodes: Node[]) => nodes.map((node) => ({ node, chars: visible(node, isAround) })).sort((a, b) => b.chars - a.chars)[0];
  const marked = largest(all.filter((node) => node.tag === "main" || roleOf(node) === "main"));
  if (marked) return marked.node;
  const articles = all.filter((node) => node.tag === "article");
  // Several articles are a list of them, and then the page as a whole is the content.
  return articles.length === 1 && visible(articles[0]!, isAround) > visible(root, isAround) / 2 ? articles[0]! : null;
}

/** Turns a page's HTML into short Markdown, main content first. `whole` keeps menus, sidebars and footers too. */
export function pageText(html: string, address: string, options: { whole?: boolean; controls?: boolean } = {}): PageText {
  const root = parse(html);
  const all = elements(root);
  const first = (tag: string) => all.find((node) => node.tag === tag);
  let base = new URL(address);
  try {
    base = new URL(first("base")?.attributes.href ?? "", base);
  } catch {}

  const nothing = () => false;
  const main = mainPart(root, all);
  const mainChars = main ? visible(main, isAround) : 0;
  const aroundChars = visible(root, isAround);
  const wholeChars = visible(root, nothing);
  const usesMain = main !== null && mainChars > EMPTY_CHARS && mainChars >= aroundChars * MAIN_SHARE;
  const part = options.whole || !usesMain ? root : main;
  // Notes and warnings beside the text are often an aside, so one inside the main part stays.
  const skips = options.whole ? nothing : usesMain ? (node: Node) => isAround(node) && node.tag !== "aside" : isAround;
  const blocks = new Writer(base, options.controls === true, skips).blocks(part);

  const alternate = all.find(({ tag, attributes }) => tag === "link" && /\balternate\b/i.test(attributes.rel ?? "") && /^text\/(x-)?markdown\b/i.test(attributes.type ?? "") && attributes.href);
  const hasScripts = all.some(({ tag, attributes }) => tag === "script" && !/json|template/i.test(attributes.type ?? ""));
  const asksForScripts = all.some((node) => node.tag === "noscript" && ASKS_FOR_SCRIPTS.test(rawText(node)));
  const emptyMount = all.some((node) => MOUNTS.has(node.attributes.id ?? "") && visible(node, nothing) < EMPTY_CHARS);
  const movedLater = all.some((node) => node.attributes.hidden !== undefined && MOVED_LATER.test(node.attributes.id ?? "") && visible(node, nothing) > EMPTY_CHARS);
  return {
    title: fold(rawText(first("title") ?? newNode("title", {}, null))).slice(0, 300),
    text: blocks.join("\n\n"),
    leftOut: options.whole ? 0 : Math.max(0, wholeChars - (usesMain ? mainChars : aroundChars)),
    markdownAt: alternate ? resolve(alternate.attributes.href!, base) : null,
    asksForSignIn: all.some((node) => (node.tag === "input" && node.attributes.type?.toLowerCase() === "password") || (node.tag === "form" && isSignInForm(node, base))),
    offersSignIn: all.some((node) => (node.tag === "a" || isButton(node)) && SIGN_IN_WITH.test(buttonWords(node))),
    needsScripts:
      hasScripts && (wholeChars < THIN_CHARS || emptyMount || movedLater || (main !== null && mainChars < EMPTY_CHARS) || (asksForScripts && wholeChars < ASKS_FOR_SCRIPTS_CHARS)),
  };
}

function resolve(href: string, base: URL): string | null {
  try {
    return new URL(href, base).href;
  } catch {
    return null;
  }
}
