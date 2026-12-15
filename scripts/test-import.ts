// Tests scripts/import-d1.ts against wrangler's LOCAL D1 (never remote).
//
//   node scripts/test-import.ts
//
// 1. build a throwaway sync.db with awkward rows: quotes, newlines, unicode, NULL session/surface, a
//    session whose last_seen will later move forward
// 2. import it twice -> every row lands exactly once, byte-identical
// 3. add a row and bump last_seen locally, import again -> only the delta lands, last_seen moves forward
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { SCHEMA } from '../src/store.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dbFile = join(mkdtempSync(join(tmpdir(), 'import-test-')), 'sync.db');
const marker = `imptest${randomUUID().slice(0, 8)}`;   // tags this run's rows so the checks ignore everything else
const db = new DatabaseSync(dbFile);
for (const sql of SCHEMA) db.exec(sql);

const sid = randomUUID();
const wideSid = randomUUID();   // a row with several long, quote-heavy columns: the INSERT itself must stay small
const tricky = [`${marker} it's "quoted"`, `${marker} two\nlines; DROP TABLE entries; --`, `${marker} ünïcødé ✓ 'x'' y`,
  `${marker} wrapped the migration in BEGIN TRANSACTION / COMMIT`,   // wrangler refuses SQL files containing this phrase
  `${marker} twin`, `${marker} twin`,                                // identical rows (same ts below) must both survive
  `${marker} big ` + 'x'.repeat(300_000),                            // far over D1's 100 KB statement limit: must be chunked
  `${marker} emoji ` + '😀'.repeat(30_000) + ' begin\ttransaction ' + '漢'.repeat(30_000),
  `${marker} has \u0000 NUL \u0000`,                                // NUL would end a quoted SQL literal
  `${marker} ` + 'w\u0000 '.repeat(500) + 'BEGIN TRANSACTION '.repeat(200),   // many NULs/keywords: no expression-depth or size blow-up
  `${marker} ` + '\u0000'.repeat(30_000)];                           // NUL-only, long: chunked like any other text   // multi-byte chunk boundaries + split phrase
db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)').run(sid, marker, 'claude-code', 'h'.repeat(50_000), '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');   // long hint: chunked too
for (const [i, text] of tricky.entries()) db.prepare('INSERT INTO entries(project, session_id, surface, ts, entry) VALUES (?,?,?,?,?)')
  .run(marker, i === 2 ? null : sid, i === 2 ? null : 'claude-code', i === 5 ? '2026-01-01T00:00:04.000Z' : `2026-01-01T00:00:0${i}.000Z`, text);   // the two twins (i=4,5) share ts :04
db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)').run(wideSid, marker, "'".repeat(19_000), "'".repeat(19_000), "'".repeat(19_000), "'".repeat(19_000));
db.prepare('INSERT INTO audit(ts, surface, session_id, tool, summary) VALUES (?,?,?,?,?)').run('2026-01-01T00:00:09.000Z', null, null, 'log', `${marker} audit 'row'`);

// Local D1 query (instr instead of LIKE: no % through cmd.exe).
const d1 = (sql: string): any[] => JSON.parse(execFileSync('wrangler', ['d1', 'execute', 'claude-sync', '--local', '--json', '--command', JSON.stringify(sql)],
  { cwd: root, encoding: 'utf8', shell: true, stdio: ['ignore', 'pipe', 'ignore'] }))[0].results;
const runImport = () => execFileSync(process.execPath, [join(root, 'scripts', 'import-d1.ts'), '--local'], { cwd: root, env: { ...process.env, SYNC_DB: dbFile }, stdio: 'ignore' });
const mine = () => ({
  entries: d1(`SELECT entry, session_id, surface FROM entries WHERE project = '${marker}' ORDER BY id`),
  audit: d1(`SELECT summary FROM audit WHERE instr(summary, '${marker}') > 0`),
  session: d1(`SELECT last_seen, length(hint) AS hint_len FROM sessions WHERE session_id = '${sid}'`),
});

runImport();
runImport();
let got = mine();
assert.deepEqual(got.entries.map((e) => e.entry), tricky, 'entries land exactly once, byte-identical');
assert.deepEqual([got.entries[2].session_id, got.entries[2].surface], [null, null], 'NULLs survive');
assert.equal(got.audit.length, 1, 'audit row lands once');
assert.equal(got.session.length, 1);
assert.equal(got.session[0].hint_len, 50_000, 'long hint arrives whole');
assert.deepEqual(d1(`SELECT length(surface) s, length(hint) h, length(first_seen) f FROM sessions WHERE session_id = '${wideSid}'`)[0], { s: 19_000, h: 19_000, f: 19_000 }, 'wide row arrives whole');
console.log('import idempotent ok');

db.prepare('INSERT INTO entries(project, session_id, surface, ts, entry) VALUES (?,?,?,?,?)').run(marker, sid, 'claude-code', '2026-01-02T00:00:00.000Z', `${marker} delta`);
db.prepare('UPDATE sessions SET last_seen = ? WHERE session_id = ?').run('2026-01-02T00:00:00.000Z', sid);
runImport();
got = mine();
assert.deepEqual(got.entries.map((e) => e.entry), [...tricky, `${marker} delta`], 'only the delta is added');
assert.equal(got.session[0].last_seen, '2026-01-02T00:00:00.000Z', 'last_seen moves forward');
console.log('import delta ok');
db.close();
rmSync(dirname(dbFile), { recursive: true, force: true });
console.log('TEST-IMPORT PASS');
