# Switchboard

A personal coding harness: one local web app in front of several coding agents, each running in its own
vendor's CLI. One conversation can move between accounts and between vendors without copying anything by hand.

- **Same vendor, another account** (Claude A → Claude B): automatic when an account runs out of usage or is
  logged out. The same native conversation is resumed under the next account.
- **Another vendor** (Claude → Codex): only when you pick it. The new agent is given everything said since it
  last took part, and the working folder is snapshotted to `refs/switchboard/…` first when it is a git repo.

## Sub-sessions

An agent can start sub-sessions, each a full session of its own, through four tools Switchboard offers it:
`start_session`, `list_sessions`, `send_message` and `read_session`. A sub-session starts on its parent's
account, can be given its own git worktree and branch (under `~/.switchboard/worktrees`), and its reply is
sent to the parent when its turn ends. The sidebar shows the family as a tree.

A family moves between accounts together. Once any session finds an account out of usage, every other
session skips that account on its next turn. Moving a session by hand takes its idle sub-sessions on the same
account with it; ones that are mid-turn stay where they are and are named in the transcript.

## Run

```bash
bun start
```

Then open http://127.0.0.1:4455. There are no dependencies to install. `bun test` runs the unit tests.

## Accounts

The first run writes `~/.switchboard/config.json` from what it finds on the machine: `~/.claude`, any
`~/.claude-b` / `-c` / `-d` folder, and `~/.codex`. Edit it to add or reorder accounts; order is the order
accounts are tried in.

```json
{
  "port": 4455,
  "accounts": [
    { "id": "claude-a", "vendor": "claude", "label": "Claude A" },
    { "id": "claude-b", "vendor": "claude", "label": "Claude B", "configDir": "/Users/me/.claude-b" },
    { "id": "claude-key", "vendor": "claude", "label": "Claude API", "env": { "ANTHROPIC_API_KEY": "…" } }
  ]
}
```

- `configDir` selects an account login. Log in once per folder: `CLAUDE_CONFIG_DIR=~/.claude-b claude`, then
  `/login`. For Codex it is passed as `CODEX_HOME`.
- `env` is added to the CLI's environment, which is how an API key is supplied. The file is kept `0600`.

Each CLI runs with a small fixed environment plus its account's own values, so one account's key or login
never reaches another.

## How it works

| Piece | File |
|---|---|
| Turn loop and the switching rules | `src/server/engine.ts` |
| Catch-up text for an agent that missed part of the conversation | `src/server/handoff.ts` |
| Claude Code driver (`claude -p`, stream-json) | `src/server/drivers/claude.ts` |
| Codex driver (`codex exec --json`) | `src/server/drivers/codex.ts` |
| Shared transcript (SQLite in `~/.switchboard`) | `src/server/store.ts` |
| Sub-session tools (an MCP server over HTTP, one endpoint per session) | `src/server/mcp.ts` |
| HTTP and server-sent events | `src/server/index.ts` |
| UI | `src/web/` |

Switchboard keeps its own transcript of every session. Each vendor's CLI also keeps its native conversation,
and Switchboard tracks how far each one has seen. A turn sends the agent only what it has missed.

## Not built yet

- Gemini CLI and OpenCode drivers.
- Approving individual tool calls. Access is set per session: read only, edit files, or full access.
- Tool calls are shown live but not saved with the transcript.
- Diffs and a file pane.
- Removing a sub-session's worktree when it is done; that is left to you (`git worktree remove`).
- Account state (out of usage, logged out) is kept in memory and is found again after a restart.
