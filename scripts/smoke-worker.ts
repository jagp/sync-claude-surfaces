// End-to-end check of the Worker (worker/index.ts), local or deployed.
//
//   node scripts/smoke-worker.ts <base-url>
//     tokens come from env SYNC_TOKEN / PUSH_TOKEN, else from .dev.vars (local dev)
//     e.g. base-url = http://127.0.0.1:8788 (wrangler dev) or https://sync.jagp.me
//
// What it proves, in order:
//   1. routing + auth: health, 401s for missing/wrong tokens, 404 for unknown and OAuth-discovery paths
//   2. contract parity: the Worker's tools/list is identical to the local stdio server's
//   3. register/who/log behave as in v1 (written under project "__smoke__" so real projects stay clean)
//   3b. (local) audit rows, last_seen touch, and that usage writes nothing
//   4. usage: readOnlyHint, /push auth + validation everywhere; merge, staleness 409 and concurrency only
//      against wrangler dev, so a production run never writes fake numbers into the live snapshot
// Ends by printing SMOKE-WORKER PASS; any failure throws.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const base = (process.argv[2] || 'http://127.0.0.1:8788').replace(/\/$/, '');

// Tokens: env first, then .dev.vars (KEY=value lines).
const devVars: Record<string, string> = {};
const devFile = join(root, '.dev.vars');
if (existsSync(devFile)) for (const line of readFileSync(devFile, 'utf8').split(/\r?\n/)) { const m = line.match(/^(\w+)=(.*)$/); if (m) devVars[m[1]] = m[2].trim(); }
const SYNC = process.env.SYNC_TOKEN || devVars.SYNC_TOKEN;
const PUSH = process.env.PUSH_TOKEN || devVars.PUSH_TOKEN;
assert.ok(SYNC && PUSH, 'SYNC_TOKEN and PUSH_TOKEN needed');

const parse = (r: any) => JSON.parse(r.content[0].text);
const isLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(base);
// Run SQL on wrangler dev's local D1 (same .wrangler/state). Local runs only.
const d1 = (sql: string): any[] => JSON.parse(execFileSync('wrangler', ['d1', 'execute', 'claude-sync', '--local', '--json', '--command', JSON.stringify(sql)],
  { cwd: root, encoding: 'utf8', shell: true, stdio: ['ignore', 'pipe', 'ignore'] }))[0].results;
const status = async (path: string, init: RequestInit = {}) => (await fetch(base + path, init)).status;
const push = (body: unknown, token = PUSH) => fetch(base + '/push', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body),
});
const mcpInit = { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) };

// --- 1. routing + auth ---
assert.equal(await status('/health'), 200);
assert.equal(await status('/mcp', mcpInit), 401, 'no token');
assert.equal(await status('/mcp/wrong-token', mcpInit), 401, 'wrong path token');
assert.equal(await status('/mcp/' + PUSH, mcpInit), 401, 'push token must not open MCP');
assert.equal(await status('/mcp', { ...mcpInit, headers: { ...mcpInit.headers, authorization: 'Bearer nope' } }), 401, 'wrong bearer');
assert.equal(await status('/mcp/%E0%A4%A', mcpInit), 401, 'malformed escape');
assert.equal(await status(`/mcp/${SYNC}`, { headers: { accept: 'text/event-stream' } }), 405, 'GET on stateless MCP');
assert.equal(await status(`/mcp/${SYNC}/x`, mcpInit), 404, 'extra path segment');
assert.equal(await status('/mcp', { ...mcpInit, headers: { ...mcpInit.headers, authorization: `bearer ${SYNC}` } }), 200, 'bearer scheme is case-insensitive');
for (const p of ['/', '/mcp/.well-known', '/mcp/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', '/register', '/mcp-x']) assert.equal(await status(p), 404, p);
console.log('routing/auth ok');

