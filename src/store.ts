// Storage contract shared by the local SQLite server (src/db.ts) and the
// Cloudflare Worker (worker/d1store.ts). tools.ts only sees this interface,
// so the tool contracts are identical on both by construction.

export const DEFAULT_PROJECT = 'default';

export type Session = { session_id: string; project: string; surface: string; hint: string | null; first_seen: string; last_seen: string };
export type Entry = { id: number; project: string; session_id: string | null; surface: string | null; ts: string; entry: string };

/** One row of active_projects: a project and how recently, how much and from where it was used. */
export type ProjectSummary = { project: string; last_active: string; sessions: number; entries: number; surfaces: string[] };

export type UsageWindow = { pct: number; resets_at: string };
export type UsageSource = 'statusline' | 'endpoint';
export type UsageSnapshot = {
  five_hour: UsageWindow | null;
  seven_day: UsageWindow | null;
  as_of: string;
  source: UsageSource;
};

export interface Store {
  getSession(id: string): Promise<Session | undefined>;
  touch(id: string | undefined): Promise<void>;
  registerSession(project: string, surface: string, hint?: string): Promise<Session>;
  roster(project: string): Promise<Omit<Session, 'project'>[]>;
  readEntries(project: string, since?: string, limit?: number): Promise<Entry[]>;
  appendEntry(project: string, sessionId: string | undefined, entry: string): Promise<Entry>;
  /** Run ACTIVE_PROJECTS (below) with [since ?? null, surface ?? null] and map rows through rowToProject. */
  activeProjects(since?: string, surface?: string): Promise<ProjectSummary[]>;
  audit(tool: string, sessionId: string | undefined, surface: string | undefined, summary: string): Promise<void>;
  getUsage(): Promise<UsageSnapshot | null>;
  /**
   * Run UPSERT_USAGE (below) with usageArgs(s). Returns true when the row changed,
   * false when the as_of guard refused the snapshot as older than the stored one.
   */
  writeUsage(s: UsageSnapshot): Promise<boolean>;
}

export const now = () => new Date().toISOString();

/** Audit summaries are capped at 500 UTF-16 units; never cut a surrogate pair in half (backends would store different bytes). */
export const auditSummary = (summary: string) => {
  const cut = summary.slice(0, 500);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
};

// Shared SQL so both backends run the same schema and queries.
export const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS sessions(session_id TEXT PRIMARY KEY, project TEXT, surface TEXT, hint TEXT, first_seen TEXT, last_seen TEXT)',
  'CREATE TABLE IF NOT EXISTS entries(id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, session_id TEXT, surface TEXT, ts TEXT, entry TEXT)',
  'CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, surface TEXT, session_id TEXT, tool TEXT, summary TEXT)',
  'CREATE TABLE IF NOT EXISTS usage_snapshots(id INTEGER PRIMARY KEY CHECK (id = 1), five_hour_pct REAL, five_hour_resets_at TEXT, seven_day_pct REAL, seven_day_resets_at TEXT, as_of TEXT NOT NULL, source TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS entries_project_id ON entries(project, id)',
  'CREATE INDEX IF NOT EXISTS sessions_project_seen ON sessions(project, last_seen)',
];

/*
 * Project list for the active_projects tool (src/tools.ts). Parameters: ?1 = since (ISO or NULL), ?2 = surface (or NULL).
 *
 *   s  = per project, from sessions: how many, the latest last_seen, and every surface that registered on it
 *   e  = per project, from entries: how many log entries, and the latest entry time
 *   p  = every project name found in either table (a project can have entries but no sessions, e.g. imported history)
 *   last_active = the later of the two latest times
 * Filters:
 *   - '__smoke__' is the smoke tests' scratch project (scripts/smoke-worker.ts#P): never listed
 *   - since:   only projects active after it
 *   - surface: only projects that surface registered a session on (after `since`, when both are given).
 *              The counts and surfaces list still describe the whole project, so the caller sees what else uses it.
 * Newest first; ties sort by name so both backends return the same order.
 */
