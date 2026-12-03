"""TTN MQTT uplinks naar de bestaande RM Excelwerkmap. Python 3.10+.

TTN_API_KEY wordt interactief gevraagd of uit een omgevingsvariabele gelezen.
Voor testen zonder TTN: --import-uplink voorbeeld_uplink.json
Er wordt geen project-, materiaal- of batterijinformatie toegevoegd.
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
    if not isinstance(data, dict):
        raise ValueError("decoded_payload ontbreekt. Stel eerst de TTN-decoder in")
    if data.get("gps_valid") is not True:
        raise ValueError("Geen expliciet geldige GPS-fix")
    lat = coordinate(data.get("latitude"), 90)
    lon = coordinate(data.get("longitude"), 180)
    received = up.get("received_at") or event.get("received_at")
    utc(received)
    fix_time = data.get("gps_time")
    if fix_time is not None:
        fix = utc(fix_time)
        if fix.timestamp() > utc(received).timestamp() + 300:
            raise ValueError("GPS-tijd ligt in de toekomst")
    counter = up.get("f_cnt")
    if type(counter) is not int or counter < 0:
        raise ValueError("Frame teller ontbreekt of is ongeldig")
    session = up.get("session_key_id")
    raw = up.get("frm_payload", "")
    # Ontbrekende sessie: gebruik de stabiele TTN-ontvangsttijd als extra sleutel.
    identity = [application, eui, session or received, counter, raw]
    key = hashlib.sha256(json.dumps(identity, separators=(",", ":")).encode()).hexdigest()
    return {"key": key, "dev_eui": eui, "device_id": device, "session": session,
            "frame": counter, "received": received, "gps_time": fix_time,
            "latitude": lat, "longitude": lon,
            "payload_version": data.get("payload_version", ""),
            "raw_hex": base64.b64decode(raw, validate=True).hex().upper() if raw else ""}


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
                    "ontvangen_op_utc": received, "gemeten_op_utc": fix, "berichttype": "periodiek",
                    "gps_fix_op_utc": fix, "gps_geldig": True, "latitude": record["latitude"],
                    "longitude": record["longitude"], "payload_versie": record["payload_version"],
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", default="config.json")
    parser.add_argument("--import-uplink", type=Path, help="Een TTN JSON-bericht lokaal importeren")
    parser.add_argument("--flush", action="store_true", help="Alleen wachtrij verwerken en stoppen")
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
            receiver.enqueue(json.loads(args.import_uplink.read_text(encoding="utf-8")))
        if args.import_uplink or args.flush:
            while any(receiver.pending.glob("*.json")):
                receiver.flush()
            return
        import paho.mqtt.client as mqtt
        username = config["mqtt_username"]
        if "VUL_" in username:
            raise ValueError("Vul mqtt_username in config.json in")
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
            try:
                event = json.loads(message.payload)
                record = receiver.enqueue(event, username.split("@", 1)[0])
                LOG.info("Ontvangen: %s: %.6f, %.6f", record["device_id"], record["latitude"], record["longitude"])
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
        while True:
            try:
                receiver.flush()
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
