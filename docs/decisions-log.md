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
