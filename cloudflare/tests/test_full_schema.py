"""Run sqlite/D1 migrations and verify event trigger + original RM user/project schema."""
from pathlib import Path
import sqlite3
import unittest
ROOT=Path(__file__).resolve().parents[1]
class FullSchemaTests(unittest.TestCase):
    def setUp(self):
        self.db=sqlite3.connect(':memory:')
        for p in (ROOT/'migrations'/'0001_init.sql', ROOT/'migrations'/'0002_dashboard_full.sql', ROOT/'migrations'/'0003_tracker_alerts.sql', ROOT/'migrations'/'0004_tracker_notes.sql'):
            self.db.executescript(p.read_text(encoding='utf-8'))
    def tearDown(self): self.db.close()
    def test_domain_tables_available(self):
        t={r[0] for r in self.db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertTrue({'events','tracker_state','projects','trackers','users','project_assignments','audit_logs','auth_enrollments','otp_login_attempts','tracker_history','tracker_movement_state','tracker_movement_alerts'}.issubset(t))
    def insert_event(self, key, received, valid, lat, lon, event_type):
        self.db.execute("""INSERT INTO events(dedup_key,application_id,dev_eui,device_id,received_at,gps_valid,latitude,longitude,event_type,motion,payload_version,f_cnt,session)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",(key,'rm-project','0011223344556677','rm-tracker-001',received,valid,lat,lon,event_type,int(event_type=='beweging'),'RM-GPS-v2',1,'x'))
    def test_tracker_notes_and_telemetry_survive_additive_migration(self):
        self.db.execute("INSERT INTO trackers(id,dev_eui,materiaal,type,notes) VALUES(?,?,?,?,?)",
                        ('M-100', '0011223344556677', 'Bord J16', 'Verkeersbord', 'Op berm A'))
        self.insert_event('before-edit', '2026-12-15T12:00:00Z', 1, 52.1, 5.1, 'periodiek')
        self.db.execute("UPDATE trackers SET notes=? WHERE id=?", ('Naar project B', 'M-100'))
        self.assertEqual(self.db.execute("SELECT notes FROM trackers WHERE id='M-100'").fetchone()[0], 'Naar project B')
        self.assertEqual(self.db.execute("SELECT latitude,longitude FROM tracker_state WHERE dev_eui='0011223344556677'").fetchone(), (52.1, 5.1))
    def test_motion_does_not_replace_valid_gps(self):
        self.insert_event('a','2026-12-15T12:00:00Z',1,52.1,5.1,'periodiek')
        self.insert_event('b','2026-12-15T12:00:20Z',0,None,None,'beweging')
        row=self.db.execute('SELECT latitude,longitude,last_event_type,total_events FROM tracker_state').fetchone()
        self.assertEqual(row,(52.1,5.1,'beweging',2))
    def test_out_of_order_event_keeps_latest(self):
        self.insert_event('a','2026-12-15T12:00:30Z',1,52.1,5.1,'periodiek')
        self.insert_event('b','2026-12-15T11:00:00Z',1,1.1,2.2,'beweging')
        self.assertEqual(self.db.execute('SELECT latitude,longitude,last_event_type,total_events FROM tracker_state').fetchone(),(52.1,5.1,'periodiek',2))
    def test_duplicate_event_ignored(self):
        self.insert_event('a','2026-12-15T12:00:30Z',1,52.1,5.1,'periodiek')
        with self.assertRaises(sqlite3.IntegrityError):
            self.insert_event('a','2026-12-15T12:00:30Z',1,52.1,5.1,'periodiek')
        self.assertEqual(self.db.execute('SELECT total_events FROM tracker_state').fetchone()[0],1)
    def test_roles_and_relations(self):
        self.db.execute("INSERT INTO users(phone,name,role,totp_secret,created_at) VALUES('0612345678','Admin','admin','ABCD','2026-12-15')")
        self.db.execute("INSERT INTO projects(project_number,project,plaats,lat,lon,created_at) VALUES('PRJ-0001','Nieuw','Zwolle',52.5,6.1,'2026-12-15')")
        self.db.execute("INSERT INTO trackers(id,dev_eui,materiaal,type,project) VALUES('M1','0011223344556677','Bord','Verkeersbord','Nieuw')")
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("INSERT INTO users(phone,name,role,totp_secret,created_at) VALUES('0612345677','Bad','root','ABCD','2026-12-15')")
if __name__=='__main__':unittest.main()
