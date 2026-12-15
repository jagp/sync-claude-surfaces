// The five MCP tools. Pure over a Store (src/store.ts), so the local servers
// (src/stdio.ts, src/http.ts) and the Worker (worker/index.ts) share one definition.
// register/who/log are unchanged from v1; usage is the read-only widget feed;
// active_projects lists project names, so a surface can find one without knowing it in advance.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DEFAULT_PROJECT, type Store } from './store.ts';

export const INSTRUCTIONS = "On the first turn call register, then read the returned log. Before ending, call log with this session's decisions.";

const json = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v, null, 2) }] });

// Replace lone UTF-16 surrogates with U+FFFD before storing: node:sqlite and D1 encode them differently
// (1 vs 3 replacement characters on read-back), which would make the two backends disagree.
const wf = <T extends string | undefined>(s: T): T => (s === undefined ? s : (s.toWellFormed() as T));

export function buildServer(store: Store): McpServer {
  const server = new McpServer({ name: 'claude-surfaces-sync', version: '1.1.0' }, { instructions: INSTRUCTIONS });

  server.registerTool('register', {
    description: 'Register this session. Returns session_id, the project roster, and the latest 10 log entries. Call on the first turn.',
    inputSchema: {
      project: z.string().optional().describe('Project name, default "default"'),
      surface: z.string().describe('e.g. claude-code | claude-ai-web | claude-ai-mobile | cowork'),
      session_hint: z.string().optional().describe('Short human hint about this session'),
    },
  }, async (args) => {
    const [project, surface, session_hint] = [wf(args.project), wf(args.surface), wf(args.session_hint)];
    const p = project || DEFAULT_PROJECT;
    const s = await store.registerSession(p, surface, session_hint);
    await store.audit('register', s.session_id, surface, `project=${p} hint=${session_hint ?? ''}`);
    return json({ session_id: s.session_id, project: p, roster: await store.roster(p), log: await store.readEntries(p, undefined, 10) });
  });

  server.registerTool('who', {
    description: 'List sessions registered on a project, most recently active first.',
    inputSchema: { project: z.string().optional() },
  }, async (args) => {
    const p = wf(args.project) || DEFAULT_PROJECT;
    await store.audit('who', undefined, undefined, `project=${p}`);
    return json(await store.roster(p));
  });

  server.registerTool('log', {
    description: 'Shared project log. With entry (and read not true): append it. Otherwise: read entries newest first.',
    inputSchema: {
      project: z.string().optional(),
      session_id: z.string().optional(),
      entry: z.string().optional(),
      read: z.boolean().optional(),
      since: z.string().optional().describe('ISO timestamp; only entries after this'),
      limit: z.number().int().positive().optional().describe('Default 50'),
    },
  }, async (args) => {
    const [project, session_id, entry, since] = [wf(args.project), wf(args.session_id), wf(args.entry), wf(args.since)];
    const { read, limit } = args;
    const p = project || DEFAULT_PROJECT;
    await store.touch(session_id);
    if (read || !entry) {
      await store.audit('log', session_id, undefined, `read project=${p} since=${since ?? ''}`);
      return json(await store.readEntries(p, since, limit ?? 50));
    }
    const e = await store.appendEntry(p, session_id, entry);
    await store.audit('log', session_id, undefined, `write project=${p}: ${entry}`);
    return json(e);
  });

  // Project discovery (added 2026-12-15). Every other tool needs an exact project name; this one lists them.
  //   1. optional filters: since (only projects active after it), surface (only projects that surface used)
  //   2. one query does the work: src/store.ts#ACTIVE_PROJECTS
  //   3. one audit row, like register/who/log. readOnlyHint because it changes no shared data.
  server.registerTool('active_projects', {
    description: 'List projects with activity, most recent first: name, last_active (ISO UTC), session and entry counts, and the surfaces that used it. Optional since narrows to projects active after that time; optional surface narrows to projects that surface used (e.g. claude-code, claude-ai-web).',
    inputSchema: {
      since: z.string().optional().describe('ISO timestamp; only projects active after this'),
      surface: z.string().optional().describe('e.g. claude-code | claude-ai-web | claude-ai-mobile | cowork'),
    },
    annotations: { readOnlyHint: true, title: 'Active projects' },
  }, async (args) => {
    const [since, surface] = [wf(args.since), wf(args.surface)];
    await store.audit('active_projects', undefined, undefined, `since=${since ?? ''} surface=${surface ?? ''}`);
    return json(await store.activeProjects(since, surface));
  });

  // Read-only on purpose: the iPhone widget may only call tools marked readOnlyHint in load().
  // No audit row either -- the widget polls every 30 min and a read writes nothing.
  server.registerTool('usage', {
    description: 'Latest Claude plan usage: 5-hour and weekly percent used with reset times (ISO UTC), when it was measured (as_of) and from where (statusline | endpoint). Null windows mean no data yet.',
    inputSchema: {},
    annotations: { readOnlyHint: true, title: 'Claude usage' },
  }, async () => json(await store.getUsage() ?? { five_hour: null, seven_day: null, as_of: null, source: null }));

  return server;
}
