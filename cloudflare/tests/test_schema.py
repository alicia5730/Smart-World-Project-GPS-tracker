"""Verify trigger behavior using stdlib SQLite, same SQL dialect as D1."""
from pathlib import Path
import sqlite3
import unittest

MIGRATION = Path(__file__).resolve().parents[1] / 'migrations' / '0001_init.sql'

class D1SchemaTests(unittest.TestCase):
    def setUp(self):
        self.conn = sqlite3.connect(':memory:')
        self.conn.executescript(MIGRATION.read_text())

    def insert(self, key, time, gps=False, lat=None, lon=None, battery=None):
        self.conn.execute('''INSERT OR IGNORE INTO events(dedup_key, application_id, dev_eui, device_id, received_at,
          gps_time, gps_valid, latitude, longitude, event_type, motion, battery_v, satellites, payload_version, f_cnt, session)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
          (key, 'ttn-app', '0011223344556677', 'tracker-1', time,
           time if gps else None, int(gps), lat, lon, 'beweging', 1, battery, 8, 'RM-GPS-v2', 4, 's'))

    def state(self):
        return self.conn.execute('SELECT last_seen_at,last_gps_at,latitude,longitude,total_events,last_battery_v FROM tracker_state').fetchone()

    def test_duplicates_ignore_and_preserve_last_known_fix(self):
        self.insert('first', '2025-01-01T10:00:00.000Z', True, 52.1, 5.2, 4.0)
        self.insert('first', '2025-01-01T10:00:00.000Z', True, 52.1, 5.2, 4.0)
        self.insert('second', '2025-01-01T11:00:00.000Z', False, None, None, 3.9)
        self.assertEqual(self.state(), ('2025-01-01T11:00:00.000Z', '2025-01-01T10:00:00.000Z', 52.1, 5.2, 2, 3.9))

    def test_old_data_does_not_override_newer_status(self):
        self.insert('new', '2025-01-01T12:00:00.000Z', True, 52.2, 5.3, 3.8)
        self.insert('old', '2025-01-01T10:00:00.000Z', True, 52.0, 5.0, 4.2)
        self.assertEqual(self.state(), ('2025-01-01T12:00:00.000Z', '2025-01-01T12:00:00.000Z', 52.2, 5.3, 2, 3.8))

if __name__ == '__main__': unittest.main()
