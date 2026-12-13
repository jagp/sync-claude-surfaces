// Copies the local claude-sync history (~/.claude-sync/sync.db) into the remote D1 database.
// Safe to re-run: the merge is idempotent, so a second run after cutover imports only the
// delta written by sessions that were still on the local stdio server.
//
//   node scripts/import-d1.ts            -> remote D1 (wrangler d1 execute --remote)
//   node scripts/import-d1.ts --local    -> wrangler dev's local D1 (for testing)
//   SYNC_DB=<file> overrides the source database (scripts/test-import.ts uses this)
//
// Steps:
//   1. snapshot the live WAL database with VACUUM INTO (a plain file copy could tear mid-write)
//   2. upload every row into staging tables (_imp_sessions/_imp_entries/_imp_audit) in D1:
//        - every string travels as a hex literal, CAST(X'<utf-8 hex>' AS TEXT): its size is exactly 2x the bytes
//          whatever it contains, NUL and quotes need no escaping, and the SQL file can never contain words
//          wrangler reacts to (it refuses any file containing BEGIN TRANSACTION, even inside quotes)
//        - each value appears ONCE per statement. Text up to INLINE_BYTES goes inline in the row's INSERT;
//          longer text is inserted as '' and appended with `UPDATE ... SET col = col || <chunk>` statements of
//          at most CHUNK_BYTES each, so every statement stays well under D1's 100 KB limit
//   3. merge staging -> real tables in three set-based statements:
//        sessions -> upsert on session_id, keeping the later last_seen
//        entries/audit -> ids differ between DBs, so rows are matched on content + timestamp. Identical rows are
//          legal (two `who` calls in one millisecond): ROW_NUMBER() numbers the copies, and the k-th copy is
//          inserted only while D1 holds fewer than k -- re-runs add nothing, true duplicates are kept
//      then drop the staging tables
//   4. compare counts; exit 1 if D1 holds fewer rows than the local snapshot for any table
//   5. delete the temp folder (it holds a full copy of the log)
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DB_PATH } from '../src/db.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = process.argv.includes('--local') ? '--local' : '--remote';
const tmp = mkdtempSync(join(tmpdir(), 'sync-import-'));
const CHUNK_BYTES = 20_000;   // UTF-8 bytes per UPDATE; hex doubles it -> 40 KB
const INLINE_BYTES = 2_000;   // per column in the INSERT; 6 columns x 2 KB x 2 (hex) -> 24 KB

