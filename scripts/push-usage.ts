// Pushes Claude plan usage from cog to the Worker's POST /push (worker/index.ts).
// The OAuth token is read locally and never sent anywhere but api.anthropic.com.
//
//   node scripts/push-usage.ts statusline '<rate_limits JSON>' [session_id]
//       Spawned detached by scripts/statusline-tee.ts, the statusline command (at most once a minute).
//       Pushes only when this session's numbers changed since its last push.
//   node scripts/push-usage.ts poll
//       Run every 10 min by the "claude-sync-usage-poll" Scheduled Task (scripts/usage-task.ps1).
//       Skips when a statusline push landed in the last 10 min, when the token is expired,
//       or on 401. Read-only: it never refreshes the token (refreshing can sign Claude Code out).
//
// Config:  %USERPROFILE%\.claude-sync\push.json  {"url": "https://sync.jagp.me", "token": "<PUSH_TOKEN>"}
// State:   %USERPROFILE%\.claude-sync\push-state.json  (throttle + change detection)
// Log:     %USERPROFILE%\Documents\claude-sync-push.log  (one line per run, no secrets)
// Test hook: CLAUDE_SYNC_USAGE_URL overrides the usage endpoint (scripts/test-push-usage.ts points it at a fake server).
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync, truncateSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { toIso, type UsageSnapshot, type UsageWindow } from '../src/store.ts';

const HOME = homedir();
const CONFIG = join(HOME, '.claude-sync', 'push.json');
const STATE = join(HOME, '.claude-sync', 'push-state.json');
const CREDS = join(HOME, '.claude', '.credentials.json');
const LOG = join(HOME, 'Documents', 'claude-sync-push.log');
// The test override may only point at this machine, so an env var can never send the OAuth token elsewhere.
const USAGE_URL = (() => {
  const override = process.env.CLAUDE_SYNC_USAGE_URL;
  if (override && /^http:\/\/127\.0\.0\.1:\d+\//.test(override)) return override;
  return 'https://api.anthropic.com/api/oauth/usage';
})();
const POLL_SKIP_MS = 10 * 60_000;          // a statusline push this recent makes a poll redundant
const SESSION_TTL_MS = 7 * 24 * 3600_000;  // forget per-session change keys after a week (a forgotten idle session re-pushes once; the server's merge makes that harmless)

type State = { last_statusline_ms?: number; sessions?: Record<string, { key: string; ms: number }> };

function log(line: string) {
  try {
    if (existsSync(LOG) && statSync(LOG).size > 512 * 1024) truncateSync(LOG, 0);   // crude rotation: the log is for "is it running", not history
    appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
  } catch { /* logging must never break a push */ }
}

// Tolerates a UTF-8 BOM (PowerShell 5.1's Set-Content -Encoding utf8 writes one); null/garbage -> fallback.
const readJson = <T>(file: string, fallback: T): T => {
  try { return (JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) ?? fallback) as T; } catch { return fallback; }
};
// State file read that survives corruption (null, arrays, wrong types): anything unexpected reads as empty.
const readState = (): State => {
  const raw = readJson<any>(STATE, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  // A future stamp (clock moved back, or junk) would silence the poll indefinitely: ignore it.
  const stamp = typeof raw.last_statusline_ms === 'number' && raw.last_statusline_ms <= Date.now() ? raw.last_statusline_ms : undefined;
  const sessions: NonNullable<State['sessions']> = {};
  if (raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)) {
    for (const [sid, v] of Object.entries<any>(raw.sessions)) {
      if (v && typeof v.key === 'string' && typeof v.ms === 'number') sessions[sid] = { key: v.key, ms: v.ms };   // drop malformed entries
    }
  }
  return { last_statusline_ms: stamp, sessions };
};

/**
 * POST the snapshot. Returns the HTTP status (0 on network error) and, on 200/409, the snapshot the
 * server now holds after its merge (worker/index.ts#handlePush).
 * redirect: 'error' -- a bearer token must never follow a redirect to another host.
 */
