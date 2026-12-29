import { expect, test } from "bun:test";
import { decodeEntities, pageText } from "../src/server/page-text.ts";

const AT = "https://docs.example.com/guide/start?v=2";
const written = (html: string, options = {}) => pageText(html, AT, options).text;

test("writes headings, paragraphs, marks and links as Markdown", () => {
  expect(written(`<h1>Start <small>here</small></h1><p>Read   the\n<a href="/api">API</a>, <a href="https://other.example/x">another site</a> and <a href="next#part">the next page</a>.</p>
    <p>It is <strong>fast</strong>, <em>small</em> &amp; <code>npm&nbsp;free</code>.<br>Second line.</p><hr><blockquote><p>Said once.</p></blockquote>`)).toBe(
    "# Start here\n\nRead the [API](/api), [another site](https://other.example/x) and [the next page](/guide/next#part).\n\n" +
      "It is **fast**, *small* & `npm free`.\nSecond line.\n\n---\n\n> Said once.",
  );
});

test("keeps code as it is, with its language", () => {
  expect(written(`<pre><code class="language-ts">const a = 1;\n\n  if (a &lt; 2) <span>run</span>();\n</code></pre>`)).toBe("```ts\nconst a = 1;\n\n  if (a < 2) run();\n```");
});

test("writes nested and numbered lists", () => {
  expect(written("<ul><li>Tea<ul><li>Green<li>Black</ul><li>Coffee</ul><ol start=3><li>Third</li><li>Fourth</li></ol>")).toBe("- Tea\n  - Green\n  - Black\n- Coffee\n\n3. Third\n4. Fourth");
});

test("writes a table of data as a table, and one that arranges the page as what is in it", () => {
  expect(written("<table><tr><th>Name<th>Size<tr><td>a|b<td>2</table>")).toBe("| Name | Size |\n| --- | --- |\n| a\\|b | 2 |");
  expect(written("<table><tr><td>1.<td><a href=/x>First</a><td></td></tr><tr><td colspan=3>3 points</tr></table>")).toBe("1. [First](/x)\n\n3 points");
});

test("returns the main content, and says how much it left out", () => {
  const html = `<title>Guide &ndash; Docs</title><header><nav><a href=/a>Menu one</a></nav></header><aside>Other pages</aside>
    <main><nav>On this page</nav><h1>Guide</h1><p>${"All that matters. ".repeat(10)}</p><aside>Note: mind the step.</aside></main><footer>Imprint</footer>`;
  const page = pageText(html, AT);
  expect(page.title).toBe("Guide – Docs");
  expect(page.text).toStartWith("# Guide\n\nAll that matters.");
  expect(page.text).toContain("Note: mind the step.");
  for (const word of ["Menu one", "Other pages", "On this page", "Imprint"]) expect(page.text).not.toContain(word);
  expect(page.leftOut).toBeGreaterThan(20);
  const whole = pageText(html, AT, { whole: true });
  for (const word of ["Menu one", "Other pages", "On this page", "Imprint"]) expect(whole.text).toContain(word);
  expect(whole.leftOut).toBe(0);
});

test("a main part with next to nothing in it does not hide the content beside it", () => {
  expect(written(`<main>Loading</main><div><p>${"The article itself. ".repeat(20)}</p></div>`)).toContain("The article itself.");
});

test("leaves out what a visitor does not see", () => {
  const html = `<p>Seen.</p><!-- comment --><script>var secret</script><style>p{}</style><template>later</template><p hidden>one</p><p style="color:red; display: none">two</p>
    <p aria-hidden="true">three</p><noscript>four</noscript><svg><text>five</text></svg><input type=hidden value=six><p style="opacity:0">fades in</p>`;
  expect(written(html, { controls: true })).toBe("Seen.\n\nfades in");
});

