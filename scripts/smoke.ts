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
await client.close();

// --- http ---
const port: number = await new Promise((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
const proc = spawn(process.execPath, [join(root, 'src', 'http.ts')], { env: { ...env, SYNC_TOKEN: 'test', SYNC_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
try {
  await new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new Error('http server start timeout')), 10000);
    proc.stdout!.on('data', (d) => { if (String(d).includes('listening')) { clearTimeout(t); res(); } });
    proc.on('exit', (c) => rej(new Error('http server exited ' + c)));
  });
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(base + '/health')).status, 200);
  assert.equal((await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  console.log('http health/401 ok');

  const hc = new Client({ name: 'smoke-http', version: '0.0.0' });
  await hc.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp/test')));
  const tools = await hc.listTools();
  assert.deepEqual(tools.tools.map((t) => t.name).sort(), ['log', 'register', 'who']);
  console.log('http tools/list ok');
  await hc.close();
} finally {
  proc.kill();
}
console.log('SMOKE PASS');
process.exit(0);
