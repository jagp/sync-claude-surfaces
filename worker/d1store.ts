// Cloudflare D1 implementation of src/store.ts#Store. Same SQL as the local
// node:sqlite twin (src/db.ts); D1 is async and uses .bind() instead of spread args.
import { ACTIVE_PROJECTS, UPSERT_USAGE, auditSummary, now, rowToProject, rowToUsage, usageArgs, type Entry, type ProjectRow, type Session, type Store, type UsageRow } from '../src/store.ts';

// Minimal slice of the D1 binding we use (avoids a @cloudflare/workers-types dependency).
export interface D1Like {
  prepare(sql: string): { bind(...args: unknown[]): D1Stmt } & D1Stmt;
}
interface D1Stmt {
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { last_row_id: number; changes: number } }>;
}

export function d1Store(db: D1Like): Store {
  const getSession = async (id: string) =>
    (await db.prepare('SELECT * FROM sessions WHERE session_id = ?').bind(id).first<Session>()) ?? undefined;

  return {
    getSession,

    async touch(id) {
      if (id) await db.prepare('UPDATE sessions SET last_seen = ? WHERE session_id = ?').bind(now(), id).run();
    },

    async registerSession(project, surface, hint) {
      const id = crypto.randomUUID();
      const t = now();
      await db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)').bind(id, project, surface, hint ?? null, t, t).run();
      return (await getSession(id))!;
    },

    async roster(project) {
      return (await db.prepare('SELECT surface, session_id, hint, first_seen, last_seen FROM sessions WHERE project = ? ORDER BY last_seen DESC')
        .bind(project).all<Omit<Session, 'project'>>()).results;
    },

    async readEntries(project, since, limit = 50) {
      const stmt = since
        ? db.prepare('SELECT * FROM entries WHERE project = ? AND ts > ? ORDER BY id DESC LIMIT ?').bind(project, since, limit)
        : db.prepare('SELECT * FROM entries WHERE project = ? ORDER BY id DESC LIMIT ?').bind(project, limit);
      return (await stmt.all<Entry>()).results;
    },

    async appendEntry(project, sessionId, entry) {
      const s = sessionId ? await getSession(sessionId) : undefined;   // surface is copied from the session, if known
      const r = await db.prepare('INSERT INTO entries(project, session_id, surface, ts, entry) VALUES (?,?,?,?,?)')
        .bind(project, sessionId ?? null, s?.surface ?? null, now(), entry).run();
      return (await db.prepare('SELECT * FROM entries WHERE id = ?').bind(r.meta.last_row_id).first<Entry>())!;
    },

    async activeProjects(since, surface) {
      const rows = (await db.prepare(ACTIVE_PROJECTS).bind(since ?? null, surface ?? null).all<ProjectRow>()).results;   // SQL + filters: src/store.ts#ACTIVE_PROJECTS
      return rows.map(rowToProject);
    },

    async audit(tool, sessionId, surface, summary) {
      const s = !surface && sessionId ? await getSession(sessionId) : undefined;
      await db.prepare('INSERT INTO audit(ts, surface, session_id, tool, summary) VALUES (?,?,?,?,?)')
        .bind(now(), surface ?? s?.surface ?? null, sessionId ?? null, tool, auditSummary(summary)).run();
    },

    async getUsage() {
      return rowToUsage(await db.prepare('SELECT * FROM usage_snapshots WHERE id = 1').first<UsageRow>());
    },

    async writeUsage(m) {
      return (await db.prepare(UPSERT_USAGE).bind(...usageArgs(m)).run()).meta.changes > 0;   // merge + staleness rules are inside the SQL: src/store.ts#UPSERT_USAGE
    },
  };
}
