"""TTN -> SQLite -> bestaand dashboard-demo/data/trackers.xlsx.

Het dashboard en de Excel-kolommen blijven ongewijzigd. De werkelijke historie
staat in gps_tracking.db; Excel is alleen de compatibele dashboardweergave.
Python 3.10+; voor Excel is openpyxl nodig, MQTT gebruikt paho-mqtt.
"""
from __future__ import annotations

import argparse
import getpass
import hashlib
import json
import logging
import math
import os
from pathlib import Path
import re
import shutil
import socket
import sqlite3
import tempfile
import threading
import time
from datetime import datetime, timezone
from uuid import uuid4

from rm_payload import decode_raw_rm_payload

LOG = logging.getLogger("rm-gps")
ROOT = Path(__file__).resolve().parent
HEADERS = ("id", "devEui", "materiaal", "type", "project", "locatieNaam",
           "lat", "lon", "laatstBijgewerkt", "batterijPct",
           "batterijSpanning", "historyJson")


def utc(text):
    if isinstance(text, datetime):
        value = text
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)  # legacy Excel timestamps are UTC
    elif isinstance(text, str):
        value = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if value.tzinfo is None:
            raise ValueError("TTN-tijdstip mist tijdzone")
    else:
        raise ValueError("Ontvangsttijd ontbreekt")
    return value.astimezone(timezone.utc)


def iso(value):
    return utc(value).isoformat(timespec="seconds").replace("+00:00", "Z")


def number(value, limit):
    if type(value) not in (int, float) or not math.isfinite(value) or abs(value) > limit:
        raise ValueError("Ongeldige GPS-coordinaat")
    return float(value)


def parse_uplink(event, application_id=None):
    ids = event.get("end_device_ids") or {}
    app = (ids.get("application_ids") or {}).get("application_id")
    if application_id and app != application_id:
        raise ValueError("Onverwachte TTN-applicatie")
    eui = str(ids.get("dev_eui") or "").upper()
    device = ids.get("device_id")
    if not re.fullmatch(r"[A-F0-9]{16}", eui) or not isinstance(device, str) or not device:
        raise ValueError("Geldige DevEUI en apparaat-ID vereist")
    up = event.get("uplink_message") or {}
    raw = up.get("frm_payload")
    if raw:
        data = decode_raw_rm_payload(raw, up.get("f_port"))
    else:
        data = up.get("decoded_payload")
        if not isinstance(data, dict):
            raise ValueError("Geen ruwe of gedecodeerde RM-GPS-payload")
    valid = data.get("gps_valid")
    if type(valid) is not bool:
        raise ValueError("gps_valid moet een boolean zijn")
    lat = number(data.get("latitude"), 90) if valid else None
    lon = number(data.get("longitude"), 180) if valid else None
    received = iso(up.get("received_at") or event.get("received_at"))
    fix = data.get("gps_time") if valid else None
    if fix:
        fix = iso(fix)
        if utc(fix).timestamp() > utc(received).timestamp() + 300:
            raise ValueError("GPS-tijd ligt in toekomst")
    reason = str(data.get("event_type") or ("beweging" if data.get("motion") else "periodiek"))
    if reason not in ("beweging", "periodiek", "opstart"):
        raise ValueError("Onbekend berichttype")
    motion = data.get("motion", reason == "beweging")
    if type(motion) is not bool:
        raise ValueError("motion moet boolean zijn")
    battery = data.get("battery_v")
    if battery is not None:
        if type(battery) not in (float, int) or not math.isfinite(battery) or not 2.5 <= battery <= 4.4:
            raise ValueError("Batterijspanning onjuist")
        battery = float(battery)
    frame = up.get("f_cnt", 0)  # frame zero mag bij TTN ontbreken
    if type(frame) is not int or frame < 0:
        raise ValueError("Ongeldige frameteller")
    session = str(up.get("session_key_id") or "")
    payload_identity = [app, eui, session or received, frame, raw or data]
    key = hashlib.sha256(json.dumps(payload_identity, sort_keys=True, default=str).encode()).hexdigest()
    return dict(key=key, dev_eui=eui, device_id=device, received=received,
                gps_time=fix, gps_valid=valid, latitude=lat, longitude=lon,
                event_type=reason, motion=motion, battery_v=battery,
                satellites=data.get("gps_satellites"),
                payload_version=str(data.get("payload_version") or ""),
                f_cnt=frame, session=session)


