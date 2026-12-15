# claude-sync

claude-sync is a small MCP server that gives every Claude surface you use a shared log, plus a read-only feed of your Claude plan usage. Claude Code, claude.ai on the web, the desktop and mobile apps, and Cowork all read and write the same database. A decision made in one place is then visible everywhere else.

It runs as a Cloudflare Worker with a D1 database at `https://sync.jagp.me`, so it keeps working while this PC is off. The same code also runs locally over stdio as an offline fallback.

## Tools

| Tool | What it does |
|---|---|
| `register` | Announce the current surface and project. Returns the roster and the 10 latest log entries. |
| `who` | List the sessions on a project, most recently active first. |
| `log` | Append a decision, or read the log (newest first, optional `since` and `limit`). |
| `active_projects` | Read-only (`readOnlyHint`). Lists projects, most recently active first: `{ project, last_active, sessions, entries, surfaces }`. Optional `since` (only projects active after it) and `surface` (only projects that surface used, e.g. `claude-ai-web`). The smoke tests' `__smoke__` project is never listed. |
| `usage` | Read-only (`readOnlyHint`). Returns the latest 5-hour and weekly usage: `{ five_hour: {pct, resets_at}, seven_day: {pct, resets_at}, as_of, source }`. Times are ISO UTC. A `resets_at` in the past means that window has reset since. |

## How usage gets there

The OAuth token never leaves this PC. The PC pushes snapshots to the Worker, which stores only the latest one:

- **Statusline:** `~/.claude/settings.json` sets `statusLine.command` to `node "<repo>/scripts/statusline-tee.ts"`. The tee spawns `scripts/push-usage.ts statusline` hidden, at most once a minute, then runs the real statusline (`~/.claude/statusline.js`, or the file named in `CLAUDE_SYNC_STATUSLINE`) with the same input and prints its output. A push goes out only when that session's numbers changed. Any statusline works underneath, the dashboard or not. If a tool such as `activate-dashboard` rewrites `statusLine.command`, set it back to the tee.
- **Poll:** the Scheduled Task `claude-sync-usage-poll` (`scripts/usage-task.ps1`) runs `scripts/push-usage.ts poll` hidden every 10 minutes. It reads the usage endpoint and is read-only: it never refreshes the token. It skips the run if a statusline push is fresher, if the token has expired, or on a 401.

The Worker merges each snapshot into the stored one in a single SQL statement:
- A window the push leaves out keeps its stored value.
- Within one window, the higher percentage wins.
- A window with a later reset replaces the stored one.
- A snapshot with an older `as_of` is refused (409).

The log is `%USERPROFILE%\Documents\claude-sync-push.log`.

## Files on this PC (all under `%USERPROFILE%\.claude-sync\`, user-only ACL)

| File | Holds |
|---|---|
| `token` | `SYNC_TOKEN`, the MCP secret. It is the last segment of the connector URL. |
| `connector-url.txt` | `https://sync.jagp.me/mcp/<SYNC_TOKEN>`, for the claude.ai connector. |
| `push.json` | `{url, token}`, where `token` is `PUSH_TOKEN`. Only `/push` accepts it. |
| `push-state.json` | Throttle and change-detection state for the push. |
| `sync.db` | The local stdio fallback's SQLite database. |

## Add it to claude.ai

1. Copy the URL from `%USERPROFILE%\.claude-sync\connector-url.txt`.
2. In claude.ai, open **Settings → Connectors → Add custom connector** and paste it. You do this once per account; it then works on web, desktop, mobile and Cowork.
3. Paste this into each claude.ai Project's instructions:

> On the first turn, call claude-sync `register` (surface: claude-ai) then read the returned log; before the chat ends, call `log` with decisions made in this chat.

## Development

```powershell
npm install
npm run dev:worker          # wrangler dev on http://127.0.0.1:8788 with local D1 (secrets from .dev.vars)
npm test                    # local smoke, push-usage tests, import test, Worker smoke against wrangler dev
npm run deploy              # wrangler deploy (D1 schema: wrangler d1 migrations apply claude-sync --remote)
npm run smoke:worker -- https://sync.jagp.me   # production check (needs SYNC_TOKEN/PUSH_TOKEN in env); writes no usage
npm run import:d1           # copy local sync.db into D1; idempotent, re-run any time for the delta
```

`.dev.vars` (gitignored) holds throwaway local `SYNC_TOKEN` and `PUSH_TOKEN`. Production secrets are set with `wrangler secret put`.

## Security

- The connector URL contains `SYNC_TOKEN`, so anyone with it can read and write your log. Don't share it.
- `PUSH_TOKEN` can only write usage.
- Both tokens are compared in constant time, and missing secrets fail closed.
- Worker request logging is off, because URLs carry the token.

To rotate a token:
1. Generate a new value.
2. Update the local file.
3. Run `wrangler secret put SYNC_TOKEN` (or `PUSH_TOKEN`).
4. For `SYNC_TOKEN`, also update the claude.ai connector.

## Offline fallback

`scripts\install.ps1` registers the local stdio server (`src/stdio.ts`, SQLite at `%USERPROFILE%\.claude-sync\sync.db`) with Claude Code. claude.ai reaches the server only through the Worker.
