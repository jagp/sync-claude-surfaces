# Decisions log — claude-surfaces-synchronizer

Append-only. One dated block per session. Format: date · surface · what was decided · what's open · links.

## 2026-10-22 · claude.ai chat (client Project)
- Decided: the pain is real — a new chat in a Project does not see sibling chats; a document was nearly rebuilt because of it.
- Decided: no plugin can change what the claude.ai app injects; the fix is a layer beside native memory, not a replacement.
- Open: whether to build at all vs. live with the search-first + closeout stopgap.

## 2026-10-23 · claude.ai chat (same Project)
- Verified: chat ↔ cloud Cowork share one memory digest; local Cowork and Claude Code do not. (Sources in HANDOFF.md.)
- Surveyed six community tools; none tracks presence (who is / was active on a Project).
- Decided: if built, it's an MCP server with `register` / `who` / `log`, SQLite, reachable as a custom connector so web chat can use it.

## 2026-10-24 · claude.ai chat (same Project)
- Decided: move the work to Claude Code at `~/projects/claude-surfaces-synchronizer/`. No direct chat→Code transfer exists; this bundle is the handoff.
- Open: stdio-only v1 vs. HTTP from day one. Open: project identity key.
- Next: start Code in the folder, "read HANDOFF.md and propose a v1 plan."

## 2026-10-24 · Claude Code (this folder)
- Decided: build now, no further questions (Jared: "I need this functionality NOW"). Project separation need not be perfect → `project` is optional, defaults to `"default"`; Code passes the repo folder name.
- Decided: stdio and HTTP together in v1. HTTP is stateless streamable-HTTP on 127.0.0.1:8787, exposed with a Cloudflare quick tunnel (no account needed).
- Decided: auth is a secret token, sent either as `Authorization: Bearer` or as a path segment `/mcp/<token>`. The path form exists because claude.ai custom connectors may not send static headers.
- Decided: zero-build toolchain. Node 24 runs `.ts` directly and has `node:sqlite` built in, so the only dependencies are `@modelcontextprotocol/sdk` and `zod`.
- Open: quick-tunnel URLs change on reboot, so the connector must be re-added after a restart. Fix: a named Cloudflare tunnel (needs a Cloudflare login) or a VPS.
- Open: syncing Claude Code transcripts and auto-memory into the hub, so chat can read them. Still a non-goal for v1.

## 2026-12-14 · Claude Code (feature/cloudflare-worker)
- Decided: claude-sync now runs as a Cloudflare Worker plus D1 at `https://sync.jagp.me`. One tool definition sits over a `Store` interface (D1 in production, node:sqlite for the local stdio fallback). The history import landed all 124 sessions, 339 entries and 474 audit rows.
- Decided: added a 4th tool, `usage`, read-only for the iPhone widget. Usage is pushed from cog (a statusline hook plus a 10-minute poll task) to `POST /push`, which needs its own `PUSH_TOKEN`. The OAuth token never leaves cog and is never refreshed.
- Decided: snapshots are merged in a single SQL statement. Within one window the max pct wins; a later reset replaces the window; an older `as_of` gets a 409. The decisions taken without asking (Q1-Q17) are recorded in `docs/cloudflare-questions-log.md`.
- Resolved: the jagp.me zone challenged every non-browser client. Jared turned off Bot Fight Mode at 23:03. Claude Code was then switched to the remote server.
- Verified: an adversarial review loop with two fresh Opus/high reviewers per round, one doing code review and one live validation. Six rounds; round 6 passed with both reviewers. `npm test` runs 5 suites.
- Open: re-run `npm run import:d1` once the sessions opened before cutover have closed (they still write to the local `sync.db`).
- Open: Jared adds the claude.ai connector (URL in `~/.claude-sync/connector-url.txt`) and builds the widget. The work is uncommitted on `feature/cloudflare-worker` until Jared asks for a commit. Retiring `tunnel.ps1`/`autostart.ps1` needs his OK. The claude-tui-dashboard statusline copy has no push hook.
- Known nits, accepted: `as_of` can advance on a push whose windows were all ignored; a delta import can place older local rows after newer Worker rows (`log` sorts by id); the statusline throttle is shared across sessions.

## 2026-12-15 · Claude Code (feature/2026-12-15-log)
- Resolved: the commit question from 12-14. The work was committed, merged into `develop` (34f755d) and pushed to the public `jagp/sync-claude-surfaces`.
- Done: re-ran `npm run import:d1`. Local holds 124 sessions, 340 entries and 475 audit rows; D1 holds 127, 343 and 484 (it has every local row plus the remote-only writes). The local `sync.db` has had no write since 04:26Z on 12-15. Two old `src/stdio.ts` processes (started 12-14 at 14:01 and 17:44) still run under pre-cutover sessions; if those sessions write before they close, run the import again.
- Checked: the `claude-sync-usage-poll` task ran at 02:06 with result 0, and `push-state.json` holds fresh windows. No autostart entry or cloudflared process is left from the tunnel era.
- Closed: the Todoist item "claude-sync: decide on the tunnel", answered by the Worker move.
- Done (Jared: "yes delete them both"): deleted the local branches `archive/pre-scrub-develop` and `archive/pre-scrub-feature-cloudflare-worker`. They held the client name from before the scrub and were never pushed.
- Done (Jared: "yes delete them"): deleted `scripts/tunnel.ps1` and `scripts/autostart.ps1`.
- Open, queued in Todoist: the claude.ai connector and the widget (no claude.ai session has registered yet), and the push hook for the dashboard statusline.

## 2026-12-15 (later) · Claude Code (feature/2026-12-15-log-2)
- Resolved (Jared: "Yes that has been done already the AI connector"): the claude.ai connector is in place. A `claude-ai-web` session registered at 08:31Z.
- Resolved (Jared: "yes build the statusline tee"): the usage push moved out of `~/.claude/statusline.js` into `scripts/statusline-tee.ts`. That script is now `statusLine.command` and runs any renderer underneath it (`CLAUDE_SYNC_STATUSLINE`, default `~/.claude/statusline.js`). Merged in 4de7265. This overturns Q5 in `docs/cloudflare-questions-log.md`.
- Decided (Jared: "I think it has to be a new command, 'active_projects'", and "we also want a mode where active_projects could accept a surface as an argument"): a fifth tool, `active_projects`, with optional `since` and `surface` filters. It is read-only, but it writes an audit row and hides `__smoke__`. Merged in 6e00bfb and deployed to `sync.jagp.me` (version c82d5408). Live check: `tools/list` shows all five tools, and `surface: "claude-ai-web"` returns `sync-claude-surfaces`.
- Open, for Jared to decide: the D1 project list has accidental names (`Projects`, `.claude`, `default`). They come from sessions registered outside a repo folder.
- Open: the iPhone widget (Todoist "claude-sync: build the iPhone widget on the usage tool").
