# claude-surfaces-synchronizer

Shared context and presence across Claude surfaces (claude.ai chat, Cowork, Claude Code).

## Start here
- Read `HANDOFF.md` first in any new session. It holds the problem statement, prior research, requirements, and the recommended architecture.
- Append to `docs/decisions-log.md` at the end of every session: what was decided, what's open, links to artifacts. One dated block per session. Never rewrite earlier entries.

## Owner
Jared Parmenter. Prefers: autonomous execution when context is sufficient; ask one clarifying question rather than assume; no stacked questions; no flattery; itemized lists for multi-step recommendations.

## Conventions
- Language: TypeScript (Node) for the MCP server unless a decision in the log says otherwise.
- Keep the first version tiny. Three tools: `register`, `who`, `log`. Resist adding a fourth until the three are used daily.
- Storage: single SQLite file at `~/.claude-sync/sync.db`. No external services in v1.
- Every tool call writes an audit row (surface, session id, timestamp, tool, summary).
- Nothing in this repo contains client data. Example payloads use fake names.

## Non-goals (v1)
- Syncing full conversation transcripts.
- Replacing Anthropic's native memory. This sits beside it.
- Multi-user / team mode.
