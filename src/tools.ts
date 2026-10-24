import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DEFAULT_PROJECT, appendEntry, audit, readEntries, registerSession, roster, touch } from './db.ts';

export const INSTRUCTIONS = "On the first turn call register, then read the returned log. Before ending, call log with this session's decisions.";

const json = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v, null, 2) }] });

export function buildServer(): McpServer {
  const server = new McpServer({ name: 'claude-surfaces-sync', version: '1.0.0' }, { instructions: INSTRUCTIONS });

  server.registerTool('register', {
    description: 'Register this session. Returns session_id, the project roster, and the latest 10 log entries. Call on the first turn.',
    inputSchema: {
      project: z.string().optional().describe('Project name, default "default"'),
      surface: z.string().describe('e.g. claude-code | claude-ai-web | claude-ai-mobile | cowork'),
      session_hint: z.string().optional().describe('Short human hint about this session'),
    },
  }, async ({ project, surface, session_hint }) => {
    const p = project || DEFAULT_PROJECT;
    const s = registerSession(p, surface, session_hint);
    audit('register', s.session_id, surface, `project=${p} hint=${session_hint ?? ''}`);
    return json({ session_id: s.session_id, project: p, roster: roster(p), log: readEntries(p, undefined, 10) });
  });

  server.registerTool('who', {
    description: 'List sessions registered on a project, most recently active first.',
    inputSchema: { project: z.string().optional() },
  }, async ({ project }) => {
    const p = project || DEFAULT_PROJECT;
    audit('who', undefined, undefined, `project=${p}`);
    return json(roster(p));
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
  }, async ({ project, session_id, entry, read, since, limit }) => {
    const p = project || DEFAULT_PROJECT;
    touch(session_id);
    if (read || !entry) {
      audit('log', session_id, undefined, `read project=${p} since=${since ?? ''}`);
      return json(readEntries(p, since, limit ?? 50));
    }
    const e = appendEntry(p, session_id, entry);
    audit('log', session_id, undefined, `write project=${p}: ${entry}`);
    return json(e);
  });

  return server;
}
