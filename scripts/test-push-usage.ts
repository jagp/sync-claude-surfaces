// Tests scripts/push-usage.ts without touching the real profile, token, or network.
//
//   node scripts/test-push-usage.ts
//
// Setup: a sandbox USERPROFILE/HOME (fake .credentials.json + push.json), and one local HTTP server that
// plays both the Worker's /push and Anthropic's usage endpoint (via CLAUDE_SYNC_USAGE_URL).
// Every request the script makes is recorded, so the test can prove what was (and was not) sent.
//
// Cases:
//   1. poll: pushes endpoint numbers; sends the OAuth token only to the usage URL; never hits a refresh/token path
//   2. statusline: first push goes out; identical numbers from the same session are not re-sent; other session/new numbers are
//   3. poll skips right after a statusline push whose numbers the server kept
//   4. a statusline push the server overrode (stale numbers) does NOT silence the poll
//   5. expired token -> skip with no network call; 401 -> skip with no push; redirect -> refused, token not forwarded
import { createServer, type IncomingMessage } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(join(tmpdir(), 'push-usage-test-'));
mkdirSync(join(home, '.claude'), { recursive: true });
mkdirSync(join(home, '.claude-sync'), { recursive: true });
mkdirSync(join(home, 'Documents'), { recursive: true });

const OAUTH = 'fake-oauth-token-for-tests';
const PUSH = 'fake-push-token-for-tests';
const resetFive = new Date(Math.floor(Date.now() / 1000) * 1000 + 2 * 3600_000).toISOString();   // whole seconds: the statusline sends epoch seconds
const resetSeven = new Date(Math.floor(Date.now() / 1000) * 1000 + 3 * 86_400_000).toISOString();

// --- fake server state the tests steer ---
type Seen = { method: string; path: string; auth: string | undefined; body: any };
let seen: Seen[] = [];
let usageStatus = 200;                 // what the fake usage endpoint answers
let storedOverride: any = null;        // when set, /push replies as if the server holds these (newer) numbers
let stored: any = { five_hour: null, seven_day: null };   // the fake server's merged snapshot
const body = (req: IncomingMessage) => new Promise<string>((res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => res(b)); });

const server = createServer(async (req, res) => {
  const raw = await body(req);
  const parsed = raw ? JSON.parse(raw) : null;
  seen.push({ method: req.method!, path: req.url!, auth: req.headers.authorization, body: parsed });
  if (req.url === '/api/oauth/usage') {
    if (usageStatus === 302) { res.writeHead(302, { location: `http://127.0.0.1:${port}/stolen` }).end(); return; }
    res.writeHead(usageStatus, { 'content-type': 'application/json' }).end(JSON.stringify({
      five_hour: { utilization: 6, utilization_precise: 5.4, resets_at: resetFive.replace('Z', '+00:00') },
      seven_day: { utilization: 15, utilization_precise: 14.4, resets_at: resetSeven },
    }));
    return;
  }
  if (req.url === '/push') {
    // Mimic the Worker's same-window rule (src/store.ts#UPSERT_USAGE): per window, keep the max pct.
    for (const w of ['five_hour', 'seven_day']) {
      if (parsed[w]) stored[w] = stored[w] && stored[w].pct > parsed[w].pct ? stored[w] : parsed[w];
    }
    stored.as_of = parsed.as_of; stored.source = parsed.source;
    const usage = storedOverride ?? stored;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, usage }));
    return;
  }
  res.writeHead(404).end();
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const port = (server.address() as any).port;

