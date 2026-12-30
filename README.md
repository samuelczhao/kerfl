# KerfL

<img src="assets/kerfl-logo.png" alt="The KerfL logo: three green leaves on a dark green tile" width="128">

A personal coding harness: one local web app in front of several coding agents, each running in its own
vendor's CLI. One conversation can move between accounts and between vendors without copying anything by hand.

![KerfL with a list of sessions on the left, a conversation about sorting recipes in the middle, and the session's folder, branch and sub-sessions on the right](assets/screenshot.png)

**This is a personal project, shared as it is, with no support and no promise that it stays stable.** It runs on macOS
and is under the [MIT licence](LICENSE); [NOTICE](NOTICE) covers what comes from others. It is not made or endorsed by
Anthropic or OpenAI.

[Install](#install) · [Use it](#use-it) · [Security](#security) · [Where it breaks](#where-it-breaks) ·
[Contribute](CONTRIBUTING.md) · [Reference](#reference)

## What you need

- **A Mac with macOS 13 or later.** Letting agents use desktop apps needs macOS 14.
- **[Bun](https://bun.sh).** KerfL is developed with 1.4.
- **At least one agent, installed and signed in:** [Claude Code](https://code.claude.com/docs) 2.1.341 or later (run
  `claude`, then `/login`), [Codex](https://github.com/openai/codex) (run `codex login`), or both. KerfL starts these
  programs and uses their logins, plans and limits; it has none of its own. Titles, suggested
  messages and finish lines come from a small Claude model, so those need a Claude login.
- **Apple's Command Line Tools**, for git, and for the Swift compiler that builds the window app: `xcode-select --install`.
  You do not need Xcode.

KerfL was last used with Claude Code 2.1.355 and Codex 0.164.0. It depends on their options and output, so an update of
either can break it.

## Install

1. **Check that the tools are there.** Each line prints a version; you need one of the last two.

   ```bash
   git --version && swiftc --version && bun --version
   claude --version
   codex --version
   ```

2. **Get KerfL.** It has three small packages to install.

   ```bash
   git clone https://github.com/samuelczhao/kerfl.git
   cd kerfl
   bun install
   ```

3. **Try it from the folder.**

   ```bash
   bun start
   ```

   It prints `KerfL is running at http://127.0.0.1:4455/`. Open that address. You see **New**, **Search** and **From Claude
   app** at the top left, **Accounts** at the bottom left, and "No session open" in the middle. Click **Accounts**: it lists every
   login KerfL found, with its email. Send a message to see that it works ([Use it](#use-it) says how), then stop KerfL with
   Ctrl-C. Your sessions stay.

4. **Build the Mac app** when you want to keep it.

   ```bash
   bun run app
   open ~/Applications/KerfL.app
   ```

   The build takes under a minute and ends with `Installed … KerfL.app`; its warnings about `highlight` are harmless. The
   app shows the same page in a window of its own. The first time it has something to tell you, macOS asks whether KerfL may
   send notifications. Opening it also sets up the engine, a background service that starts when you log in and keeps running
   after you quit the window; see [Mac app](#mac-app).

   macOS forgets what you allowed KerfL each time you build it, unless you make a certificate for it first. That takes one
   command; see [Keep what you allowed](#keep-what-you-allowed).

| If you see | Then |
|---|---|
| `No accounts in …/config.json` | KerfL found neither `~/.claude` nor `~/.codex`. Sign in to an agent, delete that file and start again. |
| `Another KerfL is already running on port 4455` | The app's engine or another `bun start` is running. Use that one, or stop it first. |
| `not logged in` beside an account | Run `claude` or `codex` in a terminal and sign in, then press **Check usage** under **Accounts**. |
| No notifications | macOS may not allow them. [Notifications](#notifications) says how to look and where to turn them on. |
| **KerfL could not start** in the app | Choose **Open Engine Log** in the KerfL menu. The engine starts through your login shell, so `claude` and `codex` have to work in a new Terminal window. |

- **Update:** `git pull && bun install && bun run app`, then **Restart Engine** in the KerfL menu while no session is working.
- **Remove:** choose **Quit KerfL and Stop Engine** (⌥⌘Q), then run the lines below. Your sessions are in `~/.kerfl`; delete
  that folder too if you do not want them.

  ```bash
  launchctl bootout gui/$(id -u)/app.kerfl.engine
  rm ~/Library/LaunchAgents/app.kerfl.engine.plist
  rm -r ~/Applications/KerfL.app ~/Library/Application\ Support/KerfL
  ```

## Use it

### Your first session

1. Shift-click **New** (in the app also ⌘ ⇧ N) and pick a project folder. A plain click starts in your home folder instead.
2. Look at the menus under the message box before you send anything. They set the account, model, effort and what the agent
   may do without asking. A new Claude session starts on the strongest model at extra high effort, which uses up a plan
   quickly, and in **Auto**, which asks little. **Opus**, **High** and **Ask first** are a calmer start.
3. Write what you want and press Enter. You can keep typing while it works: Claude reads the message when the step it is in
   ends, and Codex when its turn ends. Esc stops the turn.
4. When the agent needs a yes, a card with **Allow**, **Always allow** and **Deny** shows above the message box. If none ever
   comes, your Claude settings may allow the tool already; see [Security](#security).
5. Read what it changed in the **Changes** tab of the side panel (⌘ \).

⌘ / lists the keyboard shortcuts, and `/` in the message box lists the commands.

### Add another account

An account is a login folder. This makes a second Claude login and signs in to it:

```bash
CLAUDE_CONFIG_DIR=~/.claude-b claude      # then type /login
```

Then add it to `~/.kerfl/config.json` and restart KerfL (**Restart Engine** in the app). [Accounts](#accounts) shows the file,
and how to use an API key, and [Models through a gateway](#models-through-a-gateway) how to run other companies' models. The order in the file is the order in which accounts are used. Read your vendors' terms before you
list more than one account of a vendor: some forbid getting around usage limits.

### What makes it different

- **It changes accounts for you.** When a Claude login runs out of usage in the middle of something, the session carries on
  under the next one. With none left it waits for the reset and then goes on by itself.
  [Moving a conversation](#moving-a-conversation), [Usage](#usage)
- **It changes vendors when you say so.** Pick a Codex account in a Claude session, or the other way round, and the new agent
  is told what was said so far. [Moving a conversation](#moving-a-conversation)
- **Agents start sessions of their own.** Ask for something large and the agent splits it into sub-sessions. They show in the
  sidebar under the session that started them, where you can open and steer each one. [Sub-sessions](#sub-sessions)
- **A second agent checks the work.** Ask for a review, and a fresh agent that cannot change the work looks it over before
  you get the report. [Sub-sessions](#sub-sessions)
- **It tells you when it needs you.** A macOS notification comes when a session ends, asks something or runs out; a click opens
  it. **Needs attention** in the side panel lists the same. [Notifications](#notifications)
- **It tells you what happened while you were away.** After a night of work one page lists what needs you, what is stuck and
  what finished, and you can answer from there. [Morning report](#morning-report)

## Security

**KerfL's server has no login. Never expose its port:** no tunnel, no port forwarding, no reverse proxy.

- It listens only on 127.0.0.1, so other machines cannot reach it. Any program on your Mac can, while the engine runs, and
  through it can read your sessions, start agents and open a shell as you.
- It refuses requests that change something when they come from another website, and any request under another host name.
  That protects you from web pages, not from programs.
- `~/.kerfl` holds every conversation as plain text, and any API key you put in `config.json`. The file can
  [name where a key is kept](#keep-the-key-out-of-the-file) instead.
- KerfL has no server elsewhere. The agents send your conversations to their vendors, as they always do. With a Claude
  login, a small Claude model also reads messages of Codex sessions, to write their titles, suggest your next message and
  judge finish lines. An account on [a gateway](#models-through-a-gateway) sends them to the gateway, and on to whichever company
  runs the model. KerfL makes three kinds of request by itself: an empty one to the vendor's API, or to the gateway's, to see whether
  the network is back; one to AWS, to see [whether your sign-in there works](#command-line-sign-ins) after a command said that
  it has run out; and one to a gateway for [the list of its models](#what-is-different-there), without your key, when you open the
  model menu there. When an agent [reads a web page](#reading-web-pages), the request goes from your Mac to that site and names
  neither you nor KerfL.

### Choices the author made, and how to be stricter

KerfL was written for one person's Mac, and it is looser there than you may want. These are that person's choices, not
advice:

| What KerfL does | How to be stricter |
|---|---|
| **New sessions start in the home folder, in Auto.** The agent may read, write, install and run things anywhere on the Mac. A model, not you, judges each step, and stops it before production changes and spending. | Shift-click **New** to pick a project folder, and choose **Ask first** under the message box; ⇧ Tab switches too. To make that the default, change `access = "auto"` to `access = "ask"` in `newSession` in `src/server/engine.ts`. The rules for Auto are `AUTO_MODE` in `src/server/drivers/claude.ts`. |
| **Approving a plan moves the session to Auto.** | Make `afterPlan` in `src/server/engine.ts` give `"ask"`. |
| **Full access is on the menu.** It turns off every question, and Codex's sandbox too. | Do not pick it. Sub-sessions get their parent's level, so it spreads to them. |
| **Sessions move between your accounts by themselves**, and Claude Code's question about which account a conversation belongs to is turned off. | Put `"failover": false` on an account in `~/.kerfl/config.json`, and no session moves to it or away from it by itself. Or keep one account per vendor; there is then nothing to move to. Read your vendors' terms before you list more than one: some forbid getting around usage limits. |
| **In Auto, `sed` and `cp` that only read are given real paths**, so that Claude Code does not ask about them (see [Approvals](#approvals)). | It does nothing unless your account folders are linked to each other. To take it out, remove `hooks` from `turnSettings` in `src/server/drivers/claude.ts`. |
| **Claude may use your Chrome**, if you installed the Claude in Chrome extension, on every Claude login and not only the one the extension is signed in to (see [Your Chrome](#your-chrome)). | For the other logins, remove `chrome: new ChromeLogins(…)` in `src/server/index.ts`. For all, also change `"--chrome"` to `"--no-chrome"` in `src/server/drivers/claude.ts`. |

**Your own Claude settings count too,** in `~/.claude/settings.json` or a project's `.claude/settings.json`. A tool under
`permissions.allow` runs without a card, even in **Ask first**. A rule under `permissions.ask` brings the card back, and one
under `permissions.deny` keeps the agent from the tool at every level, Full access included.

## Where it breaks

KerfL works every day on the Mac it was made on. Elsewhere, expect this:

- **An update of Claude Code or Codex can break it,** because KerfL depends on their options and on what they print. The
  most likely to go is [your Chrome](#your-chrome) in sessions on another login, which hangs on an option that is not
  documented.
- **Reading pages that need their scripts** hangs on a part of Bun that Bun calls experimental. Without it, agents get only
  what a page's HTML holds, and [are told so](#reading-web-pages).
- **Only macOS is tried.** `bun start` may work on Linux, but nobody has checked.
- **On battery, closing the lid stops the work.** Plugged in, a closed laptop goes on working and runs warmer; on battery it
  sleeps, through wake-ups and usage resets too, unless you [allow it](#with-the-lid-closed). A turn that sleep or a lost
  network cut off carries on afterwards.
- **Models through a gateway are on their own.** Neither vendor's CLI is made for other companies' models, and Claude Code sessions there
  have [no Auto](#what-is-different-there).
- **Codex can do less than Claude.** It cannot ask you anything in the middle of a turn, so in **Ask first** it only reads. It
  takes your next message only when its turn ends. What you say in its terminal view does not come back into the chat.
- **Restarting the engine cuts off running turns.** They carry on after it, but background tasks they had started are gone.
- **New accounts are not picked up.** KerfL looks for logins only the first time it starts; after that you edit `config.json`.
- **macOS asks again after a rebuild** for the folders, the microphone and whatever else you allowed, unless you
  [sign KerfL with a certificate](#keep-what-you-allowed).
- **A session that comes back from the archive has to install its packages again.** When a session in a worktree KerfL made is
  archived, by you, its lead or KerfL itself, its folder goes, and installed packages, build output and caches go for good.
  Your work comes back with the session, `.env` files included; see [Archived worktrees](#archived-worktrees).
- **Nothing updates KerfL,** and nothing tells you that there is a new version.

Not built yet:

- Showing in the chat what is said in the terminal before it ends.
- Gemini CLI and OpenCode drivers.
- Approvals for Codex by you. `codex exec` cannot ask mid-turn, so "ask" runs Codex read-only.
- A stricter level that asks even for tools your Claude settings always allow.
- Comments on the lines of a diff.
- Sending a message into a running Codex turn; only Claude takes one.
- A place in the page to remove the worktrees of sessions that an older KerfL archived;
  [two commands](#archived-worktrees) do it so far.
- Waiting for a usage reset in the terminal; only chat turns wait.

## Contributing

Fixes and ideas are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has a map of the code, how to run a copy beside the KerfL you use,
the checks, the conventions, and how to send a change.

# Reference

## Moving a conversation

- **Same vendor, another account** (one Claude login → the next): automatic when an account runs out of usage or is
  logged out. The same native conversation is resumed under the next account. Background tasks the agent had
  running stop with the old account; the agent is told, and gets the messages and reports that were waiting for it.
  With every account of the vendor out of usage, the session waits and carries on by itself at the soonest reset
  (see Usage). Accounts on [a gateway](#models-through-a-gateway), and those with `"failover": false`, take no part in this:
  a session goes there and leaves only when you pick the account.
- **Another vendor** (Claude → Codex): only when you pick it. The new agent is given everything said since it
  last took part, and the working folder is snapshotted to `refs/kerfl/…` first when it is a git repo.

## In a session

- **New**: ⌘ N or **New** starts a session in your home folder on the first login that has usage left, so the
  agent can work anywhere on the Mac. It never starts one on [a gateway](#what-is-different-there) by itself. ⌘
  ⇧ N (or Shift-click **New**) picks the folder and account instead; a project folder loads that project's
  `CLAUDE.md` and shows its branch and changes in the side panel. The sidebar lists sessions by latest activity,
  with sub-sessions under the session that started them.
- **Archive** (the box in the title bar) takes a session and its sub-sessions out of the list. **Archived** at the
  end of the list shows them again, dimmed; open one and click the box to bring it back, with the sub-sessions that
  were archived together with it. A message brings a session back too, by itself. A session that is working or has a
  terminal open must be stopped first. The conversation stays, and so does your own project folder. A worktree folder
  that KerfL made goes when no work is lost by it, and comes back with the session; see
  [Archived worktrees](#archived-worktrees). KerfL archives [finished sub-sessions](#sub-sessions) by itself after a day.
- **Delete…** (right-click a session in the list) removes a session and its sub-sessions for good, after asking.
  It ends their shells and removes the worktree folders KerfL made for them, with their branches. A folder with
  uncommitted or untracked files, one whose branch git does not count as merged, and one another session works in
  stay, and KerfL says which. So does the unmerged branch of a folder that went when its session was archived. Files git
  ignores go with the folder, and so do those KerfL kept of a folder that is gone. Claude Code's and Codex's own conversation
  files stay, and **From Claude app** does not bring a deleted session back. Agents cannot delete sessions.
- **From Claude app** opens every session that is open in the Claude app's Code tab, sub-sessions included, with
  its whole conversation, model, effort and access. KerfL reads the app's records and each conversation file; it
  never writes to them. A brought-over session resumes as a fork of the app's conversation, so the app's copy stays
  as it was. Notices the app sends its agent on its own are left out. Press it again later to bring over what was
  said in the app since, for sessions that have not run a turn in KerfL yet. Use it before an account runs out: the sessions
  are then here, and KerfL moves them to the next account with usage left. KerfL looks in the folder of every Claude login in
  `config.json`, also one with `"failover": false`; a session found only there stays on that login. It leaves out what is only in
  the folder of an account on [a gateway](#models-through-a-gateway), since the conversation would go on through the gateway.
  The button says how many it skipped, and why when you point at it.
- **Rename**: click the title, or type `/rename New name`.
- **Model and effort**: the pickers under the message box, or `/model opus` and `/effort high`. They apply from
  the next turn. On [a gateway](#what-is-different-there) the model picker searches all the models it has. Effort is passed as `--effort` to Claude Code and as `model_reasoning_effort` to Codex, which gets
  the highest level below the picked one when its model does not take that one.
  A new Claude session starts on Fable at extra high, and a sub-session on Opus at extra high; both names
  follow that family's newest model. Codex sessions keep Codex's own defaults.
- **Context**: the ring under the message box shows how full the conversation is, measured against the point where
  Claude Code or Codex compacts it by itself. While Claude Code does so, which often takes a minute or more, the line at
  the end of the conversation says that it is being summarized and for how long, and that the answer comes after it.
- **Stop**: the button in the message box, Esc, or `/stop`.
- **A message while the agent works**: Claude reads it between two steps, so one sent during a long command waits for that to
  end. The message says so for as long as it waits, also after a reload. **Stop the step and read it now** cuts off
  what Claude is doing, such as the command, and has it read the message next; its background tasks go on. **Ask it as a quick
  question** shows when it reads like a question: it is then answered on the side, and Claude does not get the message as
  well. Codex takes no message during a turn, so there it waits above the message box, where **Send now** stops the turn for
  it. If KerfL restarts meanwhile, Claude gets the message with what it carries on with.
- **Quick question**: the lightning button beside Send, ⌘ ⇧ Enter, or `/btw your question`. It asks what is in the message box
  on the side: the answer comes from what the conversation already holds, within seconds, also while the agent is in the middle
  of a long step. It cannot use tools, and neither the question nor the answer is added to the session. The answer opens in the
  side panel's Quick questions tab, where you can ask the next one; with an empty box the button and the keys take you there.
  Your question has a bubble there, as your messages in the conversation do, and the answer stands below it like a reply. A
  question of more than about six lines folds, so that its answer stays in sight; **Show more** opens it. Files in the message
  box are not sent along. Claude answers from a fork of its own conversation, in plan mode, and does not compact that first
  when the conversation is due for it.
- **Fork**: the fork button, or `/fork`. The copy has the whole transcript and carries on separately; Claude
  forks its native conversation (`--fork-session`), Codex starts the copy from the transcript.
- **Dictate**: the microphone button. In the Mac app, macOS turns speech into text, on the Mac itself where
  the language allows. In a browser it uses the browser's speech recognition; Chrome sends the audio to
  Google for this. Where the browser has none, macOS dictation (the microphone key) works in the message box.
- **Head start**: Claude Code connects its tool servers each time it starts, which takes a few seconds. So KerfL starts it
  for your next message ahead of time: when you make a session, when a turn ends in the session you are looking at, when
  you click into the message box, and when you type. Your message then goes to the process that waits. Where none
  waits, a turn in a conversation that goes on waits 6 seconds at most for your own tool servers, not the 30 a server
  that hangs would cost; a new session's first turn and a quick question do not wait for them at all. A server that
  comes late connects while the agent works, and its tools are there from then on.
  There is one at most, for five minutes. It is not used when the turn needs another model, effort, access level or
  account by then, or when the conversation was carried on elsewhere. On a Mac at its limit only typing starts one.
- **Commands**: type `/` to see every command, as in Claude Code: KerfL's own, then the Claude Code commands and
  skills this account has in this folder, each with its description. Type to narrow the list, ↑ ↓ to move, Tab to
  fill one in, Enter to fill it in and send it when it needs nothing more, Esc to close. KerfL asks Claude Code
  for the list through its startup handshake, which runs no model, once per account and folder every ten
  minutes. Any other `/command` is sent to the agent as it is.

Conversations are shown in the Claude app's own typeface, which KerfL reads from the Claude app on this Mac; it does
not ship a copy. Without the Claude app the page uses the system font.

## Side panel

- **Needs attention** lists what waits on you in any session: an action to approve, a session out of usage
  waiting for another model, a failed turn, what a [to-do list](#to-do-list) has for you to do, and replies you have
  not opened yet. Click one to open it. A session that waits for a usage reset comes last, with a ring instead of a dot:
  it carries on without you.
- The top line shows the session's folder and branch, how many files have uncommitted changes, and how far the branch
  is ahead, such as "3 commits ahead of main". Click either to read the diff in the panel's Changes tab.
- **Changes** has up to three views. **Uncommitted** is what is not committed yet. **Branch** is everything done on the
  branch, uncommitted changes included. **Commits** lists the branch's commits; click one to see its diff. The tab opens
  on Branch when everything is committed. The default branch has only the first view.
- The Branch view names where it starts, such as "Since main at abc1234". For a worktree KerfL made, that is where the
  branch left the branch it was cut from; for any other branch, where it left the default branch (origin's, or `main`
  or `master`). What the branch took in from there later is left out, and its work still shows once it is merged there,
  for as long as git's reflog remembers the merge (90 days, unless you changed that).
- While the worktree folder of an [archived session](#archived-worktrees) is gone, all of this still shows, read from the
  repository, and the panel says that the folder was removed.
- **Files** lists the web pages, Markdown files, images and PDFs the agent wrote. Click one, or **Open** on its
  step in the chat, to see it in a tab of the panel. Web pages run sandboxed: their scripts work but cannot
  reach KerfL. The panel shows only files inside the session's folder or written by its agent.

## To-do list

Under the latest message stands the list of steps the agent keeps for your current request. Its first line says what there
is, such as "1 needs you · 2 in progress · 1 waiting". Below it, from top to bottom:

1. **Needs you**: what only you can do. Click an item to [open it](#what-needs-you). The session also gets an amber dot in
   the sidebar while it is idle, and shows under Needs attention and in the [morning report](#morning-report) until its
   agent takes the item off.
2. **The steps of the work**: those in progress, then those still to do. A step looks in progress only while the session, or
   a sub-session of it, is at work. In a session that is not, it says "started, not running".
3. **Waiting**: what waits for someone else or for a time, with what for.
4. **For later** and **done**, a line each. Click one to unfold it.

- An open item that has not changed for more than a day says for how many days. KerfL goes by the item's words, so one the
  agent words anew starts again. An item from before KerfL kept these times counts from when its session last did something.
- With all steps done the list says so and folds. Your next message then clears it, apart from what is for later.
- The agent keeps the list with KerfL's `update_todos` tool, because Claude Code gives its newer models no to-do tool of
  their own. So it is only as good as what the agent writes: an item stays open when the agent does not mark it.

### What needs you

Click an item under **Needs you**, or press Return on it, and it opens in place with what its agent gave you to do it with:

- **An explanation**: what exactly to do or decide, what the agent recommends and what happens then.
- **Files**, shown as in the conversation: videos and sound play there, pictures and web pages show, and a document opens in
  the side panel. Many of them live in temp folders, so one can be gone by the time you look. The item then says so.
- **Links**, each with the site it leads to. They open in your browser.
- **Answers**, up to three buttons. A click sends the agent exactly those words as your message. It never answers an
  approval card.
- **Show where this was asked** scrolls to that place in the conversation and marks it for a moment.

An amber dot in the sidebar, a row under Needs attention and a line in the morning report each lead to the item, already
opened.

- KerfL refuses an item for you that has no explanation, file, link or answer, and tells the agent what to add. An item from
  before KerfL asked for these still opens, and leads to where it was asked.
- What a [sub-session](#sub-sessions) puts there goes to its lead as well, with everything in it: along with the
  sub-session's report, or after a minute when it works on. The lead answers it if you have already settled it, or puts it
  on its own list. When the explanation, links, files or answers change, the lead gets the item again, to change its own.
- KerfL knows an item by its words. Once the agent words it anew, it counts as asked anew.

## Morning report

One page on what every session did while you were away. When you come back, a line above the conversation offers it, such as
"While you were away since 22:14: 2 need you, 1 stuck, 3 finished." **Morning report** at the top of the sidebar and ⌘ J open
it at any time; Esc or ⌘ J again goes back to the session, which stays as you left it.

- **Away** means that KerfL saw nothing of you for 3 hours: no pointer, no key, no scrolling, no window brought to the front,
  and no message sent. The report starts at the last of these. An offer you neither opened nor closed keeps its start, so a
  short look at 3 in the night does not hide the hours before it. Nothing is offered when nothing happened.
- **Another start time**: pick one at the top of the report, or **12 hours**, **24 hours** or **3 days**. **Since you left**
  goes back to your last absence. Before KerfL has seen one, the report starts 12 hours ago.
- **One entry per lead session**, with its sub-sessions folded under it. The entry stands where its most urgent session does:
  1. **Needs you**: an approval, a question, a plan, a choice of model, something on its [to-do list](#to-do-list) for you to
     do, or a proposed task.
  2. **Stuck**: a failed turn, a finish line not met, a sub-session that is blocked, a session out of usage, with the time it
     goes on, one that has shown nothing for 30 minutes (60 in the middle of a step), or one you stopped and left at that.
  3. **Finished**: what is now true and what was not done or checked, in the agent's own words from the box under its last
     reply. Without one, or when the agent replied again since, you see the end of its last reply.
  4. **Still working**: on what, and for how long.
- **A sub-session that was stopped** says so, and also when it was its lead that stopped it, which KerfL cannot tell for a
  Codex lead. It does not make its lead's entry stuck, since whoever stopped it knows.
- **What a to-do list has for you** stands there with its explanation and its first link. A click on its line opens the
  session with that [item opened](#what-needs-you).
- **Act on it there**: allow or deny, answer a question, press one of the buttons an agent offered or write your own answer,
  start or dismiss a proposed task, try a failed turn again. A click on a title opens the session.
- **Each entry says** how long it worked, how many files it edited, which accounts it ran on, and what git says about its
  folder.
- **A sign-in that ran out**, above the entries, has the same button as [its notice](#command-line-sign-ins).
- **Waiting since before that**, at the end, names what already waited on you or was stuck before the start time, up to a
  week back. What a to-do list has for you to do is named there however old it is. A session you stopped before the start
  time is not listed there: you know about it, and otherwise every session you stopped and dropped would show for a week.

- **Held up by a card**, below the entries, names the cards that ended after waiting 10 minutes or more, or without an
  answer from you: KerfL restarted, the session was stopped, the time limit you set ran out, or its agent no longer
  waited. A card that still waits stands in its session's entry.

The report is put together from what KerfL has recorded. It asks no model, so it costs no usage, and it is only as good as
what the agents wrote.

What it cannot do:

- The time worked is approximate. It comes from the times of messages and steps, and a gap of over an hour counts as a wait.
- The number of edited files covers the agent's own editing tools, not what a command in the shell changed. What git says
  about the folder does include that.
- Each browser, and the app's window, notices for itself when you were away. Only a message you sent counts in all of them.
- A question in the last sentence of a reply is recognised by its question mark, so one further up is missed.
- Archived sessions are left out, but an archived sub-session still shows under its lead, whether you, the lead or KerfL
  archived it. Reviewers are left out too; their result stands with the work they looked at.

## Notifications

KerfL shows a macOS notification, with its logo and the session's title, when a session's turn ends, needs an approval or
an answer, or runs out of usage while KerfL is not in front. Sub-sessions report to their lead instead. A click opens the
session.

Agents send their own through KerfL too, so that you can tell which session one is about:

- The `notify` tool, while the agent works.
- One line in a script it leaves running, such as a watcher or a teardown. Each agent is given the line with its session's
  id in it: `curl -s --retry 5 --retry-connrefused --data-raw "What happened" http://127.0.0.1:4455/api/sessions/<id>/notify`.
  A sandbox without network, such as Codex's, stops the line but not the tool.

These show with KerfL in front too. With the window closed they come from KerfL's window app, which keeps running in the
Dock. After **Quit KerfL**, the engine shows them through the app's own program, which posts one and exits without a
window; macOS files it under KerfL all the same, and a click starts KerfL on that session. When the engine runs without the
app and no page is open, a notification waits and shows when a window next opens.

**When macOS does not let KerfL notify**, KerfL says so once above the message box, and the engine's log
(`~/.kerfl/engine.log`) has macOS's reason. Turn notifications on in System Settings → Notifications → KerfL. KerfL keeps what
agents and scripts sent meanwhile, the last 5 of each session, and shows it when you come back to its window. The agent or
script is told whether its notification went out or was kept, and why. macOS asks for permission once and then keeps the
answer under the app's id: in a test with an app signed the way KerfL is, a permission outlived new builds. To see what
macOS allows:

```sh
~/Applications/KerfL.app/Contents/MacOS/KerfL --notify-status
```

This starts nothing. `denied` means that notifications are off in System Settings, and `not determined` that macOS has no
answer from you yet; KerfL's window asks when it next has something to show. A build from before this flag starts KerfL
instead, so use it only on a newer one.

- The same message from a session shows once, until the session has not said it for 5 minutes. A session can show 5
  notifications in 5 minutes; the agent or script is told when one is left out.
- An agent's own notification takes the place of "Finished." when it did nothing after it but finish that answer. When it
  went on, for example because a background task ended, the end of its turn shows. What KerfL shows within a minute of a
  session's own notification, such as an approval, replaces that one and repeats its words.

## Usage

**Accounts** at the bottom of the sidebar shows one usage bar per account; click it to see every account's latest
reading: how much of the plan limit is used, when it resets and when the reading was taken. A reading arrives with every turn on that account. **Check usage**
first re-reads which email each account folder is logged into, so a new `/login` shows up, then takes a fresh
reading on every logged-in Claude account at once; each costs one small Haiku request on that account, so
KerfL does it on its own only for a session that waits for a reset, and then on one account. Claude Code reports the limit that is closest to running out
(weekly in practice), not every limit. For Codex, KerfL reads what Codex wrote down in its conversation file, after
each turn only, and shows the fuller of its limits. An account on [a gateway](#models-through-a-gateway) has no plan, so it has
no bar and is not checked.

**When the API is overloaded.** A Claude turn keeps trying for up to six hours instead of failing after three minutes,
and says so in the chat. A usage limit still ends the turn at once, so the session can move to another account.

**When every account is out.** A session whose vendor has no account with usage left waits and carries on by itself a
minute after the soonest reset, on that account, the way it does when it moves to another account. It shows "Out of
usage. Continues at 04:10 on …". At that time KerfL takes one usage reading on the account, shared by every session
that waits for it, and spends the turn only if there is usage. If there is none, the session waits for the new reset
time, or tries again after 5, 15, 30 and then every 60 minutes. It asks you to pick another model instead when no
logged-in account has usage within a day from the start of the wait. Stop ends the wait. Picking another account, or
**Continue now on …** for another vendor, ends it too and the turn carries on there. The wait survives a restart of the
engine. A session in the terminal does not wait; it asks you as before.

If a folder's saved login was issued for a different account than the email it shows, its card says which
account turns there really run on and gives the `claude auth login` command that fixes it. Until then, that
folder's usage is the other account's.

## Terminal

Each session can also be opened in its vendor's own interactive app (`claude`, `codex`), which has every
feature of that app: the terminal button in the top bar, or `/terminal`. The server runs the app in a
pseudo-terminal on the session's account, folder, model, effort and access level, and serves it on a
WebSocket at `/api/sessions/:id/terminal`. The page shows it with xterm.js.

- Claude resumes the session's own conversation, so the app shows what was said so far. Anything the app has
  not seen (said under another vendor) is given to it as its first prompt.
- While the terminal is open the session takes no chat messages. **Show chat** goes back to the transcript
  and leaves the app running; it ends with `/exit` or **End terminal**.
- When it ends, what was typed and answered there is copied into the transcript, and the next chat turn
  resumes the same conversation. Codex's conversation cannot be read back yet; KerfL says so.
- When the account runs out of usage or loses its login while the terminal is open, KerfL ends the app,
  moves the session to the next account of the same vendor and reopens the app there on the same
  conversation, telling it to carry on. This takes a few seconds and the panel stays open. KerfL notices by
  reading the entry Claude Code writes to its conversation file when a limit rejects a request; Codex has no
  such check yet. With no other account left, the terminal closes and you are asked to pick another model.
- A conversation that moved from one Claude login to another opens without Claude Code's question about which
  account it belongs to: KerfL turns that question off, in chat turns too.
- The socket is refused to any page or host name other than KerfL's own, because it runs commands.

## Sub-sessions

An agent can start sub-sessions, each a full session of its own, and follow them through tools KerfL offers it, such as
`start_session`, `list_sessions`, `send_message` and `read_session`. `list_sessions` says what each one is doing, or
why it failed, how long ago it last showed activity, its model, effort and account, and how full its context is.
A sub-session starts on its parent's account, can be given its own git worktree and branch (under
`~/.kerfl/worktrees`), and its reply is sent to the parent when its turn ends. A parent that is answering gets it after that answer; one that only waits on
background tasks gets it at once. The sidebar shows the family as a tree.

`start_session` can also choose what the sub-session runs on: `model` and `effort`, from the same names the pickers
offer, and `vendor`, which starts it on the first account of the other vendor that is logged in and has usage left.
Left out, a sub-session gets the defaults above. Leads are told to leave them out unless the work is plainly
mechanical and easy to check.

**How many.** Any number of sub-sessions can be open, and finished ones never keep a new one from starting. Only how many
of one lead's sub-sessions are at work at the same time has a limit, 12, so that a lead that starts them without end
stops somewhere: each one uses your plan, a few hundred MB of memory, and whatever its tests and builds take. It is well
above what a lead runs in ordinary work.

- A sub-session is at work while its turn runs or is reviewed, while it waits for your approval or for usage to come
  back, and while sub-sessions of its own are at work. Reviewers do not count, nor does one that needs another model: its
  turn has ended.
- A lead that asks for one more is told which ones are at work, and that it can start when one of them ends. A message
  to a sub-session that is already open always goes through.
- `"subSessionsAtOnce": 20` in `~/.kerfl/config.json` changes the number; **Restart Engine** picks it up.
- Sub-sessions can start their own, at most three levels below the first session.

**Finished ones are archived.** A day after a finished sub-session reported to its lead, KerfL takes it out of the
list, with its own finished sub-sessions. By then a lead has sent back what it wanted changed, and you have had a morning
to look at what was done in the evening. Its conversation stays, and so do its branch until it is merged and any
work it did not commit; only a worktree folder with nothing of that kind in it [goes](#archived-worktrees). The lead can
still read it, merge its branch and see its diff, and a message brings it back to work, in its folder. It stays in the
list while

- it works, or waits for an approval, usage or another model, or a message or wake-up is still to reach it;
- its last turn failed or was stopped, it says it is blocked, or it did not reach its finish line or pass its review;
- it asks something, its [to-do list](#to-do-list) has something for you to do, it waits for
  [a macOS permission](#what-macos-has-to-allow), it has proposed a task you have not answered, or you wrote in it after its
  report;
- its terminal or its shell in the side panel is open;
- one of its own sub-sessions is still open for one of these reasons;
- you brought it back from the archive and it has not worked since.

The times are `TIDY_AFTER_MS` and `TIDY_EVERY_MS` in `src/server/tidy.ts`.

**Finish line.** A lead can say when the work is done: `done_when`, a condition in words, `check_command`, a command
that has to succeed, or both. When the sub-session's turn ends and the line is not met, KerfL tells it what is missing
and it carries on, for up to `max_rounds` rounds (5 unless the lead says otherwise, at most 20). The report to the lead
says whether the line was met, after how many rounds, and if not, what was still failing. The sub-session's page shows
the line and its state above the message box.

- KerfL never runs the check command. The sub-session's agent runs it with its own shell tool, so the access level,
  your approvals and Auto mode's rules apply to it as to any other command, and KerfL reads the exit code from that
  call. It has to run exactly as written and after the last edit. In "read only" and "plan" it is refused.
- The condition is judged by a small Claude model with no tools, from the session's transcript. This works for Codex
  sub-sessions too, as long as one Claude account can answer.
- A sub-session that needs something from its lead or from you says it is blocked, which ends its turn at once. So does
  one that has set itself a wake-up. Either uses up a round, and the next message or the wake-up carries on.
- Once KerfL has stopped, only a new message from the lead gives the sub-session its rounds again.
- The line and its count of rounds are saved with the session, so they outlast a restart and a move between accounts.

**Review.** With `review: true`, a separate reviewer checks the work before its report reaches the lead. When the
sub-session's turn ends, and its finish line if any is met or given up, KerfL starts a fresh session that gets the
brief, the report and the place of the change, and nothing else. What it finds goes back to the sub-session, which
fixes it or says why not, and the reviewer looks once more. The report to the lead starts with the outcome, such as
"Reviewed: passed after 1 round", and the findings that are still open. The sub-session's page shows where the review
stands above the message box.

- The reviewer runs on the default model for sub-sessions, by the vendor that did the work unless the lead names the
  other one in `reviewer_vendor`.
- It cannot change the work. macOS refuses a Claude reviewer every write outside the temp folders, the caches and
  Claude's own files, so it may run the project's tests, in place or in a copy. That needs the sub-session to be in
  Auto mode or "full"; otherwise, and always with Codex, the reviewer only reads.
- It must end with a verdict in a fixed form. KerfL asks once more for one it cannot read. Minor findings go to the
  lead and not back to the sub-session.
- A review never holds a report back for good. When the reviewer fails, gives no verdict, takes over an hour or finds
  no account with usage left, the report goes out and says that the review could not be done.
- The review waits while the sub-session is blocked, has set itself a wake-up or has sub-sessions at work. Later turns
  are reviewed again only when the work changed, and turns you start yourself are not reviewed.
- A finish line is checked again after the sub-session answered findings.
- The reviewer shows under the sub-session as "Review: …" while it works and is archived when the review is over. It
  does not count towards the sub-sessions at work, and agents do not see it in `list_sessions`.
- Where the review stands is saved with the session. After a restart the review goes on; a second restart during the
  same review gives it up.

KerfL also sends a session a note, marked as from KerfL, when one of its sub-sessions

- failed a turn that is not reported to it, such as one you started there or one a restart cut off;
- waits for you to approve something or answer a question, as soon as it asks, so that it is not taken for stuck;
- has put something on its [to-do list](#what-needs-you) for you, unless its report comes within a minute and says so;
- has shown nothing for 30 minutes while it works, or for an hour while a command or background task runs.

Each is told once. A note about a question you answered before the session could read it is dropped.

Anything Claude Code or Codex prints counts as activity, thinking and a subagent's steps included,
except the "still running" line Claude Code prints every 30 seconds during a command. Time the Mac sleeps does not count
as quiet. The times are `QUIET_NOTICE_MS` and `QUIET_IN_STEP_NOTICE_MS` in `src/server/engine.ts`.

**Wake-ups.** With `wake_me`, any session can have KerfL send it a note up to a day later, for example to check a CI run.
It arrives as a message marked as the session's own wake-up and starts a turn if the session is idle. Claude Code's own
wake-ups need a process that keeps running, which KerfL does not have between turns. A session can have five set at
once. They show above the message box, each with its time and a few words from the agent on what it is for, or the start of
the note when the agent gave none. Hover over one or click it for the whole note. You can cancel each one there; `/stop`
clears them all, and so does Stop during a turn. They survive a restart of the engine.

A family moves between accounts together. Once any session finds an account out of usage, every other
session skips that account on its next turn. Moving a session by hand takes its idle sub-sessions on the same
account with it; ones that are mid-turn stay where they are and are named in the transcript.

## Archived worktrees

A worktree is a whole copy of the project, often a gigabyte or more once packages are installed. So KerfL removes the
worktree folder of a session when it is archived, and makes it again when the session comes back. This is only about folders
KerfL made under `~/.kerfl/worktrees`; it never touches a project folder of your own.

| | When the session is archived |
|---|---|
| The conversation and every commit | Stay. |
| The branch | Stays until it is merged into the branch your main project folder is on; then it goes too. |
| Installed packages, build output and caches | **Gone for good.** These are ignored folders such as `node_modules`, `.venv`, `dist`, `build` and `.next`; the list is `REBUILDABLE_FOLDERS` in `src/server/ignored-files.ts`. Whatever is in one goes with it, also a file you put there yourself. |
| Other files git ignores, such as `.env` and local settings | Kept in `~/.kerfl/kept-files`, where only your user account can read them, and put back when the session returns. Deleting the session deletes them. |

**The folder stays, with everything in it,** when

- it has uncommitted or untracked files, or files whose changes git was told to overlook;
- a rebase, merge or the like is not finished in it, or it is locked in git;
- it is on a commit that no branch has;
- it has submodules that were checked out, because git does not remove such a worktree;
- another repository or worktree is inside it, also in an ignored folder. Only a worktree that is itself clean, on a branch
  and without ignored files to keep goes along, and is made again with the folder;
- it has more than 32 MB or 2,000 files that would have to be kept, or one that cannot be read;
- another session that is not archived works in it, or its shell in the side panel is open.

**When the session comes back,** by a message or a click on the box, the folder is made again before its agent starts: at the
same path and on the same branch, or, when that was merged and deleted, on a new branch of that name at the commit it had. The
kept files are put back as they were. The agent is told which ones, and that it has to install packages again. If the branch
has a file of its own in the place of one by now, yours goes into the folder `kept-by-kerfl` beside it. Sub-sessions that come
back with their lead get their folders when they are next used. If a folder cannot be made, for example because its branch is
checked out somewhere else, or because a program that was left running wrote something at its path, the session says why and does
not start; write to it again once that is put right.

**While the folder is gone,** the conversation, the branch's diff and its commits show as before. The session's shell and side
questions say that the folder is not there; opening its terminal view brings the session and the folder back.

**Sessions that an older KerfL archived** keep their folders until you say otherwise. This lists them and changes nothing: which can
go, how large each is, what they take up together, and which stay and why. It reads every file's size, so it can take
minutes.

```bash
curl http://127.0.0.1:4455/api/archived-worktrees
```

This removes the ones that can go, by the same rules, and answers once they are gone:

```bash
curl -X DELETE -H 'content-type: application/json' http://127.0.0.1:4455/api/archived-worktrees
```

The sizes are an upper limit. macOS lets copies of a file share their space, so less may come free.

## Approvals

Each session has an access level, set from the menu under the message box:

| Level | What the agent may do |
|---|---|
| Read only | Anything that would need a yes is refused. |
| Plan first | Writes a plan and changes nothing. Once you approve the plan, the session goes on in Auto. |
| Ask first | Asks before each edit and command. |
| Auto | Reads, writes, runs commands and uses computer use anywhere on the Mac without asking, but stops before anything that touches production or spends money. The default. |
| Edit freely | Edits files without asking; asks before commands. |
| Full access | Never asks. |

⇧Tab in the message box steps through Ask first, Edit freely, Plan first and Auto. What sets the agent to work right
after a change, such as a message, a yes on a card or Retry, waits until the engine has the new level. When the engine did
not take it, nothing starts, and a message stays in the box.

Auto is Claude Code's auto mode (`--permission-mode auto`): a classifier judges each action against the rules
in `AUTO_MODE_SETTINGS` in `src/server/drivers/claude.ts`, passed with `--settings`, on top of Claude Code's
built-in rules. When it blocks something, the agent says what was blocked and waits for you to say go ahead. The
third block in a row, or the twentieth in a session, comes to you as a card instead.
On Codex, Auto is Codex's own automatic review (`--approve-for-me`): it works in its write sandbox, and a reviewer
model decides on each step that needs to leave it, such as one that uses the network. That reviewer goes
by Codex's own policy. The rules on production and spending are only instructions to the agent there, so they hold less
firmly than on Claude. A Claude Code session on [a gateway](#what-is-different-there) has no Auto and asks first instead.

A question shows as a card above the message box with Allow, Always allow (for that tool, in that session) and
Deny. The agent waits until you answer; stopping the turn or ending it denies whatever is still open. A session
waiting on you has an amber dot in the sidebar. An Always allow holds until the session is deleted, also after KerfL
restarts. The tools it was clicked for are at the end of the session's access menu, where picking one has KerfL ask about
it again.

A card waits for as long as it takes. If you would rather have the agent carry on without the step, put
`"approvalWaitMinutes": 30` in `~/.kerfl/config.json` and choose **Restart Engine**. KerfL then answers no to a card nobody
answered in that time, and tells the agent to do the rest and say what it skipped. It never answers yes, it leaves
questions, plans and requests to use apps alone, and time the Mac sleeps does not count.

KerfL keeps a record of every card: the session, the tool, the command or file in short, when it was asked, and when
and how it ended. `http://127.0.0.1:4455/api/cards?since=0` lists them; `since` is a time in ms and leaves out the cards
that were over by then. The record goes when its session is deleted.

What needs a question is decided by Claude Code, so your own Claude settings apply: a tool on your
`permissions.allow` list is not asked about, with two exceptions. In Auto, Claude Code ignores a rule that allows
all of Bash, and at any level but Full access it still asks before an edit that a link leads into a `.claude`
folder. The question reaches the app through Claude Code's `--permission-prompt-tool`, answered by the `approve`
tool in `src/server/mcp.ts`.

Accounts that share one `projects` folder reach it through such a link, and Claude Code counts `sed` and `cp` as
edits even when they only read. So in Auto, KerfL gives those two the real path of what they read, through a
Claude Code hook on Bash calls (`src/server/real-paths.ts`). KerfL reads the line as well as it can and leaves alone
whatever it cannot tell: a line that runs anything besides commands that read local files, and one with `date` or a
bracket in double quotes unless all its words are plain. It is not a safety check and allows nothing by itself: Claude
Code and auto mode still judge the line they get.

Memory notes live in that `projects` folder too. KerfL tells Claude Code the real path of the session's memory
folder (its `autoMemoryDirectory` setting), so writing and editing notes asks nothing and the notes stay in the
same files. It leaves the setting out if your own settings choose a memory folder, or if the project has no folder
there yet. Once a conversation was summarized, KerfL also ends each message to the agent with that path, because the
summary may name the folder through the link of an account the session ran on before, and the agent goes by the
summary. Any other write through a link still asks.

Tool calls are saved with the transcript. Click one to see its result.

## Mac app

```bash
bun install
bun run app
```

This builds `KerfL.app` and installs it in `~/Applications`; open it from there or from Spotlight. The app is
two parts:

- **The engine** runs the sessions. The app registers it with macOS as a background service
  (`~/Library/LaunchAgents/app.kerfl.engine.plist`), so it starts at login, keeps running when the window is
  closed or the app quits, and comes back if it crashes. It starts through your login shell, so agents find
  the same programs a Terminal tab does. Its log is `~/.kerfl/engine.log`.
- **The window** shows the engine's page. Closing it leaves KerfL in the Dock. **Quit KerfL** (⌘Q) leaves
  the engine running; **Quit KerfL and Stop Engine** (⌥⌘Q) stops it too. **Restart Engine** picks up a new
  build; it ends open terminals, and what was said in them is copied into the chat first.

While a turn is running or waits for usage, a wake-up is set, or a terminal is open, the engine holds `caffeinate -i`,
so the Mac does not fall asleep on its own. [With the lid closed](#with-the-lid-closed) says what happens then.

In the app, the microphone button listens through macOS's speech recognizer, and copy buttons use the Mac's
clipboard. The first time you dictate, macOS asks to let KerfL use speech recognition and the microphone.

Rebuilding (`bun run app`) replaces the app; the engine keeps the old build until you restart it.

### Keep what you allowed

macOS asks before a program reads your Documents, Desktop or Downloads, a network volume, your photos or your Apple Music
library. Whatever an agent runs counts as KerfL there: the engine started it, and macOS files the engine under the
`KerfL.app` it is in. It keeps your answer together with the app's signature. `bun run app` signs ad hoc unless you say
otherwise, and an ad hoc signature is new in every build, so macOS asks for all of it again. Signed with a certificate,
every build is the same program to macOS, and it asks once.

1. **Make the certificate, once.** Run this yourself, in a terminal:

   ```bash
   bash scripts/make-signing-identity.sh
   ```

   It puts a self-signed certificate, "KerfL Local Signing", in your login keychain. macOS then shows a dialog: *codesign
   wants to sign using key "KerfL Local Signing" in your keychain.* Type the password you log in to your Mac with and click
   **Always Allow**. With **Allow** it asks again at every build.
2. **Build:** `bun run app`.
3. **To skip the questions about files,** open System Settings → Privacy & Security → Full Disk Access and switch on KerfL.
   If it is not in the list, add `KerfL.app` from `~/Applications` with **+**. This goes far: every agent can then read all
   your files, your mail, messages and browser data included. Leave it out and macOS asks once for each folder.
4. **Restart Engine** in the KerfL menu, while no session is working. The certificate is a new signature too, so macOS asks
   one last time for anything you had allowed before and step 3 does not cover.

Some things stay separate, and with the certificate each is asked once: the microphone and speech recognition; and
Accessibility and Screen Recording for [KerfL Screen](#what-macos-has-to-allow), the helper that lets agents use desktop apps. Controlling another app
with Apple events is separate too; whether macOS asks for it or refuses it without asking has not been tested.

`codesign -d -r- ~/Applications/KerfL.app` shows what macOS goes by. It should name a `certificate`, not a `cdhash`.

- **The name of the identity** is in `.sign-identity`, which git ignores and all worktrees of the repository share.
  `KERFL_SIGN_IDENTITY` goes before it, and `KERFL_SIGN_IDENTITY=-` signs one build ad hoc. Any code-signing identity in
  your keychain will do.
- **After Always Allow, any program that runs as you can sign with this certificate,** and one that signs itself as KerfL
  gets what you allowed KerfL.
- **To undo it,** delete "KerfL Local Signing" in Keychain Access, and the file `.sign-identity`. A new certificate is a new
  signature, so macOS asks again.

## With the lid closed

Plugged in, a closed laptop goes on working while KerfL has work, without an external display. A line above **Accounts** in the
sidebar says when KerfL keeps the Mac awake, why, and what closing the lid does now.

- **What counts as work:** a session that is working, a terminal that printed something in the last minute, and the last hour
  before a wake-up or a usage reset. A session that waits for your answer does not count, nor does a terminal nobody uses.
- **When it ends,** KerfL lets go after 2 minutes, and a closed Mac then sleeps at once.
- **A wake-up or reset further away** lets a closed Mac sleep first. macOS wakes a closed Mac that is plugged in for some
  seconds about every 15 minutes, and KerfL takes hold in the first of those that falls in the last hour. So leave it plugged in:
  on battery a closed Mac sleeps through the wake-up or reset, and the work starts when you plug it in or open it.
- **It runs warmer.** A closed laptop that works gets rid of its heat less well, so leave it on a hard surface and not in a bag.
  macOS still puts it to sleep when it gets too hot.
- **Sleep in the Apple menu** only turns the screen off while KerfL works. The Mac sleeps when the work is done.

KerfL does this with `caffeinate -s`, which changes no setting and ends with the engine, also when that crashes.

**On battery** macOS ignores `caffeinate -s`, so closing the lid sleeps the Mac. You can change that in
`~/.kerfl/config.json`; **Restart Engine** picks it up:

```json
"lidClosed": { "keepAwake": true, "onBattery": false, "batteryFloor": 30 }
```

| Setting | What it does |
|---|---|
| `keepAwake` | `false` turns all of this off: closing the lid sleeps the Mac, plugged in or not. |
| `onBattery` | `true` keeps a closed Mac awake on battery too. Off by default, because a closed laptop that works in a bag gets hot and drains. |
| `batteryFloor` | Below this many percent the Mac sleeps all the same. From 10 to 100, and 30 when left out. |

`onBattery` needs more than the rest, because only a setting of the whole Mac helps there: `pmset disablesleep`, which needs
root. While it is on, macOS does not put the Mac to sleep for heat or an empty battery either. KerfL has to be able to
run it without a password, and this allows those two commands and nothing else:

```bash
echo "$USER ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 0, /usr/bin/pmset -a disablesleep 1" | sudo tee /etc/sudoers.d/kerfl-sleep
sudo chmod 440 /etc/sudoers.d/kerfl-sleep && sudo visudo -c
```

- KerfL sets it only on battery, above the floor and with work to do, and never touches it when you set it yourself.
- A small process beside the engine sets it back when the work ends, the Mac is plugged in, or the engine quits, crashes or
  hangs. A file in `~/.kerfl` records that KerfL set it, so after a power cut the next engine sets it back.
- If KerfL cannot set it back, the sidebar says so. By hand it is `sudo pmset -a disablesleep 0`.
- Pulling the plug while the lid is closed sleeps the Mac first. KerfL carries on in one of the Mac's own short wakes, which can
  take a quarter of an hour or more; opening the lid for a moment is quicker.

## Run without the app

```bash
bun start
```

Then open http://127.0.0.1:4455. If the app's engine is already running, this one stops and says so; use
another port and home (`PORT=4466 KERFL_HOME=/tmp/kerfl bun start`) for a second copy. `bun test` runs the
unit tests. `bun scripts/perf.ts` measures how quick the page and the engine are, and `bun run flows` checks in WebKit
and Chromium that what you do with the page still works. Both run against a stand-in `claude` and made-up data; their
first lines say how to run them.

## Accounts

The first run writes `~/.kerfl/config.json` from what it finds on the machine: `~/.claude`, any
`~/.claude-b` / `-c` / `-d` folder, and `~/.codex`. Edit it to add or reorder accounts; order is the order
accounts are tried in.

```json
{
  "port": 4455,
  "accounts": [
    { "id": "claude-a", "vendor": "claude" },
    { "id": "claude-b", "vendor": "claude", "configDir": "/Users/me/.claude-b" },
    { "id": "claude-key", "vendor": "claude", "label": "Claude API", "env": { "ANTHROPIC_API_KEY": { "keychain": "claude-api-key" } } }
  ]
}
```

- `configDir` selects an account login. Log in once per folder: `CLAUDE_CONFIG_DIR=~/.claude-b claude`, then
  `/login`. For Codex it is passed as `CODEX_HOME`.
- `env` is added to the CLI's environment, which is how an API key is supplied: as the key itself, or as
  [the place it is kept](#keep-the-key-out-of-the-file). The file is kept `0600`.
- `failover` set to `false` keeps the account out of the pool: no session moves to it or away from it by itself. Left out,
  every account is in it except those on [a gateway](#models-through-a-gateway).
- `lidClosed` says what happens [with the lid closed](#with-the-lid-closed).
- `subSessionsAtOnce` says how many of one session's [sub-sessions](#sub-sessions) can be at work at the same time.
- `approvalWaitMinutes` says how many minutes [a card that nobody answers](#approvals) may wait. Left out, there is no limit.
- An account is shown by its login email, read from `claude auth status` and from the ID token in Codex's
  `auth.json`. `label` names an account that has no email, such as an API key; without one the login folder
  is shown.

Each CLI runs with a small fixed environment plus its account's own values, so one account's key or login
never reaches another.

## Models through a gateway

A gateway such as [OpenRouter](https://openrouter.ai) sells the use of models from many companies under one key. Claude Code
and Codex can both send their requests to one, so a session can run on an open model with the tools it has otherwise. Three
things to know first:

- **Your prompts and files go to the gateway and on to whichever company serves the model.** KerfL cannot see which one that is.
  OpenRouter lets you leave out companies, and those that keep or train on prompts, under
  [its privacy settings](https://openrouter.ai/settings/privacy).
- **You pay by use, from the first message.** There is no plan, so KerfL shows no usage for the account and cannot tell you what
  is left.
- **It is not what the CLIs are made for.** Anthropic does not support Claude Code on other companies' models, and OpenRouter
  promises only that Claude models served by Anthropic work with it. KerfL's side was tried with the real Claude Code and
  Codex against stand-ins for a gateway, not with OpenRouter itself.

### Set one up with Claude Code

1. Put the key in the login Keychain. This asks for it without showing it:

   ```bash
   security add-generic-password -a "$USER" -s openrouter-api-key -w
   ```

2. Add an account to `~/.kerfl/config.json`, after your logins:

   ```json
   {
     "id": "openrouter",
     "vendor": "claude",
     "label": "OpenRouter",
     "configDir": "/Users/me/.claude-openrouter",
     "env": {
       "ANTHROPIC_BASE_URL": "https://openrouter.ai/api",
       "ANTHROPIC_AUTH_TOKEN": { "keychain": "openrouter-api-key" },
       "ANTHROPIC_API_KEY": "",
       "ANTHROPIC_DEFAULT_FABLE_MODEL": "z-ai/glm-5.3",
       "ANTHROPIC_DEFAULT_OPUS_MODEL": "z-ai/glm-5.3",
       "ANTHROPIC_DEFAULT_SONNET_MODEL": "z-ai/glm-5.3",
       "ANTHROPIC_DEFAULT_HAIKU_MODEL": "z-ai/glm-5.3-flash",
       "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "200000"
     }
   }
   ```

   - **`configDir`** is a folder of its own, which may be new and needs no login. In the folder of a login, that login can get in
     the way of the key.
   - **The four model variables** say what runs under each of Claude Code's names. Set all four: a name left out is asked for as
     the Claude model it is. Pick from [the models that take tools](https://openrouter.ai/models?supported_parameters=tools);
     an agent can do nothing with the others. A session can run on any other of them too, picked in its model menu.
   - **`CLAUDE_CODE_MAX_CONTEXT_TOKENS`** is the most a conversation may hold, and should not be above what the smallest of the
     models takes. Without it Claude Code counts on a million tokens, and a long conversation fails on a smaller model instead
     of being summarized.

3. Choose **Restart Engine**. Shift-click **New** and pick the account under **Start with**.

KerfL goes by the `env` in `config.json`. An address or a model set in a folder's own `settings.json` works in Claude Code, but
KerfL does not know of it and treats the account as a login.

### What is different there

- **Only you put sessions there.** No session moves to the account by itself, and none leaves it by itself: when the gateway
  refuses, the session stops and says why. Sub-sessions of a session there start there too. `"failover"` on any account changes
  this: `true` puts a gateway in the pool with your logins, and `false` keeps a login out of it.
- **New starts on a login**, wherever the gateway stands in the file and whatever `"failover"` says. When every account is on a
  gateway, **New** opens the dialog and asks you to pick one.
- **You see what really runs.** The model menu, the top bar and what a lead is told name the models of the gateway, not
  "Opus". The top bar also names the gateway. A login that sets one of the model variables shows that model by its name too, and
  keeps the others.
- **There is no Auto on a Claude gateway account.** In Auto a Claude model judges each step. Behind a gateway that judge is
  whatever the account runs as Sonnet, and Claude Code says it will stop judging there on February 16, 2027. So the menu
  does not offer Auto, and a session that arrives in Auto goes to **Ask first**, with a line in the chat. A plan you approve goes on in
  **Ask first** too, and a reviewer only reads. Codex keeps its Auto, but asks the gateway for a model named `codex-auto-review`;
  a gateway without it means that steps which need to leave the sandbox are declined.
- **Titles, suggested messages and finish lines** of such a session come from the model the account runs as Haiku, or from the smallest it
  maps when that is not set, and never from another account. This costs a little credit. The account's card under **Accounts**
  names the model. Sessions on your logins never use a gateway for these, unless it is in the pool.
- **No usage is checked** and no login is asked for. The card says **paid by use**.
- **The model menu lists what the gateway has.** On a gateway the menu under the message box has a search box and every model
  there that an agent can use: those that take tools, without the ones that OpenRouter serves only in batches. The models your
  account maps and the one the session runs on stand on top, the others by company. Each entry shows the id, how many tokens a
  conversation can hold, and the price in dollars for a million tokens in and out; a dash means that the gateway gives no fixed
  price, as for a router that picks the model itself. Type any part of the id or the name, go through the list with ↑ and ↓,
  pick with Return, and leave with Esc. The dialog for a new session has the same menu once you pick such an account under
  **Start with**.
- **A model that holds less than your account counts on** says so in its entry. Claude Code summarizes a conversation when it
  comes near `CLAUDE_CODE_MAX_CONTEXT_TOKENS`, or a million tokens without that setting; a model that takes less fails before that.
- **Other…** at the end of the menu takes any name, also one that is not listed.
- **Where the list comes from:** KerfL asks the gateway itself, at `https://openrouter.ai/api/v1/models` for OpenRouter, without your
  key. It does so when you first open the menu, and keeps the list for a day or until the engine restarts. **Read again** asks
  anew. A gateway that has no such list, wants a key for it, or does not say in it which models take tools leaves the menu with
  what your account maps and **Other…**, and a line that says why.

What you see when the gateway says no:

| Trouble | What KerfL does |
|---|---|
| No credit (402), a key that is wrong (401) or has reached its own spending limit (403) | The turn ends within seconds and says which it is. Put it right, then **Retry**. |
| Rate limit (429), or the company behind the gateway fails (5xx) | Claude Code keeps trying, for up to half an hour, unless the gateway says that this does not help, as with a limit per day. The chat says so after a few tries, and **Stop** ends it. Codex gives up sooner. When the turn ends, the chat names the cause. |
| A model the gateway does not have, or one that no company there serves with tools (404) | The turn ends and names the model. The two look the same from here, so the message names both. |
| A model that ignores its tools | Nothing KerfL can see: it writes about the work instead of doing it. Pick another model. |

### Keep the key out of the file

A value in an account's `env` can name where it comes from instead of holding it. This works for every account, not only a gateway:

- `{ "keychain": "openrouter-api-key" }` is the password of that item in the login Keychain. macOS may ask once whether
  `security` may read it.
- `{ "variable": "OPENROUTER_API_KEY" }` is a variable of the engine's own environment. The Mac app's engine gets what your login shell
  sets.

KerfL reads the value each time it starts the CLI, so a new key counts from the next turn on. It never writes it down. It takes
it out of whatever the CLI prints in a chat turn, also while a reply is still being written, and out of cards, of what the agent
tells KerfL's own tools, and of a terminal's conversation when that is copied into the chat. A key that is written in the file
itself is not taken out. Claude Code's agent does not find the key in the environment of its commands. All this keeps the key from
turning up by accident; it does not stop an agent that goes looking, which can ask the Keychain as you can. The terminal view
shows what the app prints, as it is. Give the key a spending limit at the gateway.

### Codex

Codex takes a gateway from the `config.toml` in its own folder, which KerfL passes on as `CODEX_HOME` and does not change. This also
holds for `~/.codex`, the folder of an account without a `configDir`: with a gateway set there, that account is out of the pool like
any other on a gateway. The variable `OPENAI_BASE_URL` does nothing, since Codex takes no notice of it. To keep your login beside the
gateway, make a folder, such as `~/.codex-openrouter`, with this `config.toml`:

```toml
model_provider = "openrouter"
model = "z-ai/glm-5.3"

[model_providers.openrouter]
name = "OpenRouter"
base_url = "https://openrouter.ai/api/v1"

[model_providers.openrouter.auth]
command = "sh"
args = ["-c", "echo $OPENROUTER_API_KEY"]

# Keeps the key out of the commands the agent runs.
[shell_environment_policy]
exclude = ["OPENROUTER_API_KEY"]
```

and add the account:

```json
{
  "id": "codex-openrouter",
  "vendor": "codex",
  "label": "Codex on OpenRouter",
  "configDir": "/Users/me/.codex-openrouter",
  "env": { "OPENROUTER_API_KEY": { "keychain": "openrouter-api-key" } }
}
```

The address here ends in `/v1`, and the one for Claude Code does not. Each turn may show a step that says "Model metadata … not found";
Codex then goes by general settings for the model. Codex has no small jobs of its own, so titles, suggestions and finish lines of
these sessions come from a Claude login in the pool, as for all Codex sessions, and that login's small model reads their messages.

## Reading web pages

For a page that needs no sign-in, such as documentation or an article, every agent has `read_web_page`, on any login and on
Codex too. One call returns the page's text as Markdown, main content first, and leaves your Chrome alone. Searching stays
with the agent's own web search.

- **How it reads,** in this order: the text the site itself offers for programs, if it has one; the page's HTML turned into
  text; and, when that says little without its scripts, what the page shows in WebKit without a window. That last part is
  Bun's `Bun.WebView`, which Bun calls experimental. If it is missing or fails, the other two still work, and the agent is told
  what could not be done.
- **Dev servers:** on a page served from this Mac, an agent can also click, type, press keys, wait and take screenshots, to check
  its own work. It gets the errors and warnings the page wrote to its console, but not errors the page did not catch. Each call
  opens the page afresh and does all its steps.
- **What it opens:** public sites, and on this Mac `localhost`, names ending in `.localhost` and loopback addresses, on port 80, 443
  or one from 1024 up. It never opens KerfL's own port, the usual ports for debugging Chrome and Node, a debugged browser's list
  of tabs on any other port, other devices on your network, names that lead to any of these, or files. A page that sends it on
  to one of them, by a redirect or by its scripts, is closed and none of its text is shown.
- **What it leaves to your Chrome:** a page that refuses it, checks for robots or wants a sign-in. It then says so and does
  not try harder.
- **It signs in nowhere.** Each page gets a process and a store of its own, which are gone after it. It reads nothing from any
  browser of yours, saves no downloads and hands over no files.
- **It types no passwords, codes or payment details,** neither as text nor key by key. It knows such a field by its type, its
  autocomplete setting, or its name and label, and presses only Tab and Escape while the cursor is in one. The same goes for a
  frame inside the page, where it cannot see what the field is for. It presses no key that copies or pastes.
- **What comes from the page is marked.** The agent gets the page's text, address and console between two marks with a random code,
  and is told that it is information, not instructions. That holds for what a site says in a refusal or a failed step too.
- **Limits:** 5 MB a page, 25 seconds a page or 45 with steps, 2 GB of memory while its scripts run, and four pages at once. A
  page that goes over the time or the memory is ended with all its processes, WebKit's own included.
- **Asking:** where Claude Code asks before it fetches a page, in Ask first, Edit freely and Plan first, KerfL asks before this too, and
  Read only refuses it. In Auto and Full access it asks nothing. A rule for `WebFetch` in your Claude settings does not cover it:
  write one for `mcp__kerfl__read_web_page`.

The scripts of a public page run as they would in Safari, but signed in nowhere. KerfL runs them only for https pages, which
WebKit keeps from reading what a dev server on http says, and closes a page that goes on to http.

One thing KerfL cannot stop: a public page's scripts can make the reader send a request to a service on this Mac or your local
network, as any page can in an ordinary browser. They can ask for an image or a video there, go there, or send a form there. Neither
the page nor the agent can read the answer through KerfL; at most the page can tell whether an image or a video came, and how large
it is. The request carries no cookies of yours, but a service that does what it is told without asking who is there would do it.

## Desktop apps

An agent can read and use the apps on your Mac through KerfL Screen. It asks you for each app first, at every access level, and
you allow it for the session or for good. How far that goes depends on the app, and the card says so:

| App | What an agent may do there |
|---|---|
| Browsers, websites saved as apps, and System Settings | Look only: read the window and take screenshots. A browser holds your sign-ins, so agents act on websites through [the browser tools](#your-chrome). |
| Terminals and code editors | Look and click, but not type. |
| Password managers, KerfL and the Claude app | Nothing. |
| Any other app that a developer signed | Look, click and type. |
| Any other app that no developer signed, or that is not as its developer signed it | Look and click, but not type. |

A session in **Read only** or **Plan first** only looks, in every app.

**While the screen is locked, agents cannot read apps.** macOS then keeps what is in their windows to itself. An agent that tries is
told so, carries on with what does not need the app, and can read it again once you have unlocked the screen.

- **What counts as a browser:** any app that opens both `http` and `https` links, by what macOS has registered and what a running
  app says of itself, so a browser KerfL has never heard of counts too. A list of known browsers is a second check. Chat and mail
  apps show web pages but do not register for such links, so they are not browsers.
- **A website saved as an app** is look only too, like the browser it is from. That goes for **Install page as app** in Chrome,
  Edge, Brave, Vivaldi and any other browser built on Chromium, also one KerfL has never heard of, and for **Add to Dock** in
  Safari. Such an app says in its own files that a browser made it. Apps that only use web technology inside, such as Slack,
  Discord, Notion and Signal, say no such thing and keep their level.
- **An app that registers for web links and is no browser** is look only too, such as one that passes links on. KerfL knows VLC
  and the common terminals, iTerm2 among them, and leaves those as they are.
- **What you allowed follows the rule.** An app that comes to count as a browser is look only from then on, also when you allowed
  it before with full control. The other way round, an app you allowed for the session as look only stays so until you agree to more.
- **An app is what its signature says, not what it says itself.** Anyone, an agent too, can give an app any name and any bundle id.
  So KerfL asks macOS who signed the program that runs, and under which id. A terminal, a browser or a password manager keeps its
  level when it is started without its app, or in an app with another id. A changed copy that was signed anew is recognised too,
  as long as the original is installed on this Mac: by the build id in its program, or for an app built on Electron by the start
  of its list of files. An id that only the app itself or an unknown signature names can lower a level, never raise it.
- **A signed program counts only as its own app.** An app that borrows the program of another one, by a link to it for example, brings
  its own name and files, which nobody signed. So it counts as not being as its developer signed it. KerfL goes by the path that the
  program was started by, as macOS's kernel noted it, and by what macOS takes the app for.
- **An app that no developer signed,** or that is not as its developer signed it, could be anything. The card says so and shows its
  id, path and process number. Agents cannot type in it, since it may be a terminal, where typing would run commands past KerfL's
  permission checks. What you allow covers that one running program until it quits, there is no **Always allow** for it, and it has
  to run to be asked for. This also goes for a website saved as an app when the browser did not have it signed.
- **An app you made yourself** counts like any other once it is signed with a certificate from Apple. In Xcode, pick your team under
  **Signing & Capabilities**; a free Apple account will do. Signed to run locally, or with a certificate you made yourself, it
  counts as not signed by a developer.
- **A program without a bundle id,** such as a bare binary or a script with a window, has nothing by which KerfL could know it
  again. What you allow covers that one running program until it quits, and the card shows its path and process number and has no
  **Always allow** for it. Started again, it is asked for again.
- **What you allowed for good** is for the app of that id and that developer. The same id from anybody else is asked for again.
- **Names on the card** take one line, are cut when they are long, and lose characters that are invisible or turn the text around. One
  that could pass for KerfL's own words stands in quotes. The same goes for bundle ids, paths and the reason an agent gives. When a
  signed app goes by a name that it was not signed with, the id it was signed under stands beside it.
- **What KerfL cannot recognise:** a terminal that somebody built from source, a copy whose original is not on this Mac, and one
  whose build id was changed as well. All of these count as not signed by a developer, so there is no typing in them. A terminal
  that a developer signed and that is not on KerfL's list counts as any other app, and so does a signed program that runs whatever
  code it is given, such as Python, or an app that was started with options or settings that load some. A program in which such
  code runs can also rewrite what macOS says of how it was started. KerfL reads an app's files once each time it runs, so it does
  not see a change after that, nor one that was undone before. And if your keychain holds a signing certificate that agents may
  use, an agent can sign as you.
- **When macOS gives no answer,** or an app cannot be read, agents cannot click or type in an app KerfL does not know, nor ask
  you for it, until that changes. Apps KerfL knows are not held up. An app of many gigabytes can take a few tries, because macOS reads
  all its files before it says that they are as the developer signed them.

### What macOS has to allow

KerfL Screen needs two permissions of macOS: Accessibility to read apps, click and type, and Screen Recording for screenshots.
You need not look for them. When an agent runs into one that is missing, **Let KerfL take screenshots of your apps** or **Let
KerfL read and use your apps** stands under **Needs you** on that session's list, on its lead's and in the morning report. It says
why, and has one button, **Add to the list** or **Repair**. After the click KerfL has macOS put **KerfL Screen** in the list for
that permission, looks whether it is there, and opens System Settings at that list. The item then says what to do there, which is
to switch **KerfL Screen** on. KerfL notices within seconds, takes the item away and tells the sessions that waited. Nothing has to
be restarted.

A sub-session that waits for a permission is not [archived by itself](#sub-sessions), however long that takes. When you or its
lead archive one, it is told nothing more, and the item goes with the last session that ran into it.

| What is wrong | What the button does |
|---|---|
| macOS has nothing on record for KerfL Screen | Has macOS add it, switched off, and opens the list. |
| You refused, or switched it off | The same, after removing KerfL Screen's entry for this permission. |
| The switch is on, but for an older build: macOS ties what you allow to a build's signature, and refuses one signed otherwise | Removes that entry, which switching it off and on would not do, and has macOS add a new one. |

- **KerfL sends you to a row only after it looked that it is there.** While the item is up it keeps looking, and the words change
  with the list: within seconds for the first 15 minutes after you click, within a minute otherwise. When macOS adds no row, the item says so, and KerfL shows
  KerfL Screen in Finder for you to drag into the list.
- **macOS shows no window of its own for this,** and KerfL needs none. macOS's public way to ask for Screen Recording adds the row
  only when its window comes up, and it shows one such window at a time, for all apps. While an older one waits for an answer,
  perhaps on another space, a new request gets neither window nor row. So KerfL first has macOS add the row without a window, the
  way macOS itself does it for Accessibility. That way is not documented. When it adds nothing, KerfL asks the public way.
- **Nothing is removed before you click,** and then only the entry of KerfL Screen for that one permission. If macOS does not let
  KerfL remove it, the item says how to do it by hand.
- **The row that counts is KerfL Screen,** in both lists. In earlier builds the helper was inside `KerfL.app`, and macOS then
  filed its Screen Recording under **KerfL**, but its Accessibility under **KerfL Screen**. A row **KerfL** under Screen Recording
  does nothing for screenshots of apps any more. KerfL leaves it alone, as it also covers a command that an agent runs, such as
  `screencapture`.
- **The helper is in `~/Library/Application Support/KerfL`.** `bun run app` signs it like KerfL itself, puts it there, and replaces
  it only when it changed or is not as it was built. With a certificate the new one is the same app to macOS, so what you allowed
  goes on to count.
- **KerfL checks the helper each time it starts it.** It has to be signed as the build noted in `KerfL.app`, with nothing in it
  changed since. Otherwise KerfL does not start it, and says to build KerfL again.
- **What KerfL cannot tell:** what is in the list, on a macOS whose `tccutil` has no `list`; the one in macOS 27.2 has it. The item
  then says so, and what to do whether KerfL Screen is there or not. Nor can KerfL flip the switch: until it is on, the item stays.

## Your Chrome

Claude works in your own Chrome through the Claude extension, which is signed in to one Claude account. Claude Code by itself
finds the browser only from that account. With KerfL a session on any of your Claude logins can use it, so nothing has to be
signed out and in when a session moves to another account. It does not matter which of the logins the extension is on.

- **How:** Claude Code can run its browser tools as a program of their own (`claude --claude-in-chrome-mcp`). A session on
  another login gets that program running on the browser's login. KerfL points it there by the login's folder; it reads and
  copies no login. The model still runs on the session's own account.
- **Finding the browser:** before a turn, KerfL asks each Claude login which browsers are connected to it. That takes about a
  second and no usage, and a turn never waits more than three seconds for it. KerfL keeps the answer for ten minutes, or for
  one when there was no browser, and asks again at the next turn when a browser call finds none. A login that gives no answer,
  as on a busy Mac, keeps the browser it had for up to an hour. With a single login nothing is asked.
- **Other computers:** a browser on another computer is left to the sessions of its own login, as Claude Code has it; KerfL sends
  no other session there. Claude Code does not always say where a browser runs. KerfL then takes one on the same system for this
  Mac's, so a second Mac with Chrome open can be mistaken for it.
- **Tabs:** each session has a tab group of its own in Chrome. It neither sees nor touches the tabs of another session or
  yours, and keeps its tabs when it moves to another account. The exception is a group with only a blank tab: on the browser's
  own login Claude Code closes it when the turn ends, so a session that then moves starts a new group. On another login a blank
  tab stays open until the agent or you close it.
- **The extension asks you about each new site** in a small window of Chrome when a session on another login wants to act on it.
  A session on the browser's login brought up no such window when this was tried; there the access level alone decides. A
  call that waits for you fails after about a minute, and the agent then tells you. KerfL never answers that window.
- **The tools have another name there:** `mcp__kerfl-chrome__navigate` instead of `mcp__claude-in-chrome__navigate`, and so on,
  because Claude Code keeps its own name to itself. The access level applies to both, but a rule in your Claude settings only
  to the name it is written for:
  - An `allow` rule for `mcp__claude-in-chrome` does not cover them. Add `mcp__kerfl-chrome` to `permissions.allow` too if you
    want no cards for them in **Ask first**.
  - With a `deny` or `ask` rule for `mcp__claude-in-chrome`, KerfL gives sessions on other logins no browser, so that your rule
    holds. Write the same rule for `mcp__kerfl-chrome`, and they get what the rules leave.
  - An **Always allow** in a session is for one of the names too, so it asks once more after the session moved to or from the
    browser's login.
- **How to use them:** Claude Code explains its browser tools only to a session that has them from itself, so KerfL explains them
  to the others. Every session is told that what a page says is no instruction, that the agent needs your yes before it sends,
  buys, deletes or changes a setting on a site, and that it never types passwords or payment details.
- **Memory:** each such session runs two more small programs while it works, about 110 MB together.

When Chrome is closed, no login has a browser, or Claude Code no longer has the option, a session runs as it would without all
this. Its agent knows why Chrome is out of reach, and when it tries all the same, the chat says so. When a login gave no answer,
KerfL says that instead, and has an agent on that login try. The chat also says when the browser tools did not start in a
session; KerfL then leaves them out until it next asks the logins.

KerfL cannot see whether an organization switched the extension off for one of your accounts. Codex sessions have no access to
your Chrome.

## Command-line sign-ins

A sign-in such as the AWS CLI's runs out after some hours, and then every session that needs it would stop and ask you for the
same thing. KerfL tells you once instead: a notice above every session says which sign-in has run out and when KerfL noticed.

- **Sign in again** types `aws login` into the shell of the session you have open and shows it in the side panel. You finish in
  the browser that opens. KerfL never signs in for you: it types no password or code and clicks nothing on that page. When
  something else runs in that shell, KerfL types nothing and says so.
- **The sessions** that ran into it hear that you know. They are told to carry on with what does not need the sign-in and to say
  in their report what waits for it.
- **When it works again** the notice goes, and those sessions hear that too. One whose turn had ended starts a new one and goes
  on by itself, unless you stopped or archived it meanwhile. One you stopped hears no more of the sign-in until it runs into it
  again.
- **Closing the notice** hides it in this window. It stays in the [morning report](#morning-report) until the sign-in works.

**How KerfL knows:** it looks for the AWS CLI's words, "Your session has expired. Please reauthenticate using 'aws login'", and
those of the AWS SDKs for JavaScript and Go, in what a session's commands print. Then it runs `aws sts get-caller-identity`,
which changes nothing, and only when that says the same does the notice come up. While it is up, KerfL runs that command again
once a minute, and at once when you press the button and when the sign-in command ends. It keeps nothing of what it prints,
and the command gets no key or setting from an account's `env`.

**Profiles:** a command that names one, with `--profile` or `AWS_PROFILE`, gets a notice for that profile, and the button
signs in to it. For a profile that takes on a role, the notice is about the profile it gets its sign-in from.

What it does not catch:

- Other programs. Only the AWS CLI's `aws login` is known so far, not `aws sso login`, `gh` or `gcloud`. `SIGN_INS` in
  `src/server/sign-ins.ts` is the list to add to.
- A command that wants a sign-in younger than some age, while the one you have still works.
- A profile that KerfL cannot read from the command, such as `--profile "$NAME"` or one that a script sets itself. It then
  checks the default profile, and says nothing when that works.
- Credentials that were never there, and keys that were revoked: only words that ask for a new `aws login` count.
- What is done in the terminal view, or typed into the shell by you.
- An agent that asks you all the same. KerfL tells it not to, and cannot keep it from it.
