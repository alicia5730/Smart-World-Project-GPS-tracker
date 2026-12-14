"""TTN MQTT: schrijft naar RM GPS-database en werkt het bestaande dashboardbestand bij. Python 3.10+.

TTN_API_KEY wordt interactief gevraagd of uit een omgevingsvariabele gelezen.
Voor testen zonder TTN: --import-uplink voorbeeld_uplink.json
Project- en materiaalgegevens blijven in de bestaande Excel-tabbladen.
V2 schrijft batterijspanning, bewegingsstatus, GPS-satellieten en TTN-radio-info weg.
Geen dashboard_sync.py of wijziging van Excel-indeling nodig.
"""
from __future__ import annotations

import argparse
import base64
from copy import copy
from datetime import datetime, timezone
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
import tempfile
import time
import uuid

LOG = logging.getLogger("rm-gps")
ROOT = Path(__file__).resolve().parent


def utc(value):
    if not isinstance(value, str):
        raise ValueError("Tijdstip ontbreekt of is geen tekst")
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        raise ValueError("Tijdstip heeft geen tijdzone")
    return dt.astimezone(timezone.utc)


def coordinate(value, limit):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("Coordinaten moeten getallen zijn")
    if not math.isfinite(value) or abs(value) > limit:
        raise ValueError("Coordinaat buiten bereik")
    return float(value)



def decode_raw_rm_payload(frm_payload, f_port):
    """Lees de eigen RM-GPS-v1/v2 LoRaWAN payload, ook zonder TTN formatter.

    Alleen onze eigen vaste payloadformaten op FPort 2 zijn toegestaan;
    nooit onbekende of willekeurige netwerkdata interpreteren als GPS.
    """
    if f_port != 2:
        raise ValueError("Onverwachte LoRaWAN-poort: verwacht FPort 2")
    if not isinstance(frm_payload, str) or not frm_payload:
        raise ValueError("decoded_payload EN frm_payload ontbreken")
    try:
        payload = base64.b64decode(frm_payload, validate=True)
    except (ValueError, __import__("binascii").Error) as exc:
        raise ValueError("TTN frm_payload is geen geldige base64-data") from exc
    if not payload or (payload[0], len(payload)) not in ((1, 14), (2, 18)):
        raise ValueError("Onbekend RM-GPS-binaire payload: verwacht v1/14 of v2/18 bytes")
    version = payload[0]
    flags = payload[1]
    valid = bool(flags & 1)
    latitude = int.from_bytes(payload[2:6], "big", signed=True) / 1_000_000
    longitude = int.from_bytes(payload[6:10], "big", signed=True) / 1_000_000
    if valid and not (-90 <= latitude <= 90 and -180 <= longitude <= 180):
        raise ValueError("Ruwe GPS-coordinaten buiten bereik")
    timestamp = int.from_bytes(payload[10:14], "big")
    gps_time = (datetime.fromtimestamp(timestamp, timezone.utc).isoformat(timespec="seconds")
                .replace("+00:00", "Z") if timestamp else None)
    data = {
        "payload_version": "RM-GPS-v1" if version == 1 else "RM-GPS-v2",
        "gps_valid": valid,
        "latitude": latitude if valid else None,
        "longitude": longitude if valid else None,
        "gps_time": gps_time,
        "motion": False,
        "battery_v": None,
        "event_type": "periodiek",
        "gps_satellites": None,
        "battery_method": None,
    }
    if version == 2:
        reason = {1: "periodiek", 2: "beweging", 3: "opstart"}.get(payload[17])
        if reason is None:
            raise ValueError("Onbekend RM-GPS-v2-berichttype")
        battery_mv = int.from_bytes(payload[14:16], "big")
        battery_valid = bool(flags & 4) and 2500 <= battery_mv <= 4400
        data.update({
            "motion": bool(flags & 2),
            "battery_v": battery_mv / 1000 if battery_valid else None,
            "battery_method": ("Heltec V1.1 ADC ruwe spanningsmeting; niet gekalibreerd"
                               if battery_valid else None),
            "gps_satellites": payload[16] or None,
            "event_type": reason,
        })
    return data


