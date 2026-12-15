# HANDOFF: claude-sync on Cloudflare + usage feed for an iPhone widget

> **Status 2026-12-14 23:30: build order steps 1-8 done.** It is live at `https://sync.jagp.me` and Claude Code is switched over. Uncommitted files: resolved (restored on Jared's "yes"; the old brief was moved to `Documents\claude-sync-archive`). Open questions: answered internally, see `docs/cloudflare-questions-log.md` (Q1 usage shape, Q3 PUSH_TOKEN yes, Q4 stdio kept as fallback code, Q5 live statusline.js is canonical). Remaining: step 9 (claude.ai connector and widget, Jared) and a commit when Jared asks.

Written 2026-12-14 from a claude.ai chat (mobile, via Desktop Commander). Nothing in `src/` or `scripts/` has been changed. Read this whole file before doing anything.

## Working with Jared (read first)
- Ask ONE question per turn. Never stack questions. Batch multi-step recommendations as an itemized list.
- Ask rather than assume. Interpret instructions narrowly.
- Gitflow: branch from `develop`, never commit to `main`. Commit only when he asks.
- PowerShell scripts save output and log files to `$env:USERPROFILE\Documents` (or `$env:USERPROFILE`), never the Desktop.
- Flag token use as the session approaches each 50k, and when it passes 200k.
- No flattery. Surface blind spots and bad paths directly.

## Goal
An iPhone Home Screen widget (built with the Claude app's iphone-widget-builder) showing the 5-hour and weekly usage %, with reset times, and still working while cog (this laptop) is off or asleep.

## Decisions made (2026-12-14)
1. **Host claude-sync on Cloudflare Workers + D1 at `sync.jagp.me`.** jagp.me DNS is already on Cloudflare (`aria.ns.cloudflare.com`, `corey.ns.cloudflare.com`), `sync.jagp.me` is unused, and Jared has a Cloudflare account. `wrangler` is installed on cog; its sign-in state is unknown. `cloudflared` is not installed and is no longer needed (the quick tunnel was never run).
2. **The OAuth token never leaves cog.** cog pushes usage snapshots to the Worker. The Worker stores and serves the latest snapshot. Never copy the token to Cloudflare.
3. **Usage sources: both.**
   - Statusline payload, while a Claude Code session is open: `rate_limits.five_hour` and `rate_limits.seven_day`, each `{ used_percentage, resets_at }` (resets_at is epoch seconds). This is documented and carries no terms risk. Either window can be absent.
   - Live endpoint, otherwise: `GET https://api.anthropic.com/api/oauth/usage` with `Authorization: Bearer <Claude Code access token>` and `anthropic-beta: oauth-2025-04-20`. It returns `five_hour` and `seven_day` objects with `utilization` (0-100) and `resets_at` (ISO), plus optional per-model weekly buckets.
     - Read-only. **Never refresh the token.** Refreshing could sign Claude Code out. On 401 or an expired token, skip the run and let the snapshot go stale.
     - Throttle to every 10-15 minutes. Find the credentials file location on Windows; don't assume it (likely `~\.claude\.credentials.json`).
4. **Terms (Jared accepted this gray area).** Anthropic's Claude Code legal page (code.claude.com/docs/en/legal-and-compliance, read 2026-12-14) limits subscription OAuth to ordinary use of Claude Code and native apps. It says developers may not collect, store or intermediate Claude.ai credentials or session tokens. Using the endpoint from cog, read-only, is the gray area Jared accepted. Storing the token off cog was rejected.
5. **Widget constraints** (from the iphone-widget-builder skill's connector notes):
   - No `fetch()` and no URLs. The widget reaches data only through ONE Claude connector, found by its name in claude.ai Settings → Connectors.
   - Tools called in `load()` must be marked read-only (`annotations: { readOnlyHint: true }`). Otherwise the widget falls back to refresh-by-tap.
   - Each call has 15 s and 256 KB, and the widget refreshes at most every 30 minutes. Keep the `usage` result tiny.
6. **A new 4th tool, `usage`** (read-only, no input). It returns the latest snapshot:
   `{ five_hour: { pct, resets_at }, seven_day: { pct, resets_at }, as_of, source: "statusline" | "endpoint" }`
   - This is derived: the widget needs a read-only tool, and `register` writes. Confirm with Jared.
   - The repo's `CLAUDE.md` says to resist a 4th tool until the three are used daily. Usage so far: `register` 123 times and `log` 349 times since Oct 25; `who` once. Update that rule once Jared confirms.

## Current state (checked 2026-12-14)
- Repo: `develop` only, one commit (`65b1d3f`, Oct 24), no remote.
- **Uncommitted, awaiting Jared's decision. Ask about these first:**
  - `CLAUDE.md`, `HANDOFF.md` and `docs/decisions-log.md` are deleted from the working tree. All three are intact in HEAD.
    - The repo's CLAUDE.md is therefore missing, so this session did not load it.
  - `omnilog.md` has 3 new log lines.
  - The untracked `claude-surfaces-synchronizer-handoff (1).zip` and its unzipped folder are the original brief from before the commit. Its CLAUDE.md matches HEAD; its HANDOFF.md and decisions log are older versions.
  - Suggested handling: `git restore` the 3 files, commit the omnilog lines, and move the zip and folder out of the repo (or gitignore them). Jared has NOT approved this yet.
- Only the stdio half has ever run. `~\.claude.json` → `mcpServers.claude-sync` runs `node src\stdio.ts`.
  - The HTTP half never ran: there's no `~\.claude-sync\token`, no `bin\` folder, no autostart task, and claude-sync isn't in claude.ai's connectors.
  - Every session in the DB has the surface `claude-code`.
- DB: `~\.claude-sync\sync.db` (SQLite, WAL) holds 123 sessions, 339 entries and the audit rows. These need to move into D1.
- Statusline:
  - `~\.claude\settings.json` runs `node C:/Users/jared/.claude/statusline.js` (refreshInterval 5000). That is a standalone copy that has drifted from `Projects\claude-tui-dashboard\plugins\claude-tui-dashboard\statusline\statusline.js`.
  - Its `burnSensor` writes `~\.claude\dashboard-state\<sid>.json` samples of `{ t, five_hour_used, seven_day_used }`. They hold **no reset times**.
  - Its header says the render path is cheap and local only. Any network push must be a detached child process, like its `--ci-refresh` worker, and throttled.

## Build order (checkpoint with Jared at each step)
1. Resolve the uncommitted files (above), then `git checkout -b feature/cloudflare-worker` from `develop`.
2. Jared runs `wrangler login` (browser sign-in). Don't attempt the sign-in for him.
3. Port the server to a Worker. Keep the tool contracts for `register`, `who` and `log` identical. Add `usage` (with `readOnlyHint: true`). Add a `POST /push` route for snapshots.
   - Storage moves to D1 (sessions, entries, audit, usage_snapshots), and the DB layer is rewritten because `node:sqlite` isn't available on Workers.
   - Import the existing `sync.db` rows into D1.
4. Point the `sync.jagp.me` custom domain at the Worker.
5. Auth:
   - The MCP route keeps token-in-path (`/mcp/<SYNC_TOKEN>`) for the claude.ai connector, stored as a Worker secret.
   - `POST /push` uses a separate `PUSH_TOKEN`, so the connector URL can't write usage. (Recommended; confirm with Jared.)
6. Push from cog:
   - (a) Add a throttled, detached push to `~\.claude\statusline.js`. Push only on change, at most once a minute, including `resets_at`.
   - (b) Add a Scheduled Task that polls the endpoint every 10-15 minutes and pushes, but skips if a statusline push was fresher.
   - Logs go to `$env:USERPROFILE\Documents`.
7. Switch Claude Code to the remote server: update `~\.claude.json` `mcpServers.claude-sync` to HTTP `https://sync.jagp.me/mcp/<token>`.
   - Open question: keep stdio as an offline fallback?
   - Jared then adds the same URL as a custom connector in claude.ai, once.
8. Update the README, the `CLAUDE.md` rule and `docs/decisions-log.md`. Retire or delete `scripts/tunnel.ps1` and `autostart.ps1` only with Jared's OK.
9. The widget is built separately, in a claude.ai chat on the iPhone (iphone-widget-builder skill), once the connector works. It isn't Claude Code work.

## Open questions (ask one at a time, when relevant)
- Confirm the `usage` tool's name and output shape, and the 4th-tool exception.
- Separate `PUSH_TOKEN`: yes or no?
- Keep a local stdio fallback after the move?
- Which statusline copy is canonical: `~\.claude\statusline.js` or the repo's? The push hook should go into the one that runs, and the other should be synced.
