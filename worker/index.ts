// claude-sync on Cloudflare Workers + D1 (served at https://sync.jagp.me).
//
// Routes:
//   GET  /health          -> "ok" (no auth; says nothing about data)
//   *    /mcp/<SYNC_TOKEN> -> MCP Streamable HTTP, stateless, JSON responses (claude.ai connector + Claude Code)
//   *    /mcp + "Authorization: Bearer <SYNC_TOKEN>" -> same
//   POST /push + "Authorization: Bearer <PUSH_TOKEN>" -> store a usage snapshot from cog (scripts/push-usage.ts)
//   anything else         -> 404 (claude.ai probes OAuth discovery paths; a clean 404 means "no OAuth, use the URL as is")
//
// Two secrets on purpose (docs/cloudflare-questions-log.md Q3): the connector URL, which is pasted into
// claude.ai, can read and write the log but cannot write usage; the push token never leaves cog.
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { buildServer } from '../src/tools.ts';
import { parseSnapshot } from '../src/store.ts';
import { d1Store, type D1Like } from './d1store.ts';

export interface Env {
  DB: D1Like;
  SYNC_TOKEN?: string;
  PUSH_TOKEN?: string;
}

const MAX_PUSH_BYTES = 4096;   // a snapshot is ~200 bytes; anything bigger is not ours

const text = (status: number, body: string) => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
const jsonResponse = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * Constant-time secret check.
 *   1. a missing/short configured secret never matches (fail closed)
 *   2. hash both sides to fixed-length digests, so length differences leak nothing
 *   3. compare every byte, accumulating differences, no early exit
 */
async function secretMatches(given: string | null | undefined, expected: string | undefined): Promise<boolean> {
  if (!expected || expected.length < 32 || given == null) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(given)), crypto.subtle.digest('SHA-256', enc.encode(expected))]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// RFC 7235: the auth scheme name is case-insensitive.
const bearer = (req: Request) => req.headers.get('authorization')?.match(/^bearer\s+(.+)$/i)?.[1].trim() ?? null;

/**
 * Read at most `limit` BYTES of the body, or null if it is larger.
 *   1. trust a Content-Length that already says "too big" (no read at all)
 *   2. otherwise stream it, counting bytes, and stop as soon as the cap is crossed (covers chunked bodies)
 */
async function readCapped(req: Request, limit: number): Promise<string | null> {
  if (Number(req.headers.get('content-length') || 0) > limit) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { all.set(c, offset); offset += c.byteLength; }
  return new TextDecoder().decode(all);
}

async function handleMcp(req: Request, env: Env): Promise<Response> {
  // Stateless server: there is no session to stream to, and the SDK would otherwise hold a GET open forever.
  if (req.method === 'GET') return new Response('method not allowed', { status: 405, headers: { allow: 'POST, DELETE' } });
  // Fresh server + transport per request: stateless mode, nothing to clean up between requests.
  const server = buildServer(d1Store(env.DB));
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(req);
}

/**
 * POST /push:
 *   1. bearer must equal PUSH_TOKEN
 *   2. body must be small JSON in the snapshot shape (src/store.ts#parseSnapshot)
 *   3. one SQL upsert merges it (src/store.ts#UPSERT_USAGE); a snapshot older than the stored one changes nothing -> 409
 *   4. reply with what is now stored, so the client can tell whether its numbers were current (scripts/push-usage.ts)
 */
async function handlePush(req: Request, env: Env): Promise<Response> {
  if (!(await secretMatches(bearer(req), env.PUSH_TOKEN))) return text(401, 'unauthorized');
  const raw = await readCapped(req, MAX_PUSH_BYTES);
  if (raw == null) return text(413, 'too large');
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return text(400, 'invalid JSON'); }
  const snap = parseSnapshot(body);
  if (typeof snap === 'string') return text(400, snap);
  const store = d1Store(env.DB);
  const changed = await store.writeUsage(snap);
  const usage = await store.getUsage();
  return changed ? jsonResponse(200, { ok: true, usage }) : jsonResponse(409, { ok: false, reason: 'older than stored snapshot', usage });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const path = new URL(req.url).pathname;
    try {
      if (path === '/health') return req.method === 'GET' ? text(200, 'ok') : text(405, 'method not allowed');

      if (path === '/push') return req.method === 'POST' ? await handlePush(req, env) : text(405, 'method not allowed');

      if (path === '/mcp' || path.startsWith('/mcp/')) {
        const rest = path.slice(5);
        // /mcp/<token> has exactly one segment, and tokens never start with '.': /mcp/.well-known[/...] is a probe -> 404
        if (rest.includes('/')) return text(404, 'not found');
        let pathToken: string | null = null;
        if (path.startsWith('/mcp/')) { try { pathToken = decodeURIComponent(rest); } catch { pathToken = null; } }
        if (pathToken?.startsWith('.')) return text(404, 'not found');   // checked after decoding, so %2Ewell-known is a probe too
        const ok = (await secretMatches(pathToken, env.SYNC_TOKEN)) || (await secretMatches(bearer(req), env.SYNC_TOKEN));
        if (!ok) return text(401, 'unauthorized');
        return await handleMcp(req, env);
      }

      return text(404, 'not found');
    } catch (err) {
      console.error('claude-sync error', (err as Error)?.message);   // message only: never log the URL (it carries the token)
      return text(500, 'internal error');
    }
  },
};