const LAST_ACTIVE = `max(coalesce(s.last_seen, ''), coalesce(e.last_entry, ''))`;
export const ACTIVE_PROJECTS = `WITH
  s AS (SELECT project, count(*) AS sessions, max(last_seen) AS last_seen, group_concat(DISTINCT surface) AS surfaces FROM sessions GROUP BY project),
  e AS (SELECT project, count(*) AS entries, max(ts) AS last_entry FROM entries GROUP BY project),
  p AS (SELECT project FROM s UNION SELECT project FROM e)
SELECT p.project AS project, ${LAST_ACTIVE} AS last_active, coalesce(s.sessions, 0) AS sessions, coalesce(e.entries, 0) AS entries, s.surfaces AS surfaces
FROM p LEFT JOIN s ON s.project = p.project LEFT JOIN e ON e.project = p.project
WHERE p.project IS NOT NULL AND p.project <> '__smoke__'
  AND (?1 IS NULL OR ${LAST_ACTIVE} > ?1)
  AND (?2 IS NULL OR EXISTS (SELECT 1 FROM sessions x WHERE x.project = p.project AND x.surface = ?2 AND (?1 IS NULL OR x.last_seen > ?1)))
ORDER BY last_active DESC, project`;

export type ProjectRow = { project: string; last_active: string; sessions: number; entries: number; surfaces: string | null };

// group_concat hands back one comma-joined string in no fixed order: split and sort it, so both backends agree.
export const rowToProject = (r: ProjectRow): ProjectSummary => ({
  project: r.project, last_active: r.last_active, sessions: r.sessions, entries: r.entries,
  surfaces: r.surfaces ? r.surfaces.split(',').sort() : [],
});

/*
 * Usage merge, done entirely inside ONE SQL statement so concurrent pushes cannot race
 * (an earlier version merged in JS from a prior read and lost windows under concurrency).
 *
 * For each window W (five_hour, seven_day), comparing the pushed value ("new") with the row ("old"):
 *   new window absent                         -> keep old            (statusline may omit a window)
 *   no old window yet                          -> take new
 *   same window (reset times within 1 hour)    -> pct = max(old, new) (usage only grows inside a window, so a stale
 *                                                                      session re-pushing lower numbers can't win)
 *   new window resets later                    -> take new            (the window rolled over)
 *   new window resets earlier                  -> keep old            (stale data from before the rollover)
 * Then the whole row is refused if the snapshot's as_of is older than the stored as_of -> writeUsage returns false -> 409.
 * Windows reset at least 5 hours apart, so "within 1 hour" can only mean the same window reported by two
 * sources (the statusline rounds to seconds, the endpoint sends microseconds).
 * Inside ON CONFLICT DO UPDATE every usage_snapshots.* reference is the OLD row, so the order of the SETs doesn't matter.
 */
const SAME_WINDOW_DAYS = 1 / 24;
const mergeWindow = (w: 'five_hour' | 'seven_day') => {
  const [np, na, op, oa] = [`excluded.${w}_pct`, `excluded.${w}_resets_at`, `usage_snapshots.${w}_pct`, `usage_snapshots.${w}_resets_at`];
  const same = `abs(julianday(${na}) - julianday(${oa})) < ${SAME_WINDOW_DAYS}`;
  return `${w}_pct = CASE WHEN ${np} IS NULL THEN ${op} WHEN ${oa} IS NULL THEN ${np} WHEN ${same} THEN max(${np}, ${op}) WHEN ${na} > ${oa} THEN ${np} ELSE ${op} END,
  ${w}_resets_at = CASE WHEN ${np} IS NULL THEN ${oa} WHEN ${oa} IS NULL THEN ${na} WHEN ${same} THEN ${oa} WHEN ${na} > ${oa} THEN ${na} ELSE ${oa} END`;
};
export const UPSERT_USAGE = `INSERT INTO usage_snapshots(id, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, as_of, source)
  VALUES (1,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
  ${mergeWindow('five_hour')},
  ${mergeWindow('seven_day')},
  as_of = excluded.as_of, source = excluded.source
  WHERE excluded.as_of >= usage_snapshots.as_of`;   // as_of is canonical toISOString, so string order = time order
export const usageArgs = (m: UsageSnapshot) =>
  [m.five_hour?.pct ?? null, m.five_hour?.resets_at ?? null, m.seven_day?.pct ?? null, m.seven_day?.resets_at ?? null, m.as_of, m.source];

export type UsageRow = { five_hour_pct: number | null; five_hour_resets_at: string | null; seven_day_pct: number | null; seven_day_resets_at: string | null; as_of: string; source: UsageSource };

