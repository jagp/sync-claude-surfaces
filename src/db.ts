import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const SYNC_DIR = join(homedir(), '.claude-sync');
export const DB_PATH = process.env.SYNC_DB || join(SYNC_DIR, 'sync.db');

mkdirSync(dirname(DB_PATH), { recursive: true });
export const db = new DatabaseSync(DB_PATH);
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS sessions(session_id TEXT PRIMARY KEY, project TEXT, surface TEXT, hint TEXT, first_seen TEXT, last_seen TEXT);
CREATE TABLE IF NOT EXISTS entries(id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, session_id TEXT, surface TEXT, ts TEXT, entry TEXT);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, surface TEXT, session_id TEXT, tool TEXT, summary TEXT);
`);

const now = () => new Date().toISOString();
export const DEFAULT_PROJECT = 'default';

export type Session = { session_id: string; project: string; surface: string; hint: string | null; first_seen: string; last_seen: string };
export type Entry = { id: number; project: string; session_id: string | null; surface: string | null; ts: string; entry: string };

export function getSession(id: string): Session | undefined {
  return db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(id) as Session | undefined;
}

export function touch(id: string | undefined): void {
  if (id) db.prepare('UPDATE sessions SET last_seen = ? WHERE session_id = ?').run(now(), id);
}

export function registerSession(project: string, surface: string, hint?: string): Session {
  const id = randomUUID();
  const t = now();
  db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)').run(id, project, surface, hint ?? null, t, t);
  return getSession(id)!;
}

export function roster(project: string): Omit<Session, 'project'>[] {
  return db.prepare('SELECT surface, session_id, hint, first_seen, last_seen FROM sessions WHERE project = ? ORDER BY last_seen DESC').all(project) as any;
}

export function readEntries(project: string, since?: string, limit = 50): Entry[] {
  if (since) {
    return db.prepare('SELECT * FROM entries WHERE project = ? AND ts > ? ORDER BY id DESC LIMIT ?').all(project, since, limit) as any;
  }
  return db.prepare('SELECT * FROM entries WHERE project = ? ORDER BY id DESC LIMIT ?').all(project, limit) as any;
}

export function appendEntry(project: string, sessionId: string | undefined, entry: string): Entry {
  const s = sessionId ? getSession(sessionId) : undefined;
  const r = db.prepare('INSERT INTO entries(project, session_id, surface, ts, entry) VALUES (?,?,?,?,?)')
    .run(project, sessionId ?? null, s?.surface ?? null, now(), entry);
  return db.prepare('SELECT * FROM entries WHERE id = ?').get(Number(r.lastInsertRowid)) as any;
}

export function audit(tool: string, sessionId: string | undefined, surface: string | undefined, summary: string): void {
  const s = !surface && sessionId ? getSession(sessionId) : undefined;
  db.prepare('INSERT INTO audit(ts, surface, session_id, tool, summary) VALUES (?,?,?,?,?)')
    .run(now(), surface ?? s?.surface ?? null, sessionId ?? null, tool, summary.slice(0, 500));
}
