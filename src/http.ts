import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildServer } from './tools.ts';
import { SYNC_DIR, openNodeStore } from './db.ts';

const store = openNodeStore();   // one connection for the process; each request builds a fresh McpServer over it

const PORT = Number(process.env.SYNC_PORT || 8787);
const HOST = '127.0.0.1';

function loadToken(): string {
  if (process.env.SYNC_TOKEN) return process.env.SYNC_TOKEN;
  const f = join(SYNC_DIR, 'token');
  if (existsSync(f)) return readFileSync(f, 'utf8').trim();
  mkdirSync(SYNC_DIR, { recursive: true });
  const t = randomBytes(32).toString('hex');
  writeFileSync(f, t, { mode: 0o600 });
  return t;
}
const TOKEN = loadToken();
// Fail closed: an empty or short token (e.g. a blank token file) would let '/mcp/' match it.
if (TOKEN.trim().length < 32) { console.error('claude-sync: token must be at least 32 characters; refusing to start'); process.exit(1); }

const eq = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const httpServer = createServer(async (req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (req.method === 'GET' && path === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'); return; }
  if (path !== '/mcp' && !path.startsWith('/mcp/')) { res.writeHead(404).end('not found'); return; }

  const bearerToken = (req.headers.authorization || '').match(/^bearer\s+(.+)$/i)?.[1].trim();   // scheme is case-insensitive (RFC 7235)
  const bearerOk = !!bearerToken && eq(bearerToken, TOKEN);
  let pathToken = '';
  try { pathToken = decodeURIComponent(path.slice(5)); } catch { /* malformed escape: treat as no token, don't crash the server */ }
  const pathOk = path.startsWith('/mcp/') && eq(pathToken, TOKEN);
  if (!bearerOk && !pathOk) { res.writeHead(401, { 'content-type': 'text/plain' }).end('unauthorized'); return; }

  try {
    const server = buildServer(store);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500).end('internal error');
  }
});

httpServer.listen(PORT, HOST, () => {
  // Never print the token: tunnel.ps1 redirects this to a log file. The connector URL is in ~/.claude-sync/connector-url.txt.
  console.log(`claude-surfaces-sync listening on http://${HOST}:${PORT}/mcp/<token>`);
});
