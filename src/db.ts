// Local Store backed by node:sqlite (used by src/stdio.ts and src/http.ts).
// The Worker twin lives in worker/d1store.ts; both implement src/store.ts#Store
// with the same SQL, so tool output is byte-identical across backends.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ACTIVE_PROJECTS, SCHEMA, UPSERT_USAGE, auditSummary, now, rowToProject, rowToUsage, usageArgs, type Entry, type ProjectRow, type Session, type Store, type UsageRow, type UsageSnapshot } from './store.ts';

export { DEFAULT_PROJECT } from './store.ts';
export const SYNC_DIR = join(homedir(), '.claude-sync');
export const DB_PATH = process.env.SYNC_DB || join(SYNC_DIR, 'sync.db');

/**
 * Open (or create) the SQLite file and return a Store over it.
 *   1. make sure the folder exists
 *   2. WAL mode, so readers never block the single writer
 *   3. run the shared schema (CREATE ... IF NOT EXISTS, safe on every start)
 */
export function openNodeStore(path = DB_PATH): Store {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  for (const sql of SCHEMA) db.exec(sql);

  const getSession = async (id: string) =>
    db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(id) as Session | undefined;

  return {
    getSession,

    async touch(id) {
      if (id) db.prepare('UPDATE sessions SET last_seen = ? WHERE session_id = ?').run(now(), id);
    },

    async registerSession(project, surface, hint) {
      const id = randomUUID();
      const t = now();
      db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)').run(id, project, surface, hint ?? null, t, t);
      return (await getSession(id))!;
    },

    async roster(project) {
      return db.prepare('SELECT surface, session_id, hint, first_seen, last_seen FROM sessions WHERE project = ? ORDER BY last_seen DESC').all(project) as any;
    },

    async readEntries(project, since, limit = 50) {
      if (since) return db.prepare('SELECT * FROM entries WHERE project = ? AND ts > ? ORDER BY id DESC LIMIT ?').all(project, since, limit) as Entry[];
      return db.prepare('SELECT * FROM entries WHERE project = ? ORDER BY id DESC LIMIT ?').all(project, limit) as Entry[];
    },

    async appendEntry(project, sessionId, entry) {
      const s = sessionId ? await getSession(sessionId) : undefined;   // surface is copied from the session, if known
      const r = db.prepare('INSERT INTO entries(project, session_id, surface, ts, entry) VALUES (?,?,?,?,?)')
        .run(project, sessionId ?? null, s?.surface ?? null, now(), entry);
      return db.prepare('SELECT * FROM entries WHERE id = ?').get(Number(r.lastInsertRowid)) as Entry;
    },

    async activeProjects(since, surface) {
      const rows = db.prepare(ACTIVE_PROJECTS).all(since ?? null, surface ?? null) as ProjectRow[];   // SQL + filters: src/store.ts#ACTIVE_PROJECTS
      return rows.map(rowToProject);
    },

    async audit(tool, sessionId, surface, summary) {
      const s = !surface && sessionId ? await getSession(sessionId) : undefined;
      db.prepare('INSERT INTO audit(ts, surface, session_id, tool, summary) VALUES (?,?,?,?,?)')
        .run(now(), surface ?? s?.surface ?? null, sessionId ?? null, tool, auditSummary(summary));
    },

    async getUsage() {
      return rowToUsage(db.prepare('SELECT * FROM usage_snapshots WHERE id = 1').get() as UsageRow | undefined);
    },

    async writeUsage(m: UsageSnapshot) {
      return Number(db.prepare(UPSERT_USAGE).run(...usageArgs(m)).changes) > 0;   // merge + staleness rules are inside the SQL: src/store.ts#UPSERT_USAGE
    },
  };
}