async function send(snap: UsageSnapshot): Promise<{ status: number; stored?: UsageSnapshot }> {
  const cfg = readJson<{ url?: string; token?: string }>(CONFIG, {});
  if (!cfg.url || !cfg.token) { log('skip: no push.json'); return { status: 0 }; }
  try {
    const r = await fetch(cfg.url.replace(/\/$/, '') + '/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify(snap),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    const body = await r.json().catch(() => null);
    return { status: r.status, stored: body?.usage ?? undefined };
  } catch (e) { log(`push error: ${(e as Error).name}`); return { status: 0 }; }
}

// True when, for every window we pushed, the server now holds (about) our pct -- i.e. our numbers were current.
//   - pct only: inside one window the server keeps the first-seen resets_at, which differs by rounding between sources
//   - within PCT_TOLERANCE: the statusline sends whole percents (14) while the endpoint sends decimals (14.4), and the
//     server keeps the max, so an exact match would almost never happen and the poll would never be skipped
//   - a stale session is off by far more than 1 point (or in an older window), so it still fails this check
const PCT_TOLERANCE = 1;
const sameWindows = (pushed: UsageSnapshot, stored?: UsageSnapshot) =>
  !!stored && (['five_hour', 'seven_day'] as const).every((k) =>
    !pushed[k] || (stored[k] != null && Math.abs(stored[k]!.pct - pushed[k]!.pct) < PCT_TOLERANCE));

const pct = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const win = (p: number | null, at: string | null): UsageWindow | null => (p == null || !at ? null : { pct: p, resets_at: at });

/**
 * statusline mode:
 *   1. map rate_limits.{five_hour,seven_day}.{used_percentage,resets_at(epoch s)} to windows
 *   2. build a change key from the numbers only (not as_of)
 *   3. if this session already pushed that exact key, stop (an idle session must not re-push old numbers)
 *   4. push; on 200/409 remember the key so it isn't re-sent
 *   5. stamp last_statusline_ms (which makes the next poll skip) only if the server kept our numbers --
 *      a stale session's push must not silence the poll that would bring fresh data
 */
async function fromStatusline(rawLimits: string | undefined, sessionId = 'unknown') {
  let rl: any = null;
  try { rl = JSON.parse(rawLimits || ''); } catch { /* handled below */ }
  if (!rl) return log('statusline: unparsable rate_limits');
  const five = win(pct(rl.five_hour?.used_percentage), toIso(rl.five_hour?.resets_at));
  const seven = win(pct(rl.seven_day?.used_percentage), toIso(rl.seven_day?.resets_at));
  if (!five && !seven) return log('statusline: no windows');
  const key = JSON.stringify([five, seven]);
  const state = readState();
  const sessions = state.sessions ?? {};
  if (sessions[sessionId]?.key === key) return;   // unchanged for this session: silent skip (runs every minute)
  const snap: UsageSnapshot = { five_hour: five, seven_day: seven, as_of: new Date().toISOString(), source: 'statusline' };
  const { status, stored } = await send(snap);
  const current = status === 200 && sameWindows(snap, stored);
  log(`statusline push ${status}${status === 200 && !current ? ' (server holds newer numbers)' : ''}`);
  if (status !== 200 && status !== 409) return;   // retry next minute on errors; 409 = a fresher one is stored, fine
  const t = Date.now();
  for (const [sid, v] of Object.entries(sessions)) if (t - v.ms > SESSION_TTL_MS) delete sessions[sid];
  sessions[sessionId] = { key, ms: t };
  // Re-read before writing so a concurrent poll's fields survive (last-writer-wins on this tiny file is acceptable).
  writeFileSync(STATE, JSON.stringify({ ...readState(), sessions, ...(current ? { last_statusline_ms: t } : {}) }));
}

/**
 * poll mode:
 *   1. skip if a statusline push is fresher than POLL_SKIP_MS
 *   2. read the access token; skip if missing or past expiresAt (never refresh)
 *   3. GET /api/oauth/usage; skip on 401/other errors
 *   4. map {utilization_precise|utilization, resets_at} and push
 */
async function poll() {
  const state = readState();
  if (state.last_statusline_ms && Date.now() - state.last_statusline_ms < POLL_SKIP_MS) return log('poll skip: statusline fresher');
  const oauth = readJson<any>(CREDS, {})?.claudeAiOauth;
  if (!oauth?.accessToken) return log('poll skip: no token');
  // expiresAt is epoch ms today; accept an ISO string too, and treat anything unreadable as "unknown" (the 401 skip still applies).
  // Numbers (or digit strings) below 1e12 are epoch seconds, above are ms; other strings are parsed as dates.
  const rawExp = oauth.expiresAt;
  const asNumber = typeof rawExp === 'number' ? rawExp : typeof rawExp === 'string' && /^\d+$/.test(rawExp) ? Number(rawExp) : NaN;
  const expiresMs = Number.isFinite(asNumber) ? (asNumber < 1e12 ? asNumber * 1000 : asNumber) : typeof rawExp === 'string' ? Date.parse(rawExp) : NaN;
  if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) return log('poll skip: token expired (not refreshing)');
  let body: any;
  try {
    const r = await fetch(USAGE_URL, {
      headers: { authorization: `Bearer ${oauth.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
      redirect: 'error',   // the OAuth token goes to this one URL and nowhere else
      signal: AbortSignal.timeout(10_000),
    });
    if (r.status !== 200) return log(`poll skip: endpoint ${r.status}`);
    body = await r.json();
  } catch (e) { return log(`poll skip: endpoint error ${(e as Error).name}`); }
  const map = (w: any) => win(pct(w?.utilization_precise) ?? pct(w?.utilization), toIso(w?.resets_at));
  const five = map(body?.five_hour), seven = map(body?.seven_day);
  if (!five && !seven) return log('poll skip: no windows in response');
  log(`poll push ${(await send({ five_hour: five, seven_day: seven, as_of: new Date().toISOString(), source: 'endpoint' })).status}`);
}

const [mode, arg, sid] = process.argv.slice(2);
if (mode === 'statusline') await fromStatusline(arg, sid);
else if (mode === 'poll') await poll();
else { console.error('usage: push-usage.ts statusline <json> [session_id] | poll'); process.exit(2); }