def parse_uplink(event, application_id=None):
    ids = event.get("end_device_ids", {})
    application = ids.get("application_ids", {}).get("application_id")
    if application_id and application != application_id:
        raise ValueError("Bericht van andere application")
    device = ids.get("device_id")
    eui = ids.get("dev_eui", "").upper()
    if not isinstance(device, str) or not device or not re.fullmatch(r"[0-9A-F]{16}", eui):
        raise ValueError("Device ID of geldige DevEUI ontbreekt")
    up = event.get("uplink_message", {})
    data = up.get("decoded_payload")
    if not isinstance(data, dict) or type(data.get("gps_valid")) is not bool:
        # TTN heeft nog geen Payload Formatter: decodeer de 14/18 bytes zelf.
        data = decode_raw_rm_payload(up.get("frm_payload"), up.get("f_port"))
        LOG.info("Ruwe TTN-uplink lokaal gedecodeerd (%s); TTN-decoder optioneel", data["payload_version"])
    gps_valid = data.get("gps_valid")
    if type(gps_valid) is not bool:
        raise ValueError("gps_valid moet een boolean zijn")
    # Een v2-statusbericht zonder GPS-fix bewaren; locatie blijft onbekend.
    lat = coordinate(data.get("latitude"), 90) if gps_valid else None
    lon = coordinate(data.get("longitude"), 180) if gps_valid else None
    received = up.get("received_at") or event.get("received_at")
    received_dt = utc(received)
    fix_time = data.get("gps_time")
    if fix_time is not None:
        fix = utc(fix_time)
        if fix.timestamp() > received_dt.timestamp() + 300:
            raise ValueError("GPS-tijd ligt in de toekomst")
    counter = up.get("f_cnt", 0)  # TTN laat f_cnt=0 soms weg
    if type(counter) is not int or counter < 0:
        raise ValueError("Frame teller is ongeldig")
    session = up.get("session_key_id")
    raw = up.get("frm_payload", "")
    identity = [application, eui, session or received, counter, raw]
    key = hashlib.sha256(json.dumps(identity, separators=(",", ":")).encode()).hexdigest()
    payload_version = str(data.get("payload_version") or "")
    movement = data.get("motion", False)
    if type(movement) is not bool:
        raise ValueError("motion moet een boolean zijn")
    event_type = data.get("event_type") or ("beweging" if movement else "periodiek")
    if event_type not in ("periodiek", "beweging", "opstart"):
        raise ValueError("Onbekend event_type")
    battery = data.get("battery_v")
    if battery is not None:
        if type(battery) not in (int, float) or not math.isfinite(battery) or not 2.5 <= battery <= 4.4:
            raise ValueError("batterij_v buiten bereik")
        battery = float(battery)
    satellites = data.get("gps_satellites")
    if satellites is not None and (type(satellites) is not int or satellites < 0 or satellites > 255):
        raise ValueError("Ongeldig aantal satellieten")
    rx = up.get("rx_metadata") or []
    gateways = [g for g in rx if isinstance(g, dict) and isinstance(g.get("snr"), (int, float))]
    best_gateway = max(gateways, key=lambda g: g["snr"]) if gateways else {}
    return {"key": key, "dev_eui": eui, "device_id": device, "session": session,
            "frame": counter, "received": received, "gps_time": fix_time,
            "gps_valid": gps_valid, "latitude": lat, "longitude": lon,
            "payload_version": payload_version, "raw_hex": base64.b64decode(raw, validate=True).hex().upper() if raw else "",
            "battery_v": battery, "battery_method": data.get("battery_method") if battery else None,
            "movement": movement, "event_type": event_type, "satellites": satellites,
            "rssi": best_gateway.get("rssi"), "snr": best_gateway.get("snr"),
            "gateway_id": best_gateway.get("gateway_ids", {}).get("gateway_id")}



