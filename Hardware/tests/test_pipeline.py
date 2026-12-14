"""Regression tests: TTN decoding, event retention, dedup and dashboard compatibility."""
import base64
import json
import sqlite3
import struct
import sys
import tempfile
import unittest
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1] / "data"
sys.path.insert(0, str(SOURCE))
from rm_payload import decode_raw_rm_payload
from ttn_naar_excel import (connect_db, parse_uplink, save_event,
                            sync_dashboard, publish_realtime_snapshot)

EUI = "70B3D57ED007A1FB"


def event(frame=1, gps=True, motion=False, lat=52.37542, lon=5.24981):
    flags = (1 if gps else 0) | (2 if motion else 0)
    payload = struct.pack(">BBiiIHBB", 2, flags,
        round(lat * 1_000_000) if gps else 0,
        round(lon * 1_000_000) if gps else 0,
        1797229200 if gps else 0,
        0, 7 if gps else 0, 2 if motion else 1)
    return {
        "end_device_ids": {
            "device_id": "rm-tracker-001",
            "dev_eui": EUI,
            "application_ids": {"application_id": "rm-gps"}
        },
        "uplink_message": {
            "f_port": 2, "f_cnt": frame, "session_key_id": "session-demo",
            "received_at": f"2026-12-14T10:{frame:02d}:00Z",
            "frm_payload": base64.b64encode(payload).decode()
        }
    }


class PipelineTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name)
        self.conn = connect_db(self.path / "tracking.db")
        self.dashboard = self.path / "trackers.xlsx"

    def tearDown(self):
        self.conn.close()
        self.temp.cleanup()

    def save(self, data):
        return save_event(self.conn, parse_uplink(data, "rm-gps"))

    def test_motion_without_fix_is_stored_but_not_fake_gps(self):
        data = event(1, gps=False, motion=True)
        decoded = decode_raw_rm_payload(data["uplink_message"]["frm_payload"], 2)
        self.assertFalse(decoded["gps_valid"])
        self.assertIsNone(decoded["latitude"])
        self.assertEqual(decoded["event_type"], "beweging")
        self.assertTrue(self.save(data))
        count, _ = sync_dashboard(self.conn, self.dashboard)
        self.assertEqual(count, 1)
        from openpyxl import load_workbook
        wb = load_workbook(self.dashboard)
        self.assertEqual(wb["Trackers"].max_row, 2)
        self.assertIsNone(wb["Trackers"].cell(2, 7).value)
        wb.close()
        live = json.loads((self.path / "live-trackers.json").read_text(encoding="utf-8"))
        self.assertEqual(len(live["trackers"]), 1)
        self.assertIsNone(live["trackers"][0]["lat"])
        self.assertEqual(live["trackers"][0]["laatstBijgewerkt"], "2026-12-14T10:01:00Z")

    def test_gps_then_motion_retains_last_valid_position(self):
        self.save(event(1))
        self.save(event(2, gps=False, motion=True))
        sync_dashboard(self.conn, self.dashboard)
        from openpyxl import load_workbook
        wb = load_workbook(self.dashboard)
        ws = wb["Trackers"]
        self.assertEqual(ws.max_row, 2)
        head = [cell.value for cell in ws[1]]
        row = dict(zip(head, [c.value for c in ws[2]]))
        self.assertAlmostEqual(row["lat"], 52.37542)
        self.assertAlmostEqual(row["lon"], 5.24981)
        self.assertEqual(row["laatstBijgewerkt"], "2026-12-14T10:02:00Z")
        history = json.loads(row["historyJson"])
        self.assertEqual(len(history), 1)
        self.assertEqual(row["locatieNaam"], "Beweging gedetecteerd (TTN)")
        wb.close()

    def test_new_gps_position_replaces_old_location(self):
        self.save(event(1))
        self.save(event(2, gps=False, motion=True))
        self.save(event(3, gps=True, motion=True, lat=52.5, lon=4.8))
        sync_dashboard(self.conn, self.dashboard)
        from openpyxl import load_workbook
        wb = load_workbook(self.dashboard)
        self.assertAlmostEqual(wb["Trackers"].cell(2, 7).value, 52.5)
        self.assertAlmostEqual(wb["Trackers"].cell(2, 8).value, 4.8)
        wb.close()

    def test_live_snapshot_is_instant_and_does_not_open_excel(self):
        self.save(event(1))
        sync_dashboard(self.conn, self.dashboard)
        # Exporteer expres niet opnieuw: JSON moet tóch meteen muteren.
        self.save(event(2, gps=False, motion=True))
        self.dashboard.unlink()
        count = publish_realtime_snapshot(self.conn, self.dashboard)
        self.assertEqual(count, 1)
        data = json.loads((self.path / "live-trackers.json").read_text(encoding="utf-8"))
        self.assertEqual(data["trackers"][0]["laatstBijgewerkt"], "2026-12-14T10:02:00Z")
        self.assertEqual(data["trackers"][0]["lat"], 52.37542)
        self.assertEqual(data["trackers"][0]["lon"], 5.24981)
        self.assertEqual(data["trackers"][0]["locatieNaam"], "Beweging gedetecteerd (TTN)")
        self.assertEqual(len(data["trackers"][0]["history"]), 1)

    def test_live_gps_fix_updates_without_workbook(self):
        self.save(event(1, gps=False, motion=True))
        sync_dashboard(self.conn, self.dashboard)
        self.save(event(2, gps=True, motion=False, lat=52.55001, lon=4.85002))
        publish_realtime_snapshot(self.conn, self.dashboard)
        data = json.loads((self.path / "live-trackers.json").read_text(encoding="utf-8"))
        tracker = data["trackers"][0]
        self.assertEqual(tracker["lat"], 52.55001)
        self.assertEqual(tracker["lon"], 4.85002)
        self.assertEqual(len(tracker["history"]), 1)
        self.assertTrue(tracker["laatsteGpsFix"])

    def test_duplicate_uplink_is_ignored(self):
        self.assertTrue(self.save(event(1)))
        self.assertFalse(self.save(event(1)))
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM events").fetchone()[0], 1)

    def test_reject_invalid_port_or_version(self):
        msg = event(1)
        with self.assertRaises(ValueError):
            decode_raw_rm_payload(msg["uplink_message"]["frm_payload"], 3)
        broken = base64.b64encode(b"\x07" + b"\x00" * 17).decode()
        with self.assertRaises(ValueError):
            decode_raw_rm_payload(broken, 2)

    def test_reset_demo_keeps_project_sheet(self):
        from openpyxl import Workbook, load_workbook
        wb = Workbook()
        wb.active.title = "Trackers"
        wb.active.append(("id","devEui","materiaal","type","project",
                          "locatieNaam","lat","lon","laatstBijgewerkt",
                          "batterijPct","batterijSpanning","historyJson"))
        wb.active.append(("DEMO","0000000000000001","Demo","Bord","Demo",
                          "demo",52.0,5.0,"2020-01-01T00:00:00Z",100,4.0,"[]"))
        wb.create_sheet("Projecten").append(("project","plaats","lat","lon","radiusKm"))
        wb.save(self.dashboard)
        self.save(event(1))
        sync_dashboard(self.conn,self.dashboard,reset_demo=True,
                       backup_dir=self.path/"backups")
        result=load_workbook(self.dashboard)
        self.assertEqual(result["Trackers"].max_row,2)
        self.assertEqual(result["Trackers"].cell(2,2).value,EUI)
        self.assertIn("Projecten",result.sheetnames)
        result.close()


if __name__ == "__main__":
    unittest.main()
