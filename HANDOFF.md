# HANDOFF — from a claude.ai client Project, 2026-10-22 → 10-24

## Why this project exists
A new chat inside a claude.ai Project does not see the other chats in that Project. It gets: project instructions, project knowledge files, and a distilled memory digest. Past chats are reachable only by explicit search, and only when the model decides to search. In practice, decisions made at 2am in one chat were invisible at 8am in the next, and a client-facing document nearly got rebuilt from scratch.

Goal: every Claude surface that opens a Project should (a) register itself, (b) see which other surfaces/sessions are or were active on it, and (c) read and write one shared decisions log — without copying transcripts around.

## What Anthropic shares natively (verified 2026-10-23)
| Surface pair | Shared memory? | Shared transcripts? |
|---|---|---|
| claude.ai chat ↔ claude.ai chat (same Project) | yes (digest) | no (search only) |
| claude.ai chat ↔ Cowork **cloud** | yes (same digest) | no |
| claude.ai chat ↔ Cowork **local** | no | no |
| anything ↔ Claude Code | no (Code uses CLAUDE.md + machine-local auto-memory) | no |

Sources:
- support.claude.com/en/articles/11817273 (memory across chat and Cowork; cloud-only caveat)
- claude.com/docs/cowork/guide/projects (Cowork project ≠ claude.ai Project; link, don't merge)
- github.com/anthropics/claude-code/issues/30675 (open feature request for shared context Code/chat/Cowork)
- github.com/anthropics/claude-code/issues/25833 and /55842 (related requests)

A claude.ai Project's memory files carry a `sources:` header listing which surfaces wrote to them (e.g. `[cowork, chat]`). That header is the only native presence signal that exists today.

## Prior art (none does presence tracking)
| Tool | What it is | Surfaces | Notes |
|---|---|---|---|
| claude-memory-bridge (PyPI, LewenW) | MCP; shared namespaces over native `~/.claude/projects/*/memory` | Code, Cowork | Cowork loads tools but not server instructions → must be prompted by name |
| acheron-mcp-server | MCP; SQLite + FTS | Chat, Code, Cowork | closest architecture to the recommendation below |
| shared-memory-mcp (hina13140219-sys) | MCP; shared notebook + per-instance mailbox | multiple desktop instances / Code | closest to the "see other sessions" requirement |
| Agent Hub (2tees-cloud) | MCP; per-session mailboxes + shared KB | Chat, Cowork, Code | task hand-off between sessions |
| memory-graph (dixitvision) | file-based skill, JSON graph on disk | Cowork, Code; Chat via upload | no server; web chat can't reach disk |
| mcp-memory-keeper (npm) | MCP; context save/restore | Code only | — |

## Requirements (Jared's words, reframed)
1. Any surface that reads a Project registers: surface type, session id, start time, Project id.
2. Any surface can ask "who else is / was here" and get the roster with last-seen times.
3. One append-only decisions log per Project, readable and writable from every surface.
4. No transcript copying. Entries are short, dated, attributed to a surface+session.
5. Works from web chat, which means it has to be an MCP server reachable as a custom connector (web chat cannot touch local disk).

## Recommended architecture (v1)
- One MCP server, three tools:
  - `register(project, surface, session_hint?) → session_id`
  - `who(project) → [{surface, session_id, first_seen, last_seen}]`
  - `log(project, session_id, entry)` and `log(project, read: true, since?)`
- SQLite at `~/.claude-sync/sync.db`, tables: `sessions`, `entries`.
- Exposed two ways: stdio for Code/local Cowork; HTTP(S) with a bearer token for claude.ai custom connector (needs a public URL — Cloudflare tunnel or a $5 VPS).
- Every claude.ai Project gets one instruction line: "On the first turn, call `register` then `who` then `log(read)`; on the last turn, call `log` with this session's decisions." Same line in CLAUDE.md for Code.

## Open questions (decide in the log, not here)
- stdio-only first and skip web chat until the local loop works? (recommended: yes)
- Project identity key: claude.ai Project id vs. a human slug you set once.
- Whether `/closeout` (a claude.ai skill that appends to project memory) is worth building as a stopgap while this is in progress.

## The cheap stopgap already recommended
1. Project-instruction line: search past chats in this Project at the start of every chat.
2. A `/closeout` skill that appends decisions and artifact links to a decisions log in project memory.
Both work today, no server. Build the server when the stopgap's limits actually bite.