class ExcelReceiver:
    def __init__(self, config, base=ROOT):
        self.base = Path(base)
        path = Path(config["excel_path"])
        self.path = path if path.is_absolute() else self.base / path
        self.sheet = config.get("sheet_name", "Metingen")
        self.pending = self.base / "wachtrij"
        self.rejected = self.base / "afgekeurd"
        self.pending.mkdir(parents=True, exist_ok=True)
        self.rejected.mkdir(parents=True, exist_ok=True)
        self.backed_up = False

    def enqueue(self, event, application_id=None):
        record = parse_uplink(event, application_id)
        dest = self.pending / (record["key"] + ".json")
        # Callback is de enige producent. Tempbestand wordt pas na fsync zichtbaar.
        fd, temporary = tempfile.mkstemp(dir=self.pending, suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(record, handle, ensure_ascii=False, allow_nan=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, dest)
        finally:
            Path(temporary).unlink(missing_ok=True)
        return record

    @staticmethod
    def headers(ws):
        result = {}
        for cell in ws[1]:
            if cell.value is None:
                continue
            if cell.value in result:
                raise ValueError("Dubbele kolomnaam in " + ws.title)
            result[cell.value] = cell.column
        return result

    @staticmethod
    def append_row(ws, values):
        headers = ExcelReceiver.headers(ws)
        if ws.max_row >= 1048576:
            raise ValueError("Excelblad is vol. Archiveer eerst de meetgeschiedenis")
        row = ws.max_row + 1
        for name, value in values.items():
            if name not in headers:
                raise ValueError("Kolom ontbreekt: " + name)
            cell = ws.cell(row, headers[name])
            if row > 2:
                cell._style = copy(ws.cell(row - 1, headers[name])._style)
            cell.value = value
            # Alle apparaat/netwerktekst blijft tekst, ook als deze met = begint.
            if isinstance(value, str):
                cell.data_type = "s"
            if isinstance(value, datetime):
                cell.number_format = "dd-mm-yyyy hh:mm:ss"
            if name in ("latitude", "longitude"):
                cell.number_format = "0.000000"
        for table in ws.tables.values():
            from openpyxl.utils.cell import range_boundaries, get_column_letter
            lo, first, hi, _ = range_boundaries(table.ref)
            if first == 1:
                table.ref = f"{get_column_letter(lo)}1:{get_column_letter(hi)}{row}"
                if table.autoFilter is not None:
                    table.autoFilter.ref = table.ref

    def flush(self):
        files = sorted(self.pending.glob("*.json"))[:100]
        if not files:
            return 0
        if not self.path.is_file():
            raise FileNotFoundError("Excelbestand niet gevonden: " + str(self.path))
        # Windows Excel maakt dit bestand wanneer de werkmap geopend is.
        if self.path.with_name("~$" + self.path.name).exists():
            raise PermissionError("Excelwerkmap staat open. Sluit deze om nieuwe rijen op te slaan")
        from openpyxl import load_workbook
        workbook = load_workbook(self.path)
        temporary = None
        try:
            ws = workbook[self.sheet]
            trackers = workbook["Trackers"]
            h, th = self.headers(ws), self.headers(trackers)
            for required in ("meting_id", "tracker_id", "deduplicatie_id", "latitude", "longitude", "ontvangen_op_utc", "gps_fix_op_utc", "gps_geldig"):
                if required not in h:
                    raise ValueError("Meetkolom ontbreekt: " + required)
            existing = {row[h["deduplicatie_id"] - 1] for row in ws.iter_rows(min_row=2, values_only=True)}
            tracker_map, tracker_ids = {}, set()
            for row in trackers.iter_rows(min_row=2, values_only=True):
                tracker_id = row[th["tracker_id"] - 1]
                eui = row[th["dev_eui"] - 1]
                if tracker_id in tracker_ids:
                    raise ValueError("Dubbele tracker-ID in Trackers")
                if tracker_id:
                    tracker_ids.add(tracker_id)
                if eui:
                    eui = str(eui).upper()
                    if eui in tracker_map:
                        raise ValueError("Dubbele DevEUI in Trackers")
                    tracker_map[eui] = tracker_id
            done, added = [], 0
            for file in files:
                record = json.loads(file.read_text(encoding="utf-8"))
                key = record["key"]
                if key in existing:
                    done.append(file)
                    continue
                received = utc(record["received"]).replace(tzinfo=None)
                eui = record["dev_eui"]
                tracker_id = tracker_map.get(eui)
                if not tracker_id:
                    tracker_id = "TTN-" + eui
                    if tracker_id in tracker_ids:
                        raise ValueError("Tracker-ID bestaat al met andere of ontbrekende DevEUI")
                    self.append_row(trackers, {"tracker_id": tracker_id, "dev_eui": eui,
                        "netwerkprofiel": "TTN", "in_gebruik_sinds_utc": received, "beheerstatus": "actief"})
                    tracker_map[eui] = tracker_id
                    tracker_ids.add(tracker_id)
                fix = utc(record["gps_time"]).replace(tzinfo=None) if record["gps_time"] else None
                self.append_row(ws, {"meting_id": "MET-" + key, "tracker_id": tracker_id,
                    "deduplicatie_id": key, "sessie_id": record["session"], "frame_teller": record["frame"],
                    "ontvangen_op_utc": received, "gemeten_op_utc": fix,
                    "berichttype": record.get("event_type", "periodiek"),
                    "gps_fix_op_utc": fix if record.get("gps_valid", True) else None,
                    "gps_geldig": record.get("gps_valid", True),
                    "latitude": record["latitude"], "longitude": record["longitude"],
                    "gps_satellieten": record.get("satellites"),
                    "batterij_v": record.get("battery_v"),
                    "batterijmethode": record.get("battery_method"),
                    "beweging": record.get("movement", False),
                    "rssi_dbm": record.get("rssi"), "snr_db": record.get("snr"),
                    "gateway_id": record.get("gateway_id"), "firmwareversie": "RM proto-2" if record.get("payload_version") == "RM-GPS-v2" else None,
                    "payload_versie": record["payload_version"],
                    "decode_status": "ok", "ruwe_payload_hex": record["raw_hex"]})
                existing.add(key)
                done.append(file)
                added += 1
            if added:
                if not self.backed_up:
                    backups = self.base / "backups"
                    backups.mkdir(exist_ok=True)
                    backup = backups / (self.path.stem + "_voor_start_" + uuid.uuid4().hex[:10] + ".xlsx")
                    shutil.copy2(self.path, backup)
                    self.backed_up = True
                fd, temporary = tempfile.mkstemp(dir=self.path.parent, suffix=".xlsx")
                os.close(fd)
                workbook.save(temporary)
                # Vervang pas wanneer de volledige werkmap succesvol is geschreven.
                os.replace(temporary, self.path)
            # Pas na geslaagd opslaan weggooien. Herstart dedupliceert tegen Excel.
            for file in done:
                file.unlink(missing_ok=True)
            if added:
                LOG.info("%d GPS-meting(en) opgeslagen in %s", added, self.path.name)
            return added
        finally:
            workbook.close()
            if temporary:
                Path(temporary).unlink(missing_ok=True)


def sync_dashboard_existing(database_path, dashboard_path=None, backup_dir=None):
    """Werk de ORIGINELE dashboard-demo/data/trackers.xlsx in-place bij.

    - Laat alle bestaande demo-rijen, materiaalnamen en projectzones staan.
    - Zoek fysieke tracker via de EXACTE DevEUI in kolom B.
    - Is de DevEUI niet bekend? Voeg één duidelijk herkenbare nieuwe tracker toe.
    - Neem nooit fictieve demometingen over als GPS-historie.
    - Update ontvangstmoment ook bij beweging zonder nieuwe GPS-fix.
    - Overschrijf pas na veilige back-up + geslaagde volledige opslag.
    """
    from openpyxl import load_workbook
    database_path = Path(database_path).resolve()
    if dashboard_path is None:
        dashboard_path = ROOT.parent.parent / "dashboard-demo" / "data" / "trackers.xlsx"
    dashboard_path = Path(dashboard_path).resolve()
    if backup_dir is None:
        backup_dir = ROOT / "backups"
    backup_dir = Path(backup_dir)
    if not dashboard_path.exists():
        raise FileNotFoundError("Originele dashboardwerkmap ontbreekt: " + str(dashboard_path))
    if dashboard_path.with_name("~$" + dashboard_path.name).exists():
        raise PermissionError("Sluit dashboard-demo/data/trackers.xlsx eerst in Excel")
    if not database_path.exists():
        raise FileNotFoundError("RM GPS-database ontbreekt: " + str(database_path))
    if database_path == dashboard_path:
        raise ValueError("Gebruik voor de RM-brondatabase en dashboard twee verschillende bestanden")

    def as_record_rows(ws):
        it = ws.iter_rows(values_only=True)
        cols = [str(x) if x is not None else "" for x in next(it)]
        for row in it:
            yield dict(zip(cols, row))

    def parsed_time(value):
        if isinstance(value, datetime):
            dt = value
            return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)
        if isinstance(value, str):
            try:
                dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
                return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)
            except ValueError:
                pass
        return None

    def iso_time(value):
        dt = parsed_time(value)
        return dt.isoformat(timespec="seconds").replace("+00:00", "Z") if dt else None

    def valid_fix(measurement):
        if measurement.get("gps_geldig") not in (True, 1):
            return False
        a, b = measurement.get("latitude"), measurement.get("longitude")
        return (type(a) in (float, int) and type(b) in (float, int)
                and math.isfinite(a) and math.isfinite(b) and abs(a) <= 90 and abs(b) <= 180)

    def active_assignment(rows, key, value):
        now = datetime.now(timezone.utc)
        choices = []
        for r in rows:
            if str(r.get(key) or "") != value:
                continue
            start, end = parsed_time(r.get("vanaf_utc")), parsed_time(r.get("tot_utc"))
            if start and start > now or end and end <= now:
                continue
            choices.append((start or datetime.min.replace(tzinfo=timezone.utc), r))
        return max(choices, key=lambda a: a[0])[1] if choices else None

    db = load_workbook(database_path, read_only=True, data_only=True)
    try:
        tracker_rows = list(as_record_rows(db["Trackers"]))
        measurements = {}
        for m in as_record_rows(db["Metingen"]):
            dedup = str(m.get("deduplicatie_id") or "")
            if (not dedup or dedup.upper().startswith("DEMO")
                    or str(m.get("decode_status") or "ok").lower() != "ok"):
                continue
            trk = str(m.get("tracker_id") or "")
            if trk and parsed_time(m.get("ontvangen_op_utc")):
                measurements.setdefault(trk, []).append(m)
        for rows in measurements.values():
            rows.sort(key=lambda m: parsed_time(m["ontvangen_op_utc"]), reverse=True)
        materials = {str(r["materiaal_id"]): r for r in as_record_rows(db["Materialen"]) if r.get("materiaal_id")}
        mtypes = {str(r["type_id"]): str(r.get("naam") or "") for r in as_record_rows(db["Materiaaltypen"]) if r.get("type_id")}
        links = list(as_record_rows(db["Koppelingen"]))
        placements = list(as_record_rows(db["Plaatsingen"]))
        projects = {str(r["project_id"]): r for r in as_record_rows(db["Projecten"]) if r.get("project_id")}
    finally:
        db.close()

    dashboard = load_workbook(dashboard_path)
    tmp = None
    try:
        if "Trackers" not in dashboard or "Projecten" not in dashboard:
            raise ValueError("Dashboard moet tabbladen Trackers en Projecten hebben")
        sheet = dashboard["Trackers"]
        headers = [str(c.value) if c.value is not None else "" for c in sheet[1]]
        expected = ["id", "devEui", "materiaal", "type", "project", "locatieNaam", "lat", "lon", "laatstBijgewerkt", "batterijPct", "batterijSpanning", "historyJson"]
        if headers[:12] != expected:
            raise ValueError("Dashboardkolommen zijn gewijzigd; originele trackers.xlsx verwacht")
        col = {name: ix + 1 for ix, name in enumerate(headers)}
        by_eui, by_id = {}, {}
        for row in range(2, sheet.max_row + 1):
            eui = str(sheet.cell(row, col["devEui"]).value or "").upper().strip()
            id_ = str(sheet.cell(row, col["id"]).value or "")
            if eui:
                if eui in by_eui:
                    raise ValueError("Dubbele DevEUI in dashboard: " + eui)
                by_eui[eui] = row
            if id_:
                by_id[id_] = row

        total_changed, newly_added = 0, 0
        for source_tracker in tracker_rows:
            source_id = str(source_tracker.get("tracker_id") or "")
            eui = str(source_tracker.get("dev_eui") or "").upper().strip()
            records = measurements.get(source_id, [])
            if not records or not re.fullmatch(r"[0-9A-F]{16}", eui):
                continue
            # Zonder een geldige GPS-locatie kan de huidige kaartcode geen marker tekenen.
            latest_fix = next((r for r in records if valid_fix(r)), None)
            if latest_fix is None:
                LOG.info("Tracker %s nog zonder echte GPS-fix; dashboardrij volgt zodra er GPS is", source_id)
                continue
            latest = records[0]
            new_time = iso_time(latest.get("ontvangen_op_utc"))
            if not new_time:
                continue
            row = by_eui.get(eui)
            is_new = row is None
            if is_new:
                if source_id in by_id:
                    # Nooit stilzwijgend een bestaande (demo-)ID van een andere EUI overnemen.
                    raise ValueError("Tracker-ID is al in dashboard gebruikt door een andere DevEUI: " + source_id)
                row = sheet.max_row + 1
                by_eui[eui] = row
                by_id[source_id] = row

            link = active_assignment(links, "tracker_id", source_id)
            material_id = str(link.get("materiaal_id") or "") if link else ""
            material = materials.get(material_id, {})
            placement = active_assignment(placements, "materiaal_id", material_id) if material_id else None
            project_id = str(placement.get("project_id") or "") if placement else ""
            project = projects.get(project_id, {})

            history = []
            for m in reversed([m for m in records if valid_fix(m)][:50]):
                history.append({"tijd": iso_time(m.get("ontvangen_op_utc")),
                                "plaats": "GPS via TTN", "lat": float(m["latitude"]),
                                "lon": float(m["longitude"])})
            latest_battery = next((r for r in records if type(r.get("batterij_v")) in (int, float)
                                  and 2.5 <= float(r["batterij_v"]) <= 4.4), None)
            latest_pct = next((r for r in records if type(r.get("batterij_fractie")) in (int, float)
                              and 0 <= float(r["batterij_fractie"]) <= 1), None)
            latest_type = str(latest.get("berichttype") or "").casefold()
            motion = latest_type == "beweging" or latest.get("beweging") in (True, 1)
            location_name = ("Beweging gedetecteerd (TTN)" if motion else "GPS via TTN")
            values = {
                "id": source_id if is_new else sheet.cell(row, col["id"]).value,
                "devEui": eui,
                "materiaal": str(material.get("materiaalnaam") or "Niet gekoppeld") if is_new else None,
                "type": str(mtypes.get(str(material.get("type_id") or "")) or "Onbekend") if is_new else None,
                "project": str(project.get("projectnaam") or "Onbekend") if is_new else None,
                "locatieNaam": location_name,
                "lat": float(latest_fix["latitude"]),
                "lon": float(latest_fix["longitude"]),
                "laatstBijgewerkt": new_time,
                # Batterijstatus blijft leeg als die nog niet betrouwbaar gemeten is.
                "batterijPct": int(round(float(latest_pct["batterij_fractie"]) * 100)) if latest_pct else None,
                "batterijSpanning": float(latest_battery["batterij_v"]) if latest_battery else None,
                "historyJson": json.dumps(history, ensure_ascii=False, separators=(",", ":")),
            }
            # Bij een bestaande demo-tracker behouden we diens naam, type en project.
            # Koppel de juiste echte DevEUI in dashboard Excel kolom B.
            if not is_new:
                for name in ("materiaal", "type", "project"):
                    values.pop(name)
            changed = False
            for name, value in values.items():
                cell = sheet.cell(row, col[name])
                if cell.value != value:
                    cell.value = value
                    changed = True
            if changed:
                total_changed += 1
                if is_new:
                    newly_added += 1

        if total_changed:
            backup_dir.mkdir(parents=True, exist_ok=True)
            # Eén originele back-up voordat het eerste dashboardbestand ooit wordt aangepast.
            backup_marker = backup_dir / "dashboard_origineel_veiliggesteld.txt"
            if not backup_marker.exists():
                bname = backup_dir / ("trackers_origineel_" + datetime.now().strftime("%Y%m%d_%H%M%S") + ".xlsx")
                shutil.copy2(dashboard_path, bname)
                backup_marker.write_text(str(bname), encoding="utf-8")
                LOG.info("Originele dashboard Excel veiliggesteld: %s", bname)
            fd, tmp = tempfile.mkstemp(prefix="trackers-update-", suffix=".xlsx", dir=dashboard_path.parent)
            os.close(fd)
            dashboard.save(tmp)
            os.replace(tmp, dashboard_path)
            LOG.info("trackers.xlsx bijgewerkt: %d trackerregels (%d nieuw)", total_changed, newly_added)
        else:
            LOG.info("trackers.xlsx is al actueel; bestaande rijen blijven behouden")
        return total_changed
    finally:
        dashboard.close()
        if tmp:
            Path(tmp).unlink(missing_ok=True)


