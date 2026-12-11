-- Generated from src/store.ts#SCHEMA (keep in sync; scripts/smoke-worker.ts checks the tables exist).
CREATE TABLE IF NOT EXISTS sessions(session_id TEXT PRIMARY KEY, project TEXT, surface TEXT, hint TEXT, first_seen TEXT, last_seen TEXT);
CREATE TABLE IF NOT EXISTS entries(id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, session_id TEXT, surface TEXT, ts TEXT, entry TEXT);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, surface TEXT, session_id TEXT, tool TEXT, summary TEXT);
CREATE TABLE IF NOT EXISTS usage_snapshots(id INTEGER PRIMARY KEY CHECK (id = 1), five_hour_pct REAL, five_hour_resets_at TEXT, seven_day_pct REAL, seven_day_resets_at TEXT, as_of TEXT NOT NULL, source TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS entries_project_id ON entries(project, id);
CREATE INDEX IF NOT EXISTS sessions_project_seen ON sessions(project, last_seen);