test("shows buttons and fields only for a page the agent acts on, and never a password", () => {
  const html = `<form><label>Name <input name=name value=Ada></label><input type=password name=pw value=hunter2><input type=checkbox name=ok checked><select name=size><option>Small<option selected>Large</select><textarea name=note>Hi</textarea><button disabled>Save</button></form>`;
  expect(written(html)).toBe("Name");
  const shown = written(html, { controls: true });
  expect(shown).toBe("Name [field name: Ada] [field pw: (hidden)] [checkbox ok: on] [choice size: Large, one of Small / Large] [field note: Hi] [button: Save, disabled]");
  expect(written("<h3><button>Is it free?</button></h3><p>Yes.</p>")).toBe("### Is it free?\n\nYes.");
});

test("drops links that only serve the page, and lists of other languages", () => {
  expect(written(`<h2>Setup <a href="#setup">#</a></h2><p>Go.</p><ul><li><a hreflang=de href=/de>Deutsch</a><li><a hreflang=fr href=/fr>Français</a><li><a hreflang=it href=/it>Italiano</a></ul>`)).toBe("## Setup\n\nGo.");
  expect(written(`<p><a href="javascript:run()">Run</a> <a href="data:text/html,x">Data</a></p>`)).toBe("Run Data");
});

test("reads careless HTML as a browser would", () => {
  expect(written("<p>One<p>Two <b>bold<div>Three</b> four</div>5 < 6 & 7 > 2</section><p title='a>b'>Six")).toBe("One\n\nTwo **bold**\n\nThree four\n\n5 < 6 & 7 > 2\n\nSix");
  expect(written("<div>never closed <span")).toContain("never closed");
  expect(written("<script>never closed <p>x</p>")).toBe("");
});

test("a page may leave out the tags of its head and body", () => {
  for (const html of ["<title>T</title><p>Body", "<html><head><title>T</title><body><p>Body", "<head><title>T</title><meta name=a><p>Body", "<head><title>T</title></head>Body"]) {
    expect(pageText(html, AT)).toMatchObject({ title: "T", text: "Body" });
  }
});

test("nesting without end neither fails nor takes long", () => {
  const started = performance.now();
  expect(written(`${"<div>".repeat(50_000)}deep${"</div>".repeat(50_000)}<p>after`)).toContain("deep");
  expect(performance.now() - started).toBeLessThan(4000);
});

test("decodes entities, and leaves alone what is none", () => {
  expect(decodeEntities("&lt;a&gt; &#39;&#x27; &eacute; &mdash; &nosuch; &#0;&#xD800; a&b")).toBe("<a> '' é — &nosuch;  a&b");
});

test("knows a page that has little to say until its scripts run", () => {
  const needs = (html: string) => pageText(html, AT).needsScripts;
  const text = `<p>${"Words that are here already. ".repeat(20)}</p>`;
  expect(needs(`<div id=root></div><script src=/app.js></script>`)).toBe(true);
  expect(needs(`${text}<div id=__next></div><script src=/app.js></script>`)).toBe(true);
  expect(needs(`<header>${text}</header><main></main><script src=/app.js></script>`)).toBe(true);
  expect(needs(`${text}<noscript>You need to enable JavaScript to run this app.</noscript><script src=/app.js></script>`)).toBe(true);
  expect(needs(`${text}<div hidden id="S:0">${text}</div><script>$RC("B:0","S:0")</script>`)).toBe(true);
  expect(needs(`${text}<script src=/app.js></script>`)).toBe(false);
  expect(needs(`<p>Short, and without scripts.</p>`)).toBe(false);
  expect(needs(`<p>Short.</p><script type="application/ld+json">{}</script>`)).toBe(false);
});

test("finds where the site's own Markdown is, and a password field", () => {
  expect(pageText(`<link rel=alternate type="text/markdown" href="start.md">`, AT).markdownAt).toBe("https://docs.example.com/guide/start.md");
  expect(pageText(`<link rel=alternate type="application/rss+xml" href="/feed">`, AT).markdownAt).toBeNull();
  expect(pageText(`<form><input type=PASSWORD></form>`, AT).hasPasswordField).toBe(true);
});