def connect_db(path):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, timeout=30)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=30000")
    conn.execute("""CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dedup_key TEXT UNIQUE NOT NULL, dev_eui TEXT NOT NULL,
        device_id TEXT NOT NULL, received_at TEXT NOT NULL,
        gps_time TEXT, gps_valid INTEGER NOT NULL,
        latitude REAL, longitude REAL, event_type TEXT NOT NULL,
        motion INTEGER NOT NULL, battery_v REAL,
        satellites INTEGER, payload_version TEXT, f_cnt INTEGER, session TEXT,
        CHECK (gps_valid IN (0, 1)),
        CHECK (gps_valid = 1 OR (latitude IS NULL AND longitude IS NULL))
    )""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_events_eui_received ON events(dev_eui, received_at DESC, id DESC)")
    conn.commit()
    return conn


def save_event(conn, record):
    with conn:
        cur = conn.execute(
            """INSERT OR IGNORE INTO events (
            dedup_key, dev_eui, device_id, received_at, gps_time, gps_valid,
            latitude, longitude, event_type, motion, battery_v, satellites,
            payload_version, f_cnt, session) VALUES
            (:key,:dev_eui,:device_id,:received,:gps_time,:gps_valid,
             :latitude,:longitude,:event_type,:motion,:battery_v,:satellites,
             :payload_version,:f_cnt,:session)""",
            record,
        )
    return cur.rowcount > 0


def _make_dashboard(path):
    from openpyxl import Workbook
    path.parent.mkdir(parents=True, exist_ok=True)
    wb = Workbook()
    sheet = wb.active
    sheet.title = "Trackers"
    sheet.append(HEADERS)
    project = wb.create_sheet("Projecten")
    project.append(("project", "plaats", "lat", "lon", "radiusKm"))
    return wb


def _save_workbook_atomic(wb, path):
    fd, temporary = tempfile.mkstemp(prefix="trackers-", suffix=".xlsx", dir=path.parent)
    os.close(fd)
    try:
        wb.save(temporary)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def sync_dashboard(conn, dashboard_path, *, reset_demo=False, backup_dir=None, publish_live=True):
    """Update alleen echte DevEUI's, behoud materiaal/project/kolommen.

    reset_demo=True: maak expliciet een lege Trackers-sheet met dezelfde headers
    en behoud Projecten. Maak altijd eerst een back-up van de bestaande werkmap.
    """
    from openpyxl import load_workbook
    path = Path(dashboard_path)
    excel_locked = path.with_name("~$" + path.name).exists()
    if excel_locked:
        LOG.warning("trackers.xlsx staat open: live JSON blijft werken; Excel later opnieuw bijwerken")
    wb = load_workbook(path) if path.exists() else _make_dashboard(path)
    try:
        if "Trackers" not in wb or "Projecten" not in wb:
            raise ValueError("Dashboardwerkmap moet Trackers en Projecten hebben")
        ws = wb["Trackers"]
        headers = [c.value for c in ws[1]]
        if tuple(headers[:12]) != HEADERS:
            raise ValueError("Dashboardkolommen zijn niet compatibel")
        changed = False
        if reset_demo and ws.max_row > 1:
            if path.exists():
                backups = Path(backup_dir or ROOT / "backups")
                backups.mkdir(parents=True, exist_ok=True)
                name = backups / ("trackers_before_reset_" + datetime.now().strftime("%Y%m%d_%H%M%S") + ".xlsx")
                shutil.copy2(path, name)
                LOG.warning("Back-up van bestaande trackers.xlsx: %s", name)
            ws.delete_rows(2, ws.max_row - 1)
            changed = True
        lookup = {}
        for row_idx in range(2, ws.max_row + 1):
            eui = str(ws.cell(row_idx, 2).value or "").upper().strip()
            if eui:
                if eui in lookup:
                    raise ValueError("Dubbele DevEUI in dashboardwerkmap: " + eui)
                lookup[eui] = row_idx
        euis = [r[0] for r in conn.execute("SELECT DISTINCT dev_eui FROM events ORDER BY dev_eui")]
        # Nieuwe beheerschermen delen dezelfde SQLite met de TTN-uplinks.
        # Metadata komt uit 'trackers', nooit meer uit een tweede rm-trackers.db.
        admin_tables = {r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        admin_trackers = {}
        if "trackers" in admin_tables:
            admin_trackers = {
                row[1].upper(): row
                for row in conn.execute(
                    "SELECT id,dev_eui,materiaal,type,project FROM trackers")}
        for eui in sorted(set(euis) | set(admin_trackers)):

            events = conn.execute("""SELECT received_at,gps_valid,latitude,longitude,
                            event_type,battery_v FROM events
                            WHERE dev_eui=? ORDER BY received_at DESC,id DESC""", (eui,)).fetchall()
            admin = admin_trackers.get(eui)
            if not events and admin is None:
                continue
            latest = events[0] if events else None
            location = next((e for e in events if e[1] and e[2] is not None and e[3] is not None), None)
            battery = next((e[5] for e in events if e[5] is not None), None)
            history = [
                dict(tijd=e[0], plaats="GPS via TTN", lat=e[2], lon=e[3])
                for e in reversed([e for e in events if e[1] and e[2] is not None and e[3] is not None][:100])
            ]
            row_idx = lookup.get(eui)
            # Ook zonder eerste GPS-fix hoort de bewegingsmelding in de tabel.
            # De kaart zelf slaat dit punt over totdat er een verse positie is.
            if row_idx is None:
                row_idx = ws.max_row + 1
                lookup[eui] = row_idx
                values = {
                    "id": "TTN-" + eui, "devEui": eui, "materiaal": "Niet gekoppeld",
                    "type": "Onbekend", "project": "Onbekend"
                }
            else:
                values = {}
            if admin:
                values.update({"id": admin[0], "devEui": eui,
                               "materiaal": admin[2], "type": admin[3],
                               "project": admin[4] or ""})
            values.update({
                "locatieNaam": ("Beweging gedetecteerd (TTN)" if latest and
                                latest[4] == "beweging" else
                                "GPS via TTN" if latest else "Nog geen TTN-melding"),
                "laatstBijgewerkt": latest[0] if latest else None,
                "batterijPct": None,  # ADC-spanning is GEEN betrouwbaar percentage
                "batterijSpanning": battery,
            })
            # Zonder geldige GPS nooit een bestaande positie of historie wissen.
            if location is not None:
                values.update({
                    "lat": location[2],
                    "lon": location[3],
                    "historyJson": json.dumps(history, ensure_ascii=False, separators=(",", ":")),
                })
            for field, value in values.items():
                col_idx = headers.index(field) + 1
                cell = ws.cell(row_idx, col_idx)
                if cell.value != value:
                    cell.value = value
                    changed = True
        # Projecten die in het admin-dashboard zijn ingevoerd, komen ook in Excel.
        if "projects" in admin_tables:
            pws = wb["Projecten"]
            project_rows = conn.execute(
                "SELECT project,plaats,lat,lon,radius_km FROM projects ORDER BY project"
            ).fetchall()
            if project_rows:
                old_rows = list(pws.iter_rows(min_row=2, values_only=True))
                new_rows = [tuple(row) for row in project_rows]
                if old_rows != new_rows:
                    if pws.max_row > 1:
                        pws.delete_rows(2, pws.max_row - 1)
                    for project_row in new_rows:
                        pws.append(project_row)
                    changed = True
        if changed or not path.exists():
            if not excel_locked:
                _save_workbook_atomic(wb, path)
            else:
                LOG.warning("Excel-export uitgesteld, maar live websitegegevens worden gepubliceerd")
        # Browser kan de wijziging via SSE krijgen zonder Excel te downloaden.
        # Het JSON-bestand is alleen beschikbaar via de ingelogde /api/trackers.
        snapshot_path = path.with_name("live-trackers.json")
        if publish_live and (changed or not snapshot_path.exists()):
            snapshot = []
            real_euis = set(euis) | set(admin_trackers)  # echte TTN-uplinks of handmatig geregistreerde materialen
            for row in ws.iter_rows(min_row=2, values_only=True):
                values = dict(zip(headers, row))
                if str(values.get("devEui") or "").upper().strip() not in real_euis:
                    continue
                raw_history = values.get("historyJson") or "[]"
                try:
                    history = json.loads(raw_history) if isinstance(raw_history, str) else []
                    if not isinstance(history, list):
                        history = []
                except ValueError:
                    history = []
                last_gps = history[-1].get("tijd") if history else None
                for column in ("lat", "lon", "batterijPct", "batterijSpanning"):
                    values[column] = (float(values[column]) if type(values.get(column)) in (int, float) else None)
                snapshot.append({
                    "id": str(values.get("id") or ""),
                    "devEui": str(values["devEui"]),
                    "materiaal": str(values.get("materiaal") or "Niet gekoppeld"),
                    "type": str(values.get("type") or "Onbekend"),
                    "project": str(values.get("project") or "Onbekend"),
                    "locatieNaam": str(values.get("locatieNaam") or "Onbekend"),
                    "lat": values["lat"], "lon": values["lon"],
                    "laatstBijgewerkt": str(values.get("laatstBijgewerkt") or ""),
                    "laatsteGpsFix": last_gps,
                    "batterijPct": values["batterijPct"],
                    "batterijSpanning": values["batterijSpanning"],
                    "history": history,
                })
            project_sheet = wb["Projecten"]
            ph = [cell.value for cell in project_sheet[1]]
            projects = []
            for row in project_sheet.iter_rows(min_row=2, values_only=True):
                values = dict(zip(ph, row))
                if not values.get("project"):
                    continue
                projects.append({
                    "project": str(values["project"]),
                    "plaats": str(values.get("plaats") or values["project"]),
                    "lat": float(values["lat"]) if type(values.get("lat")) in (int, float) else None,
                    "lon": float(values["lon"]) if type(values.get("lon")) in (int, float) else None,
                    "radiusKm": float(values["radiusKm"]) if type(values.get("radiusKm")) in (int, float) else 3.0,
                })
            publish_snapshot(snapshot_path, {"version": 1, "projects": projects, "trackers": snapshot})
        return len(set(euis) | set(admin_trackers)), changed
    finally:
        wb.close()


def publish_snapshot(path, payload):
    """Publish a complete browser snapshot atomically after database and Excel sync."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".live-trackers-", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            json.dump(payload, file, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def publish_realtime_snapshot(conn, dashboard_path):
    """Update live site direct uit SQLite; geen Excel-read/write per uplink.

    Bekende project-/materiaalgegevens worden behouden uit de vorige snapshot.
    De Excel-export wordt los hiervan in een andere thread bijgewerkt.
    """
    snapshot_path = Path(dashboard_path).with_name("live-trackers.json")
    try:
        previous = json.loads(snapshot_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        previous = {}
    meta = {
        str(t.get("devEui") or "").upper(): t
        for t in previous.get("trackers", [])
        if isinstance(t, dict) and t.get("devEui")
    }
    out = []
    euis = [r[0] for r in conn.execute(
        "SELECT DISTINCT dev_eui FROM events ORDER BY dev_eui")]
    for eui in euis:
        rows = conn.execute(
            """SELECT received_at,gps_time,gps_valid,latitude,longitude,
                      event_type,battery_v FROM events
               WHERE dev_eui=? ORDER BY received_at DESC,id DESC""",
            (eui,),
        ).fetchall()
        if not rows:
            continue
        last = rows[0]
        fix = next((r for r in rows if r[2] and r[3] is not None
                    and r[4] is not None), None)
        battery = next((r[6] for r in rows if r[6] is not None), None)
        existing = meta.get(eui, {})
        history = [
            {"tijd": row[1] or row[0], "plaats": "GPS via TTN",
             "lat": row[3], "lon": row[4]}
            for row in reversed([
                r for r in rows if r[2] and r[3] is not None
                and r[4] is not None
            ][:100])
        ]
        if not history:
            history = existing.get("history") or []
        gps_time = (fix[1] or fix[0]) if fix else existing.get("laatsteGpsFix")
        lat = fix[3] if fix else existing.get("lat")
        lon = fix[4] if fix else existing.get("lon")
        out.append({
            "id": str(existing.get("id") or "TTN-" + eui),
            "devEui": eui,
            "materiaal": str(existing.get("materiaal") or "Niet gekoppeld"),
            "type": str(existing.get("type") or "Onbekend"),
            "project": str(existing.get("project") or "Onbekend"),
            "locatieNaam": ("Beweging gedetecteerd (TTN)"
                           if last[5] == "beweging" else
                           "Opstartmelding (TTN)" if last[5] == "opstart"
                           else "GPS via TTN"),
            "lat": lat, "lon": lon,
            "laatstBijgewerkt": last[0],
            "laatsteGpsFix": gps_time,
            "batterijPct": None,  # ongekalibreerde spanning != batterijpercentage
            "batterijSpanning": battery if battery is not None
                               else existing.get("batterijSpanning"),
            "history": history,
        })
    payload = {"version": 1, "projects": previous.get("projects") or [],
               "trackers": out}
    # Geen SSE-notificatie als data ongewijzigd is.
    if payload != previous:
        publish_snapshot(snapshot_path, payload)
        LOG.info("LIVE JSON bijgewerkt: %d tracker(s) (geen Excel-herlezing)",
                 len(out))
    return len(out)


def migrate_legacy_excel(conn, source_path):
    """Importeer alleen echte gedecodeerde metingen; laat alle demogegevens weg."""
    from openpyxl import load_workbook
    source_path = Path(source_path)
    if not source_path.exists():
        return 0
    wb = load_workbook(source_path, read_only=True, data_only=True)
    try:
        trackers = wb["Trackers"]
        tr = iter(trackers.values)
        names = [str(x or "") for x in next(tr)]
        mapping = {}
        for row in tr:
            data = dict(zip(names, row))
            trk = data.get("tracker_id")
            eui = str(data.get("dev_eui") or "").upper()
            if trk and re.fullmatch(r"[0-9A-F]{16}", eui):
                mapping[str(trk)] = eui
        measured = wb["Metingen"]
        rows = iter(measured.values)
        heads = [str(x or "") for x in next(rows)]
        count = 0
        for row in rows:
            m = dict(zip(heads, row))
            dedup = str(m.get("deduplicatie_id") or "")
            eui = mapping.get(str(m.get("tracker_id") or ""))
            received = m.get("ontvangen_op_utc")
            if not eui or not dedup or dedup.upper().startswith("DEMO") or not received:
                continue
            valid = m.get("gps_geldig") in (True, 1)
            lat = m.get("latitude") if valid else None
            lon = m.get("longitude") if valid else None
            try:
                if valid:
                    lat, lon = number(lat, 90), number(lon, 180)
                else:
                    lat = lon = None
                record = dict(key=dedup, dev_eui=eui, device_id=str(m.get("tracker_id")),
                              received=iso(received),
                              gps_time=iso(m["gps_fix_op_utc"]) if valid and m.get("gps_fix_op_utc") else None,
                              gps_valid=valid, latitude=lat, longitude=lon,
                              event_type=str(m.get("berichttype") or "periodiek"),
                              motion=bool(m.get("beweging") or False),
                              battery_v=m.get("batterij_v") if type(m.get("batterij_v")) in (float, int) else None,
                              satellites=m.get("gps_satellieten"),
                              payload_version=str(m.get("payload_versie") or ""),
                              f_cnt=m.get("frame_teller"), session=m.get("sessie_id"))
                count += int(save_event(conn, record))
            except (ValueError, TypeError, sqlite3.Error) as exc:
                LOG.warning("Oude meting overgeslagen: %s", exc)
        return count
    finally:
        wb.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=ROOT / "config.json")
    parser.add_argument("--import-uplink", type=Path)
    parser.add_argument("--recover-rejected", action="store_true")
    parser.add_argument("--migrate-excel", action="store_true")
    parser.add_argument("--sync-dashboard", action="store_true")
    parser.add_argument("--reset-demo", action="store_true",
                        help="Verwijder demo-rijen expliciet NA het maken van een back-up")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    config = json.loads(args.config.read_text(encoding="utf-8"))
    db_path = ROOT / config.get("sqlite_path", "gps_tracking.db")
    dashboard_path = ROOT.parent.parent / "dashboard-demo" / "data" / "trackers.xlsx"
    rejected = ROOT / "afgekeurd"
    pending = ROOT / "wachtrij"
    rejected.mkdir(exist_ok=True)
    pending.mkdir(exist_ok=True)
    lock = socket.socket()
    try:
        lock.bind(("127.0.0.1", int(config.get("instance_port", 45873))))
    except OSError as exc:
        raise SystemExit("GPS-ontvanger draait al of instance_port bezet") from exc
    conn = connect_db(db_path)
    client = None
    wake = threading.Event()
    export_wake = threading.Event()
    shutdown = threading.Event()
    export_thread = None
    try:
        if args.migrate_excel:
            n = migrate_legacy_excel(conn, ROOT / config.get("excel_path", "RM_GPS_database.xlsx"))
            LOG.info("%d echte metingen uit oude Excel geïmporteerd", n)
        if args.import_uplink:
            event = json.loads(args.import_uplink.read_text(encoding="utf-8"))
            record = parse_uplink(event, config["mqtt_username"].split("@", 1)[0])
            LOG.info("Offline ingelezen: %s, nieuw=%s", record["device_id"], save_event(conn, record))
        if args.recover_rejected:
            for file in sorted(rejected.glob("*.json")):
                try:
                    record = parse_uplink(json.loads(file.read_text(encoding="utf-8")),
                                          config["mqtt_username"].split("@", 1)[0])
                    save_event(conn, record)
                    archived = rejected / "hersteld"
                    archived.mkdir(exist_ok=True)
                    file.replace(archived / file.name)
                except (ValueError, TypeError, KeyError) as exc:
                    LOG.warning("Niet herstelbaar: %s: %s", file.name, exc)
        def drain_pending():
            done = 0
            for file in sorted(pending.glob("*.json")):
                try:
                    record = parse_uplink(json.loads(file.read_text(encoding="utf-8")),
                                          config["mqtt_username"].split("@", 1)[0])
                    save_event(conn, record)
                    file.unlink()
                    done += 1
                except (sqlite3.Error, OSError):
                    LOG.exception("Wachtrij niet te verwerken; poging volgt")
                    break
                except (ValueError, TypeError, KeyError) as exc:
                    LOG.warning("Wachtrij bevat ongeldig bericht %s: %s", file.name, exc)
                    file.replace(rejected / file.name)
            return done
        drain_pending()
        sync_dashboard(conn, dashboard_path, reset_demo=args.reset_demo)
        publish_realtime_snapshot(conn, dashboard_path)
        if any((args.import_uplink, args.recover_rejected, args.migrate_excel,
                args.sync_dashboard, args.reset_demo)):
            return
        import paho.mqtt.client as mqtt
        username = config["mqtt_username"]
        api_key = os.environ.get("TTN_API_KEY") or getpass.getpass("TTN API-key: ")
        if not api_key.strip():
            raise ValueError("TTN API-key ontbreekt")
        client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id="rm-gps-" + uuid4().hex[:12])
        client.username_pw_set(username, api_key)
        client.tls_set()
        client.reconnect_delay_set(min_delay=2, max_delay=60)
        application = username.split("@", 1)[0]

        def on_connect(c, userdata, flags, reason_code, properties):
            if reason_code.is_failure:
                LOG.error("TTN MQTT verbinding geweigerd: %s", reason_code)
                return
            result, _ = c.subscribe("v3/" + username + "/devices/+/up", qos=0)
            LOG.info("TTN verbonden: subscribe-resultaat=%s", result)

        def on_subscribe(c, userdata, mid, reason_codes, properties):
            LOG.info("TTN abonnement: %s", "OK" if all(not x.is_failure for x in reason_codes) else "MISLUKT")

        def on_message(c, userdata, message):
            LOG.info("TTN uplink ontvangen (%d bytes)", len(message.payload))
            try:
                event = json.loads(message.payload)
                record = parse_uplink(event, application)
            except (ValueError, TypeError, KeyError, json.JSONDecodeError) as exc:
                LOG.warning("Afgekeurde TTN uplink: %s", exc)
                (rejected / (uuid4().hex + ".json")).write_bytes(message.payload)
                return
            try:
                # DB-writer is de hoofdthread: sla eerst de ruwe uplink in een wachtrij op.
                dest = pending / (uuid4().hex + ".json")
                fd, temp = tempfile.mkstemp(dir=pending, suffix=".tmp")
                try:
                    with os.fdopen(fd, "wb") as stream:
                        stream.write(message.payload)
                        stream.flush()
                        os.fsync(stream.fileno())
                    os.replace(temp, dest)
                finally:
                    Path(temp).unlink(missing_ok=True)
                delay = (datetime.now(timezone.utc) - utc(record["received"])).total_seconds()
                LOG.info("TTN ontvangen: %s type=%s GPS=%s; TTN->Python=%.1fs (wachtrij)",
                         record["device_id"], record["event_type"],
                         record["gps_valid"], delay)
                wake.set()
            except OSError:
                LOG.exception("TTN-uplink kon niet worden opgeslagen")
        client.on_connect = on_connect
        client.on_subscribe = on_subscribe
        client.on_message = on_message
        client.connect_async(config["mqtt_host"], int(config.get("mqtt_port", 8883)), 60)
        client.loop_start()
        def export_loop():
            # Eigen SQLite-verbinding: zware openpyxl I/O mag LIVE nooit blokkeren.
            export_db = connect_db(db_path)
            try:
                while not shutdown.is_set():
                    notified = export_wake.wait(timeout=60)
                    export_wake.clear()
                    if shutdown.is_set():
                        break
                    if notified:
                        # Uplinks kort na elkaar worden samengevoegd tot één Excel-write.
                        shutdown.wait(3.0)
                        export_wake.clear()
                    if shutdown.is_set():
                        break
                    try:
                        count, changed = sync_dashboard(
                            export_db, dashboard_path, publish_live=False)
                        if changed:
                            LOG.info("Excel-export klaar: %d tracker(s)", count)
                    except (OSError, sqlite3.Error, ValueError):
                        LOG.exception("Excel-export mislukt; live data blijft werken")
            finally:
                export_db.close()

        export_thread = threading.Thread(target=export_loop, daemon=True,
                                         name="rm-excel-export")
        export_thread.start()
        LOG.info("Ontvanger gestart: TTN -> SQLite -> DIRECT live API; Excel asynchroon")
        wake.set()  # oude wachtrij bij opstarten verwerken
        last_healthcheck = time.monotonic()
        while True:
            wake.wait(timeout=10.0)
            wake.clear()
            try:
                new_events = drain_pending()
                if new_events:
                    count = publish_realtime_snapshot(conn, dashboard_path)
                    export_wake.set()
                    LOG.info("TTN -> LIVE verwerkt: %d bericht(en), %d tracker(s)",
                             new_events, count)
                elif time.monotonic() - last_healthcheck >= 60:
                    # Herstel/reconcile bij eventuele gemiste bestandsevents.
                    publish_realtime_snapshot(conn, dashboard_path)
                    last_healthcheck = time.monotonic()
            except (OSError, sqlite3.Error, ValueError, PermissionError):
                LOG.exception("Live-verwerking mislukt; opgeslagen wachtrij blijft behouden")
    except KeyboardInterrupt:
        LOG.info("Ontvanger gestopt")
    finally:
        shutdown.set()
        export_wake.set()
        if client:
            client.disconnect()
            client.loop_stop()
        if export_thread:
            export_thread.join(timeout=3)
        conn.close()
        lock.close()


if __name__ == "__main__":
    main()
