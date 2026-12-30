# Contributing to KerfL

Fixes and ideas are welcome. KerfL is one person's spare-time project, so an answer can take a while, and not everything will
fit. For anything larger than a fix, open an issue first, so that you do not build something that is not merged.

## The code in one minute

| Folder | What is in it |
|---|---|
| `src/server/` | The engine: sessions, turns, accounts, the HTTP server and the tools agents get. `engine.ts` is the heart of it, `index.ts` has the routes. |
| `src/server/drivers/` | One file per vendor: how to start its CLI and read what it prints. |
| `src/web/` | The page. No framework: `app.ts` builds it, `styles.css` styles it, `index.html` has the fixed parts. |
| `mac/` | The Mac app in Swift: the window, notifications, the icon, and KerfL Screen, the helper for computer use. |
| `test/` | Unit tests, one file per subject. |
| `scripts/` | The app's build, the page checks, the speed measurements and the README's picture. |

There is no build step for the engine and the page: Bun runs the TypeScript as it is. There are three packages, xterm.js with
its add-on and highlight.js; think twice before adding a fourth.

KerfL keeps its own transcript of every session. Each vendor's CLI also keeps its native conversation,
and KerfL tracks how far each one has seen. A turn sends the agent only what it has missed.

### Which file does what

| Piece | File |
|---|---|
| Turn loop and the switching rules | `src/server/engine.ts` |
| Catch-up text for an agent that missed part of the conversation | `src/server/handoff.ts` |
| Claude Code driver (`claude -p`, stream-json) | `src/server/drivers/claude.ts` |
| Starting `claude` before the next message is sent | `src/server/early.ts` |
| Whether the Mac has room for work that may not be needed | `src/server/mac-load.ts` |
| Which Claude login the user's Chrome is on, and what a session on another one gets | `src/server/chrome.ts` |
| The program between such a session and Claude Code's browser tools, which keeps its tabs apart | `src/server/chrome-relay.ts` |
| Reading web pages: the tool, its limits, and the processes each page gets | `src/server/page-reader.ts`, `src/server/page-processes.ts` |
| What that process does: download, windowless browser, steps, and what is left to Chrome | `src/server/page-read.ts` |
| Which addresses may be opened, and HTML turned into Markdown | `src/server/page-address.ts`, `src/server/page-text.ts` |
| Computer use: which apps a session may use, and how far | `src/server/computer.ts` |
| The macOS permissions of KerfL Screen: why one is missing, what the user is shown, and the repair | `src/server/permissions.ts` |
| Which apps count as browsers, or as websites saved from one, by what macOS and the apps themselves say | `src/server/browsers.ts` |
| Who signed an app, whether it still is as they signed it, and which app a disguised copy really is | `src/server/origins.ts`, and `src/server/programs.ts` for what runs in a process |
| The command-line sign-ins KerfL knows, the notice when one has run out, and what the sessions hear | `src/server/sign-ins.ts` |
| Codex driver (`codex exec --json`) | `src/server/drivers/codex.ts` |
| Accounts on a gateway: which they are, what they run, who may put sessions there, and what its refusals mean | `src/server/gateway.ts` |
| The list of models a gateway has: asking for it, which of them an agent can use, and how long it is kept | `src/server/model-list.ts` |
| The menu that searches that list, and its wording | `src/web/model-picker.ts`, `src/web/model-words.ts` |
| Keys that `config.json` only names: looking them up, and keeping them out of what a CLI prints | `src/server/secrets.ts` |
| Shared transcript (SQLite in `~/.kerfl`) | `src/server/store.ts` |
| Sub-session tools (an MCP server over HTTP, one endpoint per session) | `src/server/mcp.ts` |
| What agents are told in every session. `test/rules.test.ts` lists each rule: say it in fewer words, but keep it | `src/server/roles.ts`, and the tools' own descriptions |
| A sub-session's finish line: its terms, its rounds and what counts as met | `src/server/finish-line.ts` |
| The review of a sub-session's work: what the reviewer is asked, and how its verdict is read | `src/server/review.ts` |
| Archiving finished sub-sessions: when one's work is over, and what keeps it in the list | `src/server/tidy.ts` |
| Removing the worktree folder of an archived session, what keeps it, and making it again | `src/server/worktrees.ts` |
| Which ignored files of such a folder are kept, and how they are put aside and back | `src/server/ignored-files.ts` |
| Keeping a reviewer from writing to the work, with macOS's sandbox | `src/server/read-only.ts` |
| Real paths for commands that read through an account folder's links, and for the memory folder | `src/server/real-paths.ts` |
| HTTP and server-sent events | `src/server/index.ts` |
| Notifications from agents and scripts: limits, who shows them, and keeping what macOS refuses | `src/server/notices.ts` |
| Keeping one event from giving two notifications | `src/web/news.ts` |
| The record of cards: how one can end, and which held a session up | `src/server/cards.ts` |
| The to-do list: when an item last changed, where it was asked, what one for the user carries, and the card's wording | `src/server/todos.ts`, `src/web/todo-words.ts` |
| Whether a message reads as a question, for the offer to ask it as a quick question | `src/web/questions.ts` |
| Redrawing the to-do list around a video that plays or a button that has the focus | `src/web/parts.ts` |
| The morning report: what goes into it and how it is grouped | `src/server/morning-report.ts` |
| When the user counts as having been away, and the report's wording | `src/web/away.ts`, `src/web/report-words.ts` |
| When the Mac is kept awake, and what the page says about it | `src/server/awake.ts` |
| The macOS programs that keep it awake, with the lid closed too, and undoing what they set | `src/server/mac-sleep.ts` |
| UI | `src/web/` |
| Mac app window, menus and engine service | `mac/main.swift`, built by `scripts/build-app.sh` |
| How the Mac app is signed, and making a certificate for it | `scripts/signing.sh`, `scripts/make-signing-identity.sh` |
| Posting a notification, from the window app or on its own for the engine, and what macOS allows | `mac/notice.swift` |