def main():
    # Diagnostiek: meteen zichtbaar welk Python-bestand daadwerkelijk draait.
    print("RM GPS Python gestart:", Path(__file__).resolve(), flush=True)
    parser = argparse.ArgumentParser(description=__doc__)
    # Vind config.json naast dit script, ongeacht de huidige terminalmap.
    parser.add_argument("--config", default=str(ROOT / "config.json"))
    parser.add_argument("--import-uplink", type=Path, help="Een TTN JSON-bericht lokaal importeren")
    parser.add_argument("--flush", action="store_true", help="Alleen wachtrij verwerken en stoppen")
    parser.add_argument("--sync-dashboard", action="store_true", help="Schrijf echte TTN-metingen naar BESTAANDE trackers.xlsx")
    parser.add_argument("--recover-rejected", action="store_true", help="Herstel oude afgekeurde TTN-berichten met de ruwe base64 decoder")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    config_path = Path(args.config).resolve()
    config = json.loads(config_path.read_text(encoding="utf-8"))
    receiver = ExcelReceiver(config, config_path.parent)
    # Eén schrijvend programma op dezelfde laptop; geen netwerkdienst.
    instance = socket.socket()
    try:
        instance.bind(("127.0.0.1", int(config.get("instance_port", 45873))))
    except OSError:
        raise SystemExit("Het ontvangstprogramma draait al, of instance_port is bezet")
    client = None
    try:
        if args.import_uplink:
            record = receiver.enqueue(json.loads(args.import_uplink.read_text(encoding="utf-8")))
            LOG.info("Offline GPS-bericht ingelezen: %s (frame %d)", record["device_id"], record["frame"])
        if args.import_uplink or args.flush or args.sync_dashboard or args.recover_rejected:
            herstelde_bestanden = []
            if args.recover_rejected:
                # Eerst als normale ruwe uplinks in wachtrij zetten. Alleen na
                # geslaagd wegschrijven verplaatsen we de originele bestanden.
                for bron in sorted(receiver.rejected.glob("*.json")):
                    try:
                        event = json.loads(bron.read_text(encoding="utf-8"))
                        record = receiver.enqueue(event, config["mqtt_username"].split("@", 1)[0])
                        herstelde_bestanden.append(bron)
                        LOG.info("Herstelbaar: %s (%s)", record["device_id"], record["event_type"])
                    except (ValueError, TypeError, KeyError, OSError, json.JSONDecodeError) as exc:
                        LOG.warning("Kan %s nog niet herstellen: %s", bron.name, exc)
            toegevoegd = 0
            while any(receiver.pending.glob("*.json")):
                toegevoegd += receiver.flush()
            LOG.info("Offline verwerking klaar: %d nieuwe meting(en) toegevoegd", toegevoegd)
            sync_dashboard_existing(receiver.path)
            if herstelde_bestanden:
                archief = receiver.rejected / "hersteld"
                archief.mkdir(parents=True, exist_ok=True)
                for bron in herstelde_bestanden:
                    if bron.exists():
                        bron.rename(archief / bron.name)
                LOG.info("%d eerder afgekeurde bestanden hersteld en veilig gearchiveerd", len(herstelde_bestanden))
            return
        import paho.mqtt.client as mqtt
        username = config["mqtt_username"]
        if "VUL_" in username:
            raise ValueError("Vul mqtt_username in config.json in")
        if not os.environ.get("TTN_API_KEY"):
            LOG.info("MQTT-modus: voer nu je TTN API-key in (niet zichtbaar op scherm)")
        api_key = os.environ.get("TTN_API_KEY") or getpass.getpass("TTN API-key (invoer blijft verborgen): ")
        if not api_key.strip():
            raise ValueError("API-key is leeg")
        client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id="rm-excel-" + uuid.uuid4().hex[:12])
        client.username_pw_set(username, api_key)
        client.tls_set()
        client.reconnect_delay_set(min_delay=2, max_delay=60)

        def on_connect(c, userdata, flags, reason_code, properties):
            if reason_code.is_failure:
                LOG.error("TTN weigert verbinding: %s. Controleer MQTT-instellingen en API-key", reason_code)
                return
            topic = f"v3/{username}/devices/+/up"
            c.subscribe(topic, qos=0)
            LOG.info("Verbonden met TTN; luister naar alle trackers in de application")

        def on_message(c, userdata, message):
            # Diagnostiek: bewijs van ontvangst nog VOORDAT parsing/Excel iets doen.
            # Log GEEN volledige payload of geheimen.
            LOG.info("TTN MQTT BERICHT BINNEN: %d bytes op topic %s", len(message.payload), message.topic)
            try:
                event = json.loads(message.payload)
                up = event.get("uplink_message") or {}
                LOG.info("TTN uplink: apparaat=%s, poort=%s, frame=%s, formatter=%s",
                         (event.get("end_device_ids") or {}).get("device_id", "onbekend"),
                         up.get("f_port", "onbekend"), up.get("f_cnt", "onbekend"),
                         "JA" if isinstance(up.get("decoded_payload"), dict) else "NEE (Python decodeert zelf)")
                record = receiver.enqueue(event, username.split("@", 1)[0])
                LOG.info("TTN GEACCEPTEERD VOOR EXCEL: %s GPS=%s, lat=%s, lon=%s, type=%s",
                         record["device_id"], record["gps_valid"], record["latitude"],
                         record["longitude"], record["event_type"])
            except (ValueError, TypeError, AttributeError, KeyError) as exc:
                LOG.warning("GPS-bericht niet verwerkt: %s", exc)
                # Bewaar het originele bericht lokaal voor diagnose of latere herimport.
                try:
                    (receiver.rejected / (uuid.uuid4().hex + ".json")).write_bytes(message.payload)
                except OSError:
                    LOG.exception("Afgekeurd bericht kon niet worden bewaard")
            except OSError:
                LOG.exception("Ontvangst kon niet lokaal worden bewaard. Controleer schijfruimte")

        def on_disconnect(c, userdata, flags, reason_code, properties):
            LOG.warning("MQTT-verbinding verbroken; automatische herverbinding volgt zolang het programma draait")

        def on_subscribe(c, userdata, mid, reason_codes, properties):
            if any(code.is_failure for code in reason_codes):
                LOG.error("TTN heeft het abonnement geweigerd. Controleer username en rechten van de API-key")
            else:
                LOG.info("TTN-abonnement bevestigd; wacht op GPS-uplinks")

        client.on_connect, client.on_message, client.on_disconnect = on_connect, on_message, on_disconnect
        client.on_subscribe = on_subscribe
        client.connect_async(config["mqtt_host"], int(config.get("mqtt_port", 8883)), 60)
        client.loop_start()
        interval = max(1, float(config.get("flush_interval_seconds", 5)))
        LOG.info("Ontvangstprogramma gestart. Excel: %s. Stoppen met Ctrl+C", receiver.path)
        # Werk ook de eerdere echte metingen meteen door naar het originele dashboard.
        try:
            sync_dashboard_existing(receiver.path)
        except Exception:
            LOG.exception("Dashboardbestand kon niet worden bijgewerkt; TTN-ontvangst gaat wel door")
        while True:
            try:
                toegevoegd = receiver.flush()
                if toegevoegd:
                    try:
                        sync_dashboard_existing(receiver.path)
                    except Exception:
                        LOG.exception("Dashboard-update mislukt; voer na herstel --sync-dashboard uit")
            except (OSError, ValueError, KeyError) as exc:
                LOG.warning("Nog niet opgeslagen: %s. Ontvangen berichten blijven in wachtrij", exc)
            time.sleep(interval)
    except KeyboardInterrupt:
        LOG.info("Gestopt. Nog niet opgeslagen berichten blijven in wachtrij")
    finally:
        if client:
            client.disconnect()
            client.loop_stop()
        instance.close()


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError) as exc:
        raise SystemExit("Start mislukt: " + str(exc))
