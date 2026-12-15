-- Add the ORIGINAL RM-dashboard domain model to the SAME D1 as TTN events.
-- Additive migration only; never drops the existing pilot telemetry.
CREATE TABLE IF NOT EXISTS projects (
  project_number TEXT PRIMARY KEY,
  project TEXT NOT NULL UNIQUE COLLATE NOCASE,
  plaats TEXT NOT NULL,
  lat REAL NOT NULL CHECK(lat BETWEEN -90 AND 90),
  lon REAL NOT NULL CHECK(lon BETWEEN -180 AND 180),
  radius_km REAL NOT NULL DEFAULT 3 CHECK(radius_km > 0),
  status TEXT NOT NULL DEFAULT 'Actief' CHECK(status IN ('Actief','Afgerond')),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS trackers (
  id TEXT PRIMARY KEY COLLATE NOCASE,
  dev_eui TEXT NOT NULL UNIQUE COLLATE NOCASE,
  materiaal TEXT NOT NULL,
  type TEXT NOT NULL,
  bordcode TEXT,
  project TEXT,
  locatie_naam TEXT,
  lat REAL, lon REAL,
  laatst_bijgewerkt TEXT,
  last_gps_at TEXT,
  batterij_pct INTEGER,
  batterij_spanning REAL
);
CREATE INDEX IF NOT EXISTS idx_trackers_project ON trackers(project);
CREATE TABLE IF NOT EXISTS tracker_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tracker_id TEXT NOT NULL,
  tijd TEXT NOT NULL,
  plaats TEXT NOT NULL,
  lat REAL NOT NULL, lon REAL NOT NULL,
  UNIQUE(tracker_id, tijd, lat, lon)
);
CREATE INDEX IF NOT EXISTS idx_history_tracker ON tracker_history(tracker_id, tijd DESC);
CREATE TABLE IF NOT EXISTS project_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tracker_id TEXT NOT NULL,
  project_number TEXT,
  project_name TEXT NOT NULL,
  assigned_at TEXT NOT NULL,
  unassigned_at TEXT,
  note TEXT,
  UNIQUE(tracker_id, project_number, assigned_at)
);
CREATE INDEX IF NOT EXISTS idx_assignment_tracker ON project_assignments(tracker_id, assigned_at DESC);
CREATE TABLE IF NOT EXISTS users (
  phone TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL CHECK(role IN ('admin','user','viewer')),
  totp_secret TEXT NOT NULL,
  is_paired INTEGER NOT NULL DEFAULT 0 CHECK(is_paired IN (0,1)),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  created_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role, created_at);
CREATE TABLE IF NOT EXISTS auth_enrollments (
  phone TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY(phone) REFERENCES users(phone) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS otp_login_attempts (
  client_hash TEXT PRIMARY KEY,
  failed_count INTEGER NOT NULL DEFAULT 0,
  last_failed_at INTEGER NOT NULL,
  blocked_until INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  actor_phone TEXT NOT NULL,
  actor_name TEXT,
  action TEXT NOT NULL,
  details TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs(timestamp DESC);
