// Fail-closed tests for worker/index.ts, run in-process (no wrangler needed).
//
//   node scripts/test-worker-auth.ts
//
// The Worker's only protection against a forgotten `wrangler secret put` is the guard in
// worker/index.ts#secretMatches (missing or < 32-char secret never matches). This calls the Worker's
// fetch() directly with weak secret configurations and a DB stub that throws if anything reaches it:
// every request must be refused with 401 before the database is touched.
import assert from 'node:assert/strict';
import worker from '../worker/index.ts';

const untouchable = new Proxy({}, { get() { throw new Error('DB was reached: auth did not fail closed'); } }) as any;
const strong = 's'.repeat(64);

// Secret configurations that must make every route refuse.
const configs: Record<string, { SYNC_TOKEN?: string; PUSH_TOKEN?: string }> = {
  'both unset': {},
  'both empty': { SYNC_TOKEN: '', PUSH_TOKEN: '' },
  'both short': { SYNC_TOKEN: 'abc', PUSH_TOKEN: 'abc' },
  'both 31 chars': { SYNC_TOKEN: 'x'.repeat(31), PUSH_TOKEN: 'y'.repeat(31) },
  'literal undefined': { SYNC_TOKEN: 'undefined', PUSH_TOKEN: 'undefined' },
};

// Requests an attacker might try against each configuration: no token, empty token, the weak value itself.
const attempts = (weak: string | undefined) => {
  const candidates = ['', 'undefined', 'null', weak ?? ''];
  const reqs: Request[] = [];
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const mcpHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  for (const c of candidates) {
    reqs.push(new Request(`https://sync.test/mcp/${encodeURIComponent(c)}`, { method: 'POST', headers: mcpHeaders, body }));
    reqs.push(new Request('https://sync.test/mcp', { method: 'POST', headers: { ...mcpHeaders, authorization: `Bearer ${c}` }, body }));
    reqs.push(new Request('https://sync.test/push', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${c}` }, body: '{}' }));
  }
  reqs.push(new Request('https://sync.test/mcp/', { method: 'POST', headers: mcpHeaders, body }));
  reqs.push(new Request('https://sync.test/mcp', { method: 'POST', headers: mcpHeaders, body }));
  reqs.push(new Request('https://sync.test/push', { method: 'POST', body: '{}' }));
  return reqs;
};

for (const [name, secrets] of Object.entries(configs)) {
  for (const req of attempts(secrets.SYNC_TOKEN)) {
    const res = await worker.fetch(req, { DB: untouchable, ...secrets });
    assert.equal(res.status, 401, `${name}: ${req.method} ${new URL(req.url).pathname} with auth "${req.headers.get('authorization') ?? ''}" must be 401`);
  }
}
console.log('weak secrets fail closed ok');

// A strong SYNC_TOKEN must not open /push, and a strong PUSH_TOKEN must not open MCP (each in-process too).
const env = { DB: untouchable, SYNC_TOKEN: strong, PUSH_TOKEN: 'p'.repeat(64) };
assert.equal((await worker.fetch(new Request('https://sync.test/push', { method: 'POST', headers: { authorization: `Bearer ${strong}` }, body: '{}' }), env)).status, 401);
assert.equal((await worker.fetch(new Request(`https://sync.test/mcp/${'p'.repeat(64)}`, { method: 'POST', body: '{}' }), env)).status, 401);
assert.equal((await worker.fetch(new Request('https://sync.test/mcp', { method: 'POST', headers: { authorization: `Bearer ${'p'.repeat(64)}` }, body: '{}' }), env)).status, 401);
console.log('token separation ok');
console.log('TEST-WORKER-AUTH PASS');
