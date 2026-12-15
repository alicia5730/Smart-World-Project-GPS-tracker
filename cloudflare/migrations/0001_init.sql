-- RM GPS cloud pilot. SQLite/D1. Never drop production tables in migrations.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedup_key TEXT NOT NULL UNIQUE,
  application_id TEXT NOT NULL,
  dev_eui TEXT NOT NULL,
  device_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  gps_time TEXT,
  gps_valid INTEGER NOT NULL CHECK (gps_valid IN (0,1)),
  latitude REAL,
  longitude REAL,
  event_type TEXT NOT NULL CHECK (event_type IN ('periodiek','beweging','opstart')),
  motion INTEGER NOT NULL CHECK (motion IN (0,1)),
  battery_v REAL,
  satellites INTEGER,
  payload_version TEXT NOT NULL,
  f_cnt INTEGER NOT NULL,
  session TEXT NOT NULL DEFAULT '',
  CHECK (gps_valid = 1 OR (latitude IS NULL AND longitude IS NULL)),
  CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
  CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180)
);
CREATE INDEX IF NOT EXISTS idx_events_eui_received ON events(dev_eui, received_at DESC, id DESC);

-- A small indexed live status table: dashboard does not scan years of history.
CREATE TABLE IF NOT EXISTS tracker_state (
  dev_eui TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  last_event_type TEXT NOT NULL,
  last_motion INTEGER NOT NULL,
  last_battery_v REAL,
  last_satellites INTEGER,
  last_gps_at TEXT,
  latitude REAL,
  longitude REAL,
  total_events INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tracker_state_last_seen ON tracker_state(last_seen_at DESC);

-- A trigger makes ingestion + live status atomic, including when a webhook retries.
-- Out-of-order uplinks may update history but must not overwrite newer live status.
CREATE TRIGGER IF NOT EXISTS trg_events_tracker_state
AFTER INSERT ON events
BEGIN
  INSERT INTO tracker_state (
    dev_eui, device_id, last_seen_at, last_event_type, last_motion,
    last_battery_v, last_satellites, last_gps_at, latitude, longitude, total_events
  ) VALUES (
    NEW.dev_eui, NEW.device_id, NEW.received_at, NEW.event_type, NEW.motion,
    NEW.battery_v, NEW.satellites,
    CASE WHEN NEW.gps_valid=1 THEN COALESCE(NEW.gps_time,NEW.received_at) ELSE NULL END,
    NEW.latitude, NEW.longitude, 1
  )
  ON CONFLICT(dev_eui) DO UPDATE SET
    device_id = CASE WHEN excluded.last_seen_at >= tracker_state.last_seen_at THEN excluded.device_id ELSE tracker_state.device_id END,
    last_event_type = CASE WHEN excluded.last_seen_at >= tracker_state.last_seen_at THEN excluded.last_event_type ELSE tracker_state.last_event_type END,
    last_motion = CASE WHEN excluded.last_seen_at >= tracker_state.last_seen_at THEN excluded.last_motion ELSE tracker_state.last_motion END,
    last_battery_v = CASE WHEN excluded.last_seen_at >= tracker_state.last_seen_at AND excluded.last_battery_v IS NOT NULL THEN excluded.last_battery_v ELSE tracker_state.last_battery_v END,
    last_satellites = CASE WHEN excluded.last_seen_at >= tracker_state.last_seen_at AND excluded.last_satellites IS NOT NULL THEN excluded.last_satellites ELSE tracker_state.last_satellites END,
    last_seen_at = MAX(tracker_state.last_seen_at, excluded.last_seen_at),
    latitude = CASE WHEN excluded.last_gps_at IS NOT NULL AND (tracker_state.last_gps_at IS NULL OR excluded.last_gps_at >= tracker_state.last_gps_at) THEN excluded.latitude ELSE tracker_state.latitude END,
    longitude = CASE WHEN excluded.last_gps_at IS NOT NULL AND (tracker_state.last_gps_at IS NULL OR excluded.last_gps_at >= tracker_state.last_gps_at) THEN excluded.longitude ELSE tracker_state.longitude END,
    last_gps_at = CASE WHEN excluded.last_gps_at IS NOT NULL AND (tracker_state.last_gps_at IS NULL OR excluded.last_gps_at >= tracker_state.last_gps_at) THEN excluded.last_gps_at ELSE tracker_state.last_gps_at END,
    total_events = tracker_state.total_events + 1;
END;

-- Rate limit dashboard password guesses; store hashed client identifier, never raw IP.
CREATE TABLE IF NOT EXISTS login_attempts (
  client_hash TEXT PRIMARY KEY,
  failed_count INTEGER NOT NULL DEFAULT 0,
  last_failed_at INTEGER NOT NULL,
  blocked_until INTEGER NOT NULL DEFAULT 0
);