// --- 2. contract parity with stdio ---
const remote = new Client({ name: 'smoke-worker', version: '0.0.0' });
await remote.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${SYNC}`)));
const tmp = mkdtempSync(join(tmpdir(), 'sync-smoke-w-'));
const local = new Client({ name: 'smoke-local', version: '0.0.0' });
await local.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'src', 'stdio.ts')], env: { ...process.env, SYNC_DB: join(tmp, 'sync.db') } as Record<string, string> }));
const sortTools = (t: any[]) => [...t].sort((a, b) => a.name.localeCompare(b.name));
const remoteTools = sortTools((await remote.listTools()).tools);
assert.deepEqual(remoteTools, sortTools((await local.listTools()).tools), 'tools/list differs between Worker and stdio');
assert.equal(remote.getInstructions(), local.getInstructions());
await local.close();
assert.deepEqual(remoteTools.map((t) => t.name), ['active_projects', 'log', 'register', 'usage', 'who']);
assert.equal(remoteTools.find((t) => t.name === 'usage')!.annotations?.readOnlyHint, true);
assert.equal(remoteTools.find((t) => t.name === 'active_projects')!.annotations?.readOnlyHint, true);
console.log('contract parity ok');

// --- 3. register / who / log ---
const P = '__smoke__';
const reg = parse(await remote.callTool({ name: 'register', arguments: { project: P, surface: 'smoke', session_hint: 'smoke-worker' } }));
assert.ok(reg.session_id); assert.equal(reg.project, P); assert.ok(Array.isArray(reg.roster) && Array.isArray(reg.log));
const who = parse(await remote.callTool({ name: 'who', arguments: { project: P } }));
assert.equal(who[0].session_id, reg.session_id);
const stamp = `smoke ${new Date().toISOString()}`;
const w = parse(await remote.callTool({ name: 'log', arguments: { project: P, session_id: reg.session_id, entry: stamp } }));
assert.equal(w.entry, stamp); assert.equal(w.surface, 'smoke'); assert.equal(w.project, P);
const r = parse(await remote.callTool({ name: 'log', arguments: { project: P, read: true, limit: 1 } }));
assert.equal(r[0].entry, stamp);
// A lone surrogate is normalized to one U+FFFD on every backend (src/tools.ts#wf), not stored as backend-specific bytes.
const lone = parse(await remote.callTool({ name: 'log', arguments: { project: P, session_id: reg.session_id, entry: 'lone \ud83d here' } }));
assert.equal(lone.entry, 'lone \ufffd here');
assert.equal(parse(await remote.callTool({ name: 'log', arguments: { project: P, read: true, limit: 1 } }))[0].entry, 'lone \ufffd here');
console.log('register/who/log ok');

// active_projects on D1 (full behaviour is tested on node:sqlite in scripts/smoke.ts; the SQL is shared).
// Read-only, so safe against production: it must answer, keep its shape, and never list the scratch project.
const projects = parse(await remote.callTool({ name: 'active_projects', arguments: {} }));
assert.ok(Array.isArray(projects) && projects.every((p: any) => typeof p.project === 'string' && Array.isArray(p.surfaces)));
assert.ok(!projects.some((p: any) => p.project === P), '__smoke__ must stay hidden');
const smokeSurface = parse(await remote.callTool({ name: 'active_projects', arguments: { surface: 'smoke' } }));
assert.ok(!smokeSurface.some((p: any) => p.project === P), 'surface filter must not reveal __smoke__ either');
if (isLocal) {
  // Local only (writes a visible project): prove D1 binds ?1/?2 the way node:sqlite does, with a real match.
  const surface = `smoke-ap-${Date.now()}`;
  await remote.callTool({ name: 'register', arguments: { project: 'smoke-ap', surface } });
  const hit = parse(await remote.callTool({ name: 'active_projects', arguments: { surface, since: stamp.slice(6) } }));
  assert.deepEqual(hit.map((p: any) => p.project), ['smoke-ap']);
  assert.ok(hit[0].surfaces.includes(surface));
}
console.log('active_projects ok');

// --- 3b. side effects (local only: reads wrangler dev's D1 directly) ---
// register writes 1 audit row, who 1, log write 1, log read 1; log calls with a session_id touch last_seen.
if (isLocal) {
  // (no % or " in this SQL: it travels through cmd.exe, which would expand %...%)
  const audits = d1(`SELECT tool FROM audit WHERE instr(summary, '${P}') > 0 ORDER BY id DESC LIMIT 6`);
  assert.deepEqual(audits.map((a: any) => a.tool).reverse(), ['register', 'who', 'log', 'log', 'log', 'log'], 'one audit row per tool call');
  const seen = d1(`SELECT first_seen, last_seen FROM sessions WHERE session_id = '${reg.session_id}'`)[0];
  assert.ok(seen.last_seen > seen.first_seen, 'log with session_id must touch last_seen');
  const before = d1('SELECT (SELECT count(*) FROM audit) a, (SELECT count(*) FROM entries) e, (SELECT count(*) FROM sessions) s')[0];
  for (let i = 0; i < 3; i++) await remote.callTool({ name: 'usage', arguments: {} });
  assert.deepEqual(d1('SELECT (SELECT count(*) FROM audit) a, (SELECT count(*) FROM entries) e, (SELECT count(*) FROM sessions) s')[0], before, 'usage must write nothing');
  console.log('side effects ok');
}

// --- 4. usage + /push ---
// Auth and validation only ever answer 401/400/405/413 and store nothing, so they run everywhere.
const nowIso = new Date().toISOString();
const inAnHour = new Date(Date.now() + 3600_000).toISOString();
const good = { five_hour: { pct: 1, resets_at: inAnHour }, as_of: nowIso, source: 'endpoint' };
assert.equal((await push(good, '')).status, 401, 'push without token');
assert.equal((await push(good, SYNC)).status, 401, 'connector token must not push');
assert.equal(await status('/push'), 405);
for (const bad of ['not json', [], null, { as_of: nowIso, source: 'endpoint' },
  { ...good, five_hour: { pct: 'x', resets_at: inAnHour } }, { ...good, five_hour: { pct: -1, resets_at: inAnHour } }, { ...good, five_hour: { pct: 201, resets_at: inAnHour } },
  { ...good, five_hour: { pct: 1, resets_at: inAnHour, foo: 1 } },                       // nested unknown field
  { ...good, five_hour: { pct: 1, resets_at: 8.64e15 } }, { ...good, five_hour: { pct: 1, resets_at: 1 } },   // epoch out of range
  { ...good, five_hour: { pct: 1, resets_at: Date.now() + 3600_000 } },                  // epoch MILLISECONDS
  { ...good, five_hour: { pct: 1, resets_at: '2026-02-30T00:00:00Z' } },                 // impossible date
  { ...good, five_hour: { pct: 1, resets_at: new Date(Date.now() + 7 * 3600_000).toISOString() } },     // 5-hour window > 6 h ahead
  { ...good, five_hour: null, seven_day: { pct: 1, resets_at: new Date(Date.now() + 9 * 86_400_000).toISOString() } },   // > 8 days ahead
  { ...good, as_of: new Date(Date.now() - 9 * 86_400_000).toISOString() },                                   // as_of too old
  { ...good, as_of: '0000-01-01T00:00:00Z' },
  { ...good, source: 'evil' }, { ...good, as_of: 'yesterday' }, { ...good, as_of: Date.now() }, { ...good, extra: 1 },
  { ...good, as_of: new Date(Date.now() + 3600_000).toISOString() }]) {
  assert.equal((await push(bad)).status, 400, `should reject ${JSON.stringify(bad)}`);
}
assert.equal((await push('{"pad":"' + 'x'.repeat(5000) + '"}')).status, 413, 'oversized');
assert.equal((await push('{"pad":"' + 'é'.repeat(2100) + '"}')).status, 413, 'limit counts bytes, not characters');
console.log('push auth/validation ok');

// The rest writes the live snapshot, so it runs only against wrangler dev (production keeps real numbers).
if (isLocal) {
  d1('DELETE FROM usage_snapshots');
  const usage = async () => parse(await remote.callTool({ name: 'usage', arguments: {} }));
  const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();
  assert.deepEqual(await usage(), { five_hour: null, seven_day: null, as_of: null, source: null }, 'empty before any push');

  // Epoch seconds normalize to ISO; pct rounds to one decimal; the reply carries the stored snapshot.
  const epochReset = Math.floor(Date.now() / 1000) + 600;   // current 5-hour window resets in 10 min
  const resetIso = new Date(epochReset * 1000).toISOString();
  const first = await push({ five_hour: { pct: 12.34, resets_at: epochReset }, seven_day: { pct: 40, resets_at: inAnHour }, as_of: nowIso, source: 'statusline' });
  assert.equal(first.status, 200);
  const expected = { five_hour: { pct: 12.3, resets_at: resetIso }, seven_day: { pct: 40, resets_at: inAnHour }, as_of: nowIso, source: 'statusline' };
  assert.deepEqual((await first.json()).usage, expected);
  assert.deepEqual(await usage(), expected);

  // Older as_of -> 409, nothing changes.
  const older = await push({ five_hour: { pct: 99, resets_at: resetIso }, as_of: iso(-60_000), source: 'endpoint' });
  assert.equal(older.status, 409);
  assert.deepEqual(await usage(), expected);

  // Same window (reset ~same time, endpoint-style microseconds): pct only goes up; absent window is kept.
  assert.equal((await push({ five_hour: { pct: 13, resets_at: resetIso.replace('Z', '').replace(/\.\d+$/, '.000123+00:00') }, as_of: iso(1000), source: 'endpoint' })).status, 200);
  let u = await usage();
  assert.deepEqual([u.five_hour, u.seven_day.pct, u.source], [{ pct: 13, resets_at: resetIso }, 40, 'endpoint']);
  assert.equal((await push({ five_hour: { pct: 5, resets_at: resetIso }, as_of: iso(2000), source: 'statusline' })).status, 200);
  assert.equal((await usage()).five_hour.pct, 13, 'a stale lower reading inside the same window must not win');

  // Window rollover: a later reset replaces the old window even with a lower pct; an earlier reset is ignored.
  const nextReset = new Date((epochReset + 5 * 3600) * 1000).toISOString();   // the following window: 5 h later, still within the 6 h bound
  assert.equal((await push({ five_hour: { pct: 2, resets_at: nextReset }, as_of: iso(3000), source: 'endpoint' })).status, 200);
  assert.deepEqual((await usage()).five_hour, { pct: 2, resets_at: nextReset });
  assert.equal((await push({ five_hour: { pct: 50, resets_at: resetIso }, as_of: iso(4000), source: 'statusline' })).status, 200);
  assert.deepEqual((await usage()).five_hour, { pct: 2, resets_at: nextReset }, 'data from before the rollover must not win');
  console.log('usage merge ok');

  // Concurrency: 24 simultaneous pushes, out-of-order as_of, alternating windows, rising pct.
  // Whatever the interleaving: as_of ends at the newest accepted push, each window at its max pct,
  // and every 200 really changed the row (no acknowledged-but-dropped writes).
  for (let round = 0; round < 5; round++) {
    d1('DELETE FROM usage_snapshots');
    const t0 = Date.now() + 10_000 + round * 1000;
    const jobs = Array.from({ length: 24 }, (_, k) => ({ k, as_of: new Date(t0 - (k * 7919 % 24) * 10).toISOString(), win: k % 2 ? 'seven_day' : 'five_hour', pct: k + 1 }));
    const results = await Promise.all(jobs.map(async (j) => ({ ...j, status: (await push({ [j.win]: { pct: j.pct, resets_at: j.win === 'five_hour' ? resetIso : inAnHour }, as_of: j.as_of, source: 'endpoint' })).status })));
    const final = await usage();
    const accepted = results.filter((r) => r.status === 200);
    assert.ok(results.every((r) => r.status === 200 || r.status === 409), 'only 200/409');
    assert.equal(final.as_of, accepted.map((r) => r.as_of).sort().at(-1), 'as_of = newest accepted');
    for (const w of ['five_hour', 'seven_day'] as const) {
      const pcts = accepted.filter((r) => r.win === w).map((r) => r.pct);
      const best = pcts.length ? Math.max(...pcts) : undefined;   // no accepted push for this window -> it stays empty
      assert.equal(final[w]?.pct, best, `round ${round}: ${w} must hold the max accepted pct`);
    }
  }
  console.log('concurrent push ok');
  d1('DELETE FROM usage_snapshots');
}

// Bearer auth on /mcp works too (Claude Code can use a header instead of the path).
const viaBearer = new Client({ name: 'smoke-bearer', version: '0.0.0' });
await viaBearer.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${SYNC}` } } }));
assert.equal((await viaBearer.listTools()).tools.length, remoteTools.length);   // same five tools as section 2
await viaBearer.close();
await remote.close();
console.log('SMOKE-WORKER PASS');
process.exit(0);