## Run your copy beside the one you use

```bash
bun install
PORT=4466 KERFL_HOME=/tmp/kerfl-dev bun dev
```

Open http://127.0.0.1:4466. This copy has its own port, sessions and settings, and never touches `~/.kerfl`. Saving a server
file restarts it, and a change to the page shows at once. It does find your real agent logins, so a message you send there uses your real plan; Haiku at low effort is cheap.

**The Mac app is different:** there can be only one. `KERFL_APP_DIR=/tmp/kerfl-app bun run app` builds yours in another folder and
leaves the installed one alone, which shows whether it compiles. Opening that copy makes the background service run its engine
instead of yours, with your real sessions. To go back, quit it and open the app in `~/Applications`.

**Sign the app you use with a certificate,** or macOS asks again after each build for every folder and permission you
allowed: run `bash scripts/make-signing-identity.sh` once, yourself, because macOS asks for your password. The README says
[what it does](README.md#keep-what-you-allowed). Without one the build is signed ad hoc and otherwise works the same.
`test/signing.test.ts` makes a certificate in a keychain of its own in the temp folder; no test should touch the login
keychain. Keep the ids `app.kerfl.KerfL`, `app.kerfl.engine` and `app.kerfl.screen`, and keep the engine inside `KerfL.app`:
macOS goes by them too. Keep KerfL Screen outside it: macOS files Screen Recording under the outermost app around a program, but
Accessibility under the program's own app, so inside `KerfL.app` its two permissions would be in two rows again. The build writes
how it signed KerfL Screen into `KerfL.app`, as `kerfl-screen.requirement`, and the engine starts only one that fits. An engine you
start with `bun dev` goes by the installed `KerfL.app`. One that `KERFL_SCREEN_HELPER` names is not checked, for stand-ins.

## Check your change

| Command | What it covers |
|---|---|
| `bun test` | The engine and the drivers: turns, moving between accounts, sub-sessions, reviews, approvals, restarts, git reads, and that no route answers another website. About a minute. |
| `bun run flows` | The page as a person uses it, in WebKit and Chromium: typing, sending, streaming, approvals, search, renaming, archiving, notifications, the to-do list, the morning report, a sign-in that ran out, a macOS permission that is missing, a gateway account and the menu of its models. The first run downloads both browsers. With `--pictures <folder>` it puts pictures of that menu there. |
| `bun scripts/flow-ends.ts` | That a run of the flows leaves no engine, browser or folder behind, however it ends: by itself, on an error, stopped or killed. Run it after a change to how `scripts/` starts programs. |
| `bun scripts/perf.ts` | How quick the page and the engine are. Run it before and after a change that could slow them down. |
| `bun scripts/turn-times.ts --account <id>` | How long each stage of a turn takes on the real `claude`, with KerfL and without it. Run it before and after a change to how a turn starts. |
| `bun scripts/screenshot.ts` | Draws the README's picture again, when the page looks different. |

All but `turn-times.ts` run against stand-ins for `claude`, `codex` and `aws` with made-up data, so they need no account and use no
plan. That one sends short messages on the login you name, which count towards its usage. A check that starts a whole engine also
gives it stand-ins for `caffeinate`, `pmset`, `ioreg` and `sudo`, in a folder named by `KERFL_POWER_TOOLS`, so that none can
change how your Mac sleeps. One that uses desktop apps also gets `tccutil`, `open` and `lsregister`, in a folder named by
`KERFL_PRIVACY_TOOLS`, and a stand-in for KerfL Screen: no check may change your privacy settings or have macOS ask you for
something. On a laptop, put `caffeinate -s -i` in front: tests fail when the Mac falls asleep halfway.

- **There is no type check yet.** The type packages are not installed, so `tsc` reports errors that are not real. Setting it up
  would be a welcome change.
- **There is no CI, linter or formatter.** Both `bun test` and `bun run flows` have to pass on your Mac before you send anything.
- **Not covered by any of them:** most of the Swift code, the real `claude` and `codex`, a real Chrome, and a Mac whose lid is closed. Try
  those by hand and say that you did. `bun test` does check that KerfL Screen sees apps that open and quit while it runs. After a
  change there, also run `KERFL_FRONT_TEST=1 bun test test/screen-helper.test.ts`, which takes the front from the app you are
  using for a moment.
- **What macOS does about a missing permission** shows only after a real click. After a change to `src/server/permissions.ts` or to
  `enlist` or `ask` in `mac/screen-helper.swift`, remove KerfL Screen from the list under Screen Recording with the minus button,
  have an agent take a screenshot of an app and click the item's button. `enlist` should put the row back, switched off, with no
  window from macOS; it sends macOS a message that is not documented and that no automated test covers, so try it by hand, and on a
  new macOS first. `ask`, the window in which macOS asks, is what KerfL falls back on. To see who macOS holds a request against,
  run `log stream --debug --predicate 'subsystem == "com.apple.TCC"'` meanwhile and look for `AUTHREQ_SUBJECT`.

## How the code is written

- **TypeScript:** two spaces, double quotes, semicolons, named exports only, and `.ts` in import paths. Lines go to about 120
  characters; a long string or call may run over.
- **Names** are whole words. A constant for a time says its unit, such as `QUIET_NOTICE_MS`.
- **Comments** are `/** … */` above a function, type or constant, in full sentences that say what it is for and why it is that
  way. Comments inside a function are rare, for something that would surprise the reader.
- **A new concern gets a file of its own** beside `engine.ts`, such as `reports.ts` or `awake.ts`, with a test file of the same name.
- **Tests come with the feature or fix.** A test's name is a sentence that says what happens, such as "holds the Mac awake once
  while busy and lets go when the work ends". Nothing is mocked by module: a test hands in a fake, or puts a small stand-in program where `claude` would be.
- **Words the user or an agent reads** are plain sentences that say what to do next.
- **The README changes with the feature.** It describes what KerfL does now, including what it cannot do.
- **Made-up data only:** no real conversations, names, emails or paths, in tests and pictures alike.

## Send it

1. Fork the repository and make a branch. One change per pull request.
2. Make the change, with its test and its lines in the README.
3. Run `bun test` and `bun run flows`.
4. Commit. The subject is a type and a sentence that says what is different for the user, in lower case, such as
   `fix: keep a separate draft per session in the message box`. The types are `feat`, `fix`, `perf`, `docs`, `test` and `chore`. The
   body says what was wrong or missing before, and how it works now.
5. Open a pull request against `main`. Say what you changed, why, and what you tried by hand. Add a picture when the page looks
   different.

What you send is published under the [MIT licence](LICENSE).