export function rowToUsage(r: UsageRow | null | undefined): UsageSnapshot | null {
  if (!r) return null;
  const w = (pct: number | null, at: string | null): UsageWindow | null => (pct == null || at == null ? null : { pct, resets_at: at });
  return { five_hour: w(r.five_hour_pct, r.five_hour_resets_at), seven_day: w(r.seven_day_pct, r.seven_day_resets_at), as_of: r.as_of, source: r.source };
}

// --- input normalization (shared by /push validation and scripts/push-usage.ts) ---

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const EPOCH_S_MIN = 1e9, EPOCH_S_MAX = 1e10;   // 2001 .. 2286: anything else is not a reset time in seconds

/**
 * Canonical ISO-8601 UTC (ms precision) or null.
 *   - numbers: epoch SECONDS only (what the statusline sends), within EPOCH_S_MIN..MAX
 *   - strings: full ISO with seconds and an explicit zone; impossible calendar dates (Feb 30) are refused
 *     instead of silently rolling over; sub-millisecond digits (the endpoint sends microseconds) are trimmed
 */
export function toIso(v: unknown): string | null {
  if (typeof v === 'number') {
    return Number.isFinite(v) && v >= EPOCH_S_MIN && v < EPOCH_S_MAX ? new Date(v * 1000).toISOString() : null;
  }
  if (typeof v !== 'string') return null;
  const m = v.match(ISO_RE);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return null;
  const d = new Date(v.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const DAY_MS = 86_400_000;   // (MAX_AHEAD_MS below depends on this)
const MAX_PCT = 200;   // documented range is 0-100; headroom so a real over-limit reading isn't rejected

// How far ahead a reset may lie, per window: a 5-hour window can't reset days from now, and one bad
// far-future reading would otherwise pin the window (the merge ignores every later push with an earlier reset).
const MAX_AHEAD_MS = { five_hour: 6 * 3600_000, seven_day: 8 * DAY_MS } as const;

/** One window: exactly {pct, resets_at}, pct in 0..MAX_PCT, reset time from 8 days ago up to MAX_AHEAD_MS[kind] ahead. */
function parseWindow(v: unknown, nowMs: number, kind: keyof typeof MAX_AHEAD_MS): UsageWindow | null | 'invalid' {
  if (v == null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return 'invalid';
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== 'pct' && k !== 'resets_at')) return 'invalid';
  const at = toIso(o.resets_at);
  if (typeof o.pct !== 'number' || !Number.isFinite(o.pct) || o.pct < 0 || o.pct > MAX_PCT || !at) return 'invalid';
  const offset = Date.parse(at) - nowMs;
  if (offset < -8 * DAY_MS || offset > MAX_AHEAD_MS[kind]) return 'invalid';
  return { pct: Math.round(o.pct * 10) / 10, resets_at: at };
}

/**
 * Validate an untrusted /push body. Returns the snapshot or an error string.
 *   1. a plain object with only five_hour / seven_day / as_of / source
 *   2. each window null or a valid window (parseWindow); at least one present
 *   3. as_of an ISO string, not more than 5 minutes in the future
 *   4. source one of the two known producers
 */
export function parseSnapshot(body: unknown, nowMs = Date.now()): UsageSnapshot | string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'body must be a JSON object';
  const o = body as Record<string, unknown>;
  const allowed = new Set(['five_hour', 'seven_day', 'as_of', 'source']);
  for (const k of Object.keys(o)) if (!allowed.has(k)) return `unknown field: ${k}`;
  const windowError = `must be null or exactly {pct: 0-${MAX_PCT}, resets_at: ISO or epoch seconds, at most 8 days old and 6 h (five_hour) / 8 days (seven_day) ahead}`;
  const five = parseWindow(o.five_hour, nowMs, 'five_hour');
  const seven = parseWindow(o.seven_day, nowMs, 'seven_day');
  if (five === 'invalid') return `five_hour ${windowError}`;
  if (seven === 'invalid') return `seven_day ${windowError}`;
  if (!five && !seven) return 'at least one of five_hour, seven_day is required';
  const asOf = typeof o.as_of === 'string' ? toIso(o.as_of) : null;
  if (!asOf) return 'as_of must be an ISO timestamp string';
  if (Date.parse(asOf) > nowMs + 5 * 60_000) return 'as_of is in the future';
  if (Date.parse(asOf) < nowMs - 8 * DAY_MS) return 'as_of is more than 8 days old';
  if (o.source !== 'statusline' && o.source !== 'endpoint') return 'source must be "statusline" or "endpoint"';
  return { five_hour: five, seven_day: seven, as_of: asOf, source: o.source };
}