writeFileSync(join(home, '.claude-sync', 'push.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, token: PUSH }));
const creds = (expiresAt: number) => writeFileSync(join(home, '.claude', '.credentials.json'),
  JSON.stringify({ claudeAiOauth: { accessToken: OAUTH, refreshToken: 'fake-refresh', expiresAt } }));
const credsFile = join(home, '.claude', '.credentials.json');

// Run push-usage.ts as a child (it reads os.homedir(), which honors USERPROFILE/HOME).
// Async execFile so this process's fake server keeps answering while the child runs.
const run = (...args: string[]) => new Promise<void>((resolve) => {
  import('node:child_process').then(({ execFile }) => execFile(process.execPath, [join(root, 'scripts', 'push-usage.ts'), ...args], {
    env: { ...process.env, USERPROFILE: home, HOME: home, CLAUDE_SYNC_USAGE_URL: `http://127.0.0.1:${port}/api/oauth/usage` },
  }, () => resolve()));
});
const pushes = () => seen.filter((s) => s.path === '/push');
const limits = (five: number, seven: number) => JSON.stringify({ five_hour: { used_percentage: five, resets_at: Math.floor(Date.parse(resetFive) / 1000) }, seven_day: { used_percentage: seven, resets_at: Math.floor(Date.parse(resetSeven) / 1000) } });

// 1. poll pushes endpoint numbers; token only to the usage URL; no refresh
creds(Date.now() + 3600_000);
const credsBefore = readFileSync(credsFile, 'utf8');
await run('poll');
assert.equal(pushes().length, 1, 'poll pushes once');
assert.deepEqual([pushes()[0].body.five_hour, pushes()[0].body.seven_day.pct, pushes()[0].body.source], [{ pct: 5.4, resets_at: resetFive }, 14.4, 'endpoint']);
assert.equal(pushes()[0].auth, `Bearer ${PUSH}`);
assert.ok(seen.every((s) => (s.auth === `Bearer ${OAUTH}`) === (s.path === '/api/oauth/usage')), 'OAuth token goes only to the usage URL');
assert.ok(seen.every((s) => !/token|refresh/i.test(s.path)), 'no refresh request');
assert.equal(readFileSync(credsFile, 'utf8'), credsBefore, 'credentials file untouched');
console.log('poll ok');

// 2. statusline change detection, per session
seen = [];
await run('statusline', limits(7, 15), 'sessA');
await run('statusline', limits(7, 15), 'sessA');
assert.equal(pushes().length, 1, 'same numbers, same session: not re-sent');
await run('statusline', limits(7, 15), 'sessB');
await run('statusline', limits(8, 15), 'sessA');
assert.equal(pushes().length, 3, 'another session, or new numbers, push');
assert.deepEqual(pushes()[2].body.five_hour, { pct: 8, resets_at: resetFive });
assert.equal(pushes()[2].body.source, 'statusline');
console.log('statusline change detection ok');

// 3. poll skips after a statusline push the server kept -- even though the statusline's whole percents (8/15)
//    sit below the endpoint's decimals the server already holds from case 1 (5.4 -> 8 is new, 15 vs 14.4 within 1)
seen = [];
await run('poll');
assert.equal(seen.length, 0, 'poll skipped: statusline fresher');
// ...and specifically the integer-vs-decimal case: the server keeps 14.4 for the week, statusline says 14.
writeFileSync(join(home, '.claude-sync', 'push-state.json'), '{}');
stored = { five_hour: { pct: 5.4, resets_at: resetFive }, seven_day: { pct: 14.4, resets_at: resetSeven } };
await run('statusline', limits(5, 14), 'sessC');
seen = [];
await run('poll');
assert.equal(seen.length, 0, 'integer statusline vs decimal endpoint still counts as current');

// 4. a stale statusline push (server holds newer numbers) must not silence the poll
writeFileSync(join(home, '.claude-sync', 'push-state.json'), '{}');
storedOverride = { five_hour: { pct: 50, resets_at: resetFive }, seven_day: { pct: 60, resets_at: resetSeven }, as_of: new Date().toISOString(), source: 'endpoint' };
await run('statusline', limits(1, 2), 'staleSession');
storedOverride = null;
seen = [];
await run('poll');
assert.equal(pushes().length, 1, 'poll still runs after a stale statusline push');
console.log('poll skip rules ok');

// 5. expired, 401, redirect
writeFileSync(join(home, '.claude-sync', 'push-state.json'), '{}');
seen = [];
creds(Date.now() - 1000);
await run('poll');
assert.equal(seen.length, 0, 'expired token: no network call at all');
creds(Date.now() + 3600_000);
usageStatus = 401;
await run('poll');
assert.deepEqual(seen.map((s) => s.path), ['/api/oauth/usage'], '401: no push');
seen = [];
usageStatus = 302;
await run('poll');
assert.deepEqual(seen.map((s) => s.path), ['/api/oauth/usage'], 'redirect not followed, token not forwarded');
console.log('skip on expiry/401/redirect ok');

// 6. a corrupted state file must not crash either mode
usageStatus = 200;
for (const junk of ['null', '[]', '{"sessions":5}', '{"sessions":{"S1":null,"S2":{"key":1}}}', '{"last_statusline_ms":"x"}', `{"last_statusline_ms":${9e15}}`, 'not json']) {
  writeFileSync(join(home, '.claude-sync', 'push-state.json'), junk);
  seen = [];
  await run('statusline', limits(9, 16), `junk${junk.length}`);
  assert.equal(pushes().length, 1, `statusline survives state ${junk}`);
  writeFileSync(join(home, '.claude-sync', 'push-state.json'), junk);
  seen = [];
  await run('poll');
  assert.equal(pushes().length, 1, `poll survives state ${junk}`);
}
console.log('corrupt state ok');

const logText = readFileSync(join(home, 'Documents', 'claude-sync-push.log'), 'utf8');
assert.ok(!logText.includes(OAUTH) && !logText.includes(PUSH), 'no secrets in the log');

server.close();
rmSync(home, { recursive: true, force: true });
console.log('TEST-PUSH-USAGE PASS');
