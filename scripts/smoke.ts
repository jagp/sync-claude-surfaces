import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'sync-smoke-'));
const env = { ...process.env, SYNC_DB: join(tmp, 'sync.db') } as Record<string, string>;

const parse = (r: any) => JSON.parse(r.content[0].text);
const TEST_TOKEN = 't'.repeat(40);   // src/http.ts refuses tokens under 32 characters

// --- stdio ---
const client = new Client({ name: 'smoke', version: '0.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'src', 'stdio.ts')], env }));
assert.match(client.getInstructions() ?? '', /call register/);

const reg = parse(await client.callTool({ name: 'register', arguments: { surface: 'claude-code', session_hint: 'smoke' } }));
assert.ok(reg.session_id); assert.equal(reg.project, 'default'); assert.ok(Array.isArray(reg.log));
console.log('register ok', reg.session_id);

const who = parse(await client.callTool({ name: 'who', arguments: {} }));
assert.equal(who.length, 1); assert.equal(who[0].surface, 'claude-code');
console.log('who ok');

const w = parse(await client.callTool({ name: 'log', arguments: { session_id: reg.session_id, entry: 'decided X' } }));
assert.equal(w.entry, 'decided X'); assert.equal(w.surface, 'claude-code');
console.log('log write ok');

const r = parse(await client.callTool({ name: 'log', arguments: { read: true } }));
assert.equal(r.length, 1); assert.equal(r[0].entry, 'decided X');
console.log('log read ok');

// active_projects (src/store.ts#ACTIVE_PROJECTS). This temp DB already holds project "default" (claude-code, 1 entry).
//   alpha: claude-code + claude-ai-web, one entry written last -> newest
//   beta:  claude-ai-web only
//   __smoke__: the smoke tests' scratch project -> never listed
const call = async (name: string, args: Record<string, unknown> = {}) => parse(await client.callTool({ name, arguments: args }));
const pause = () => new Promise((res) => setTimeout(res, 5));   // keep timestamps strictly increasing
await pause(); await call('register', { project: 'beta', surface: 'claude-ai-web' });
await pause(); await call('register', { project: '__smoke__', surface: 'claude-ai-web' });
await pause(); await call('register', { project: 'alpha', surface: 'claude-ai-web' });
await pause(); const alphaCode = await call('register', { project: 'alpha', surface: 'claude-code' });
await pause(); await call('log', { project: 'alpha', session_id: alphaCode.session_id, entry: 'alpha decision' });
const all = await call('active_projects');
assert.deepEqual(all.map((p: any) => p.project), ['alpha', 'beta', 'default'], 'newest first, __smoke__ hidden');
assert.deepEqual(all[0], { project: 'alpha', last_active: all[0].last_active, sessions: 2, entries: 1, surfaces: ['claude-ai-web', 'claude-code'] });
const web = await call('active_projects', { surface: 'claude-ai-web' });
assert.deepEqual(web.map((p: any) => p.project), ['alpha', 'beta'], 'surface filter: only projects that surface used');
assert.deepEqual(web[0].surfaces, ['claude-ai-web', 'claude-code'], 'counts and surfaces still describe the whole project');
assert.deepEqual((await call('active_projects', { since: all[1].last_active })).map((p: any) => p.project), ['alpha'], 'since filter');
assert.deepEqual(await call('active_projects', { surface: 'beta-surface-nobody-used' }), []);
assert.deepEqual(await call('active_projects', { since: '2999-01-01T00:00:00.000Z' }), []);
console.log('active_projects ok');
await client.close();

// --- http ---
const port: number = await new Promise((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
const proc = spawn(process.execPath, [join(root, 'src', 'http.ts')], { env: { ...env, SYNC_TOKEN: TEST_TOKEN, SYNC_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
try {
  await new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new Error('http server start timeout')), 10000);
    proc.stdout!.on('data', (d) => { if (String(d).includes('listening')) { clearTimeout(t); res(); } });
    proc.on('exit', (c) => rej(new Error('http server exited ' + c)));
  });
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(base + '/health')).status, 200);
  assert.equal((await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await fetch(base + '/mcp/%E0%A4%A', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401, 'malformed escape must not crash');
  assert.equal((await fetch(base + '/health')).status, 200, 'still alive after a malformed escape');
  console.log('http health/401 ok');

  // Fail closed: the local server must refuse to start with an empty or short token.
  // (an empty SYNC_TOKEN is not "weak": loadToken then generates a 64-hex token file, so it isn't tried here)
  for (const weak of [' '.repeat(40), 'x'.repeat(31), 'short']) {
    const tokenHome = mkdtempSync(join(tmpdir(), 'sync-smoke-tok-'));
    const bad = spawn(process.execPath, [join(root, 'src', 'http.ts')], { env: { ...env, SYNC_TOKEN: weak, SYNC_PORT: '0', USERPROFILE: tokenHome, HOME: tokenHome }, stdio: 'ignore' });
    const code = await new Promise((res) => bad.on('exit', res));
    assert.equal(code, 1, `weak token ${JSON.stringify(weak.slice(0, 3))}... must refuse to start`);
  }
  console.log('http weak-token refusal ok');

  const hc = new Client({ name: 'smoke-http', version: '0.0.0' });
  await hc.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp/' + TEST_TOKEN)));
  const tools = await hc.listTools();
  assert.deepEqual(tools.tools.map((t) => t.name).sort(), ['active_projects', 'log', 'register', 'usage', 'who']);
  console.log('http tools/list ok');
  await hc.close();
} finally {
  proc.kill();
}
console.log('SMOKE PASS');
process.exit(0);
