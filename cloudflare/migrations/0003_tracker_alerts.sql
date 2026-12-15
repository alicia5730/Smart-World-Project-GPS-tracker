-- D1: meaningful GPS position changes, independent of geofence status.
-- ADDITIVE migration: no existing material, TTN event, project or user is removed.
CREATE TABLE IF NOT EXISTS tracker_movement_state (
  dev_eui TEXT PRIMARY KEY,
  baseline_lat REAL NOT NULL,
  baseline_lon REAL NOT NULL,
  last_received_at TEXT NOT NULL,
  candidate_lat REAL,
  candidate_lon REAL,
  candidate_at TEXT,
  last_alert_at TEXT,
  last_alert_distance_m REAL
);
CREATE TABLE IF NOT EXISTS tracker_movement_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedup_key TEXT NOT NULL UNIQUE,
  dev_eui TEXT NOT NULL,
  received_at TEXT NOT NULL,
  gps_time TEXT,
  from_lat REAL NOT NULL,
  from_lon REAL NOT NULL,
  to_lat REAL NOT NULL,
  to_lon REAL NOT NULL,
  distance_m REAL NOT NULL CHECK(distance_m >= 0)
);
CREATE INDEX IF NOT EXISTS idx_movement_alerts_time ON tracker_movement_alerts(received_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_movement_alerts_eui ON tracker_movement_alerts(dev_eui, received_at DESC);