let db: DatabaseSync | undefined;
try {
  // Step 1: consistent snapshot of the live database.
  const snapshot = join(tmp, 'snapshot.db');
  const live = new DatabaseSync(DB_PATH, { readOnly: true });
  live.exec(`VACUUM INTO '${snapshot.replace(/'/g, "''")}'`);
  live.close();
  db = new DatabaseSync(snapshot, { readOnly: true });   // closed in finally, so the temp folder can be deleted on Windows

  // Step 2a: one SQL string value as a hex literal (see the header: no escaping, constant 2x size, no keywords).
  // Chunks are cut on code-point boundaries (Step 2b), so each one is valid UTF-8 on its own.
  const quoted = (text: string) => `CAST(X'${Buffer.from(text, 'utf8').toString('hex')}' AS TEXT)`;
  const lit = (v: unknown) => (v == null ? 'NULL' : typeof v === 'number' ? String(v) : quoted(String(v)));

  // Step 2b: split text into pieces of at most CHUNK_BYTES UTF-8 bytes, never inside a code point.
  const chunks = (text: string): string[] => {
    const out: string[] = [];
    let piece = '', bytes = 0;
    for (const ch of text) {
      const size = Buffer.byteLength(ch);
      if (bytes + size > CHUNK_BYTES) { out.push(piece); piece = ''; bytes = 0; }
      piece += ch; bytes += size;
    }
    out.push(piece);
    return out;
  };

  const sql: string[] = [];
  const tables = {
    sessions: ['session_id', 'project', 'surface', 'hint', 'first_seen', 'last_seen'],
    entries: ['project', 'session_id', 'surface', 'ts', 'entry'],
    audit: ['ts', 'surface', 'session_id', 'tool', 'summary'],
  } as const;

  // Step 2c: stage each table. Row n gets an INSERT (short text inline, long text as ''), then one UPDATE
  // per chunk of each long column.
  for (const [table, cols] of Object.entries(tables)) {
    const stage = `_imp_${table}`;
    sql.push(`DROP TABLE IF EXISTS ${stage};`, `CREATE TABLE ${stage}(n INTEGER PRIMARY KEY, ${cols.join(', ')});`);
    const order = table === 'sessions' ? 'first_seen' : 'id';
    let n = 0;
    for (const row of db.prepare(`SELECT ${cols.join(', ')} FROM ${table} ORDER BY ${order}`).all() as any[]) {
      n++;
      const rest: [string, string[]][] = [];
      const first = cols.map((c) => {
        const v = row[c];
        if (typeof v !== 'string' || Buffer.byteLength(v) <= INLINE_BYTES) return lit(v);
        rest.push([c, chunks(v)]);
        return quoted('');
      });
      sql.push(`INSERT INTO ${stage} VALUES (${n}, ${first.join(', ')});`);
      for (const [c, tail] of rest) for (const piece of tail) sql.push(`UPDATE ${stage} SET ${c} = ${c} || ${quoted(piece)} WHERE n = ${n};`);
    }
  }

  // Step 3: merge staging into the real tables, then drop staging.
  // (SQLite buffers an INSERT ... SELECT that reads its own target table, so the count() subqueries see
  //  the table as it was before this statement: the k-th-copy rule holds within one run.)
  sql.push(`INSERT INTO sessions(session_id, project, surface, hint, first_seen, last_seen)
  SELECT session_id, project, surface, hint, first_seen, last_seen FROM _imp_sessions WHERE true ORDER BY n
  ON CONFLICT(session_id) DO UPDATE SET last_seen = MAX(sessions.last_seen, excluded.last_seen);`);
  const mergeDedup = (table: 'entries' | 'audit', cols: readonly string[], key: string[]) => `INSERT INTO ${table}(${cols.join(', ')})
  SELECT ${cols.join(', ')} FROM (SELECT s.*, ROW_NUMBER() OVER (PARTITION BY ${key.map((k) => `s.${k}`).join(', ')} ORDER BY s.n) AS copy FROM _imp_${table} s) s
  WHERE s.copy > (SELECT count(*) FROM ${table} t WHERE ${key.map((k) => `t.${k} IS s.${k}`).join(' AND ')})
  ORDER BY s.n;`;
  sql.push(mergeDedup('entries', tables.entries, ['ts', 'entry', 'project', 'session_id']));
  sql.push(mergeDedup('audit', tables.audit, ['ts', 'tool', 'summary', 'session_id']));
  sql.push('DROP TABLE _imp_sessions;', 'DROP TABLE _imp_entries;', 'DROP TABLE _imp_audit;');

  // Run it through wrangler. shell: true lets the wrangler.cmd shim resolve on Windows, but it joins
  // arguments unquoted -- so the one argument that can contain spaces (the temp path) is quoted here.
  const file = join(tmp, 'import.sql');
  writeFileSync(file, sql.join('\n') + '\n');
  execFileSync('wrangler', ['d1', 'execute', 'claude-sync', target, '--file', `"${file}"`, '--yes'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'], shell: true });

  // Step 4: compare counts (D1 may hold more: smoke-test rows and post-cutover writes; never fewer).
  const count = (t: string) => (db.prepare(`SELECT count(*) n FROM ${t}`).get() as any).n as number;
  const remote = JSON.parse(execFileSync('wrangler', ['d1', 'execute', 'claude-sync', target, '--json', '--command',
    '"SELECT (SELECT count(*) FROM sessions) s, (SELECT count(*) FROM entries) e, (SELECT count(*) FROM audit) a"'], { cwd: root, encoding: 'utf8', shell: true }))[0].results[0];
  const local = { s: count('sessions'), e: count('entries'), a: count('audit') };
  console.log(`local  sessions=${local.s} entries=${local.e} audit=${local.a}`);
  console.log(`d1     sessions=${remote.s} entries=${remote.e} audit=${remote.a}`);
  if (remote.s < local.s || remote.e < local.e || remote.a < local.a) { console.error('IMPORT INCOMPLETE: D1 holds fewer rows than the local snapshot'); process.exitCode = 1; }
} finally {
  // Step 5: the temp folder holds a full copy of the log; don't leave it behind (close first: Windows locks open files).
  try { db?.close(); } catch { /* already closed */ }
  rmSync(tmp, { recursive: true, force: true });
}
