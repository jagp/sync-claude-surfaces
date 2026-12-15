# claude-surfaces-synchronizer

Shared context and presence across Claude surfaces (claude.ai chat, Cowork, Claude Code).

## Start here
- Read `HANDOFF.md` first in any new session. It holds the problem statement, prior research, requirements, and the recommended architecture.
- Append to `docs/decisions-log.md` at the end of every session: what was decided, what's open, links to artifacts. One dated block per session. Never rewrite earlier entries.

## Owner
Jared Parmenter. Prefers: autonomous execution when context is sufficient; ask one clarifying question rather than assume; no stacked questions; no flattery; itemized lists for multi-step recommendations.

## Conventions
- Language: TypeScript (Node) for the MCP server unless a decision in the log says otherwise.
- Keep it tiny. Three log tools (`register`, `who`, `log`) plus the read-only `usage` feed for the iPhone widget (added 2026-12-14, see `docs/cloudflare-questions-log.md` Q1-Q2), and `active_projects` for project discovery (added 2026-12-15 by Jared's decision, so surfaces such as claude.ai can find a project name at any time). Resist a sixth.
- One tool definition (`src/tools.ts`) over the `Store` interface (`src/store.ts`); backends are D1 (`worker/d1store.ts`, production at `https://sync.jagp.me`) and node:sqlite (`src/db.ts`, local stdio fallback). Shared SQL lives in `src/store.ts`.
- The Claude Code OAuth token never leaves cog: cog pushes usage to `/push`; the token is read-only, never refreshed.
- Run `npm test` (needs `npm run dev:worker` running) before calling any change done.
- Every register/who/log/active_projects call writes an audit row (surface, session id, timestamp, tool, summary). `usage` is read-only and writes nothing.
- Nothing in this repo contains client data. Example payloads use fake names.

## Non-goals (v1)
- Syncing full conversation transcripts.
- Replacing Anthropic's native memory. This sits beside it.
- Multi-user / team mode.
