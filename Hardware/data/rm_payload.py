"""Decode the fixed RM-GPS EU868 FPort 2 binary payload; no TTN formatter required.

V1 (14 bytes): version, flags, lat_i32, lon_i32, GPS UTC u32.
V2 (18 bytes): V1 plus battery_mV_u16, satellites_u8, reason_u8.
All integer fields are big-endian. A missing fix NEVER provides new coordinates.
"""
from __future__ import annotations

import base64
import binascii
from datetime import datetime, timezone

REASONS = {1: "periodiek", 2: "beweging", 3: "opstart"}


def decode_raw_rm_payload(frm_payload: str, f_port: int) -> dict:
    if f_port != 2:
        raise ValueError("RM-GPS verwacht FPort 2")
    if not isinstance(frm_payload, str) or not frm_payload:
        raise ValueError("TTN frm_payload ontbreekt")
    try:
        raw = base64.b64decode(frm_payload, validate=True)
    except (ValueError, binascii.Error) as exc:
        raise ValueError("TTN-payload is geen geldige base64") from exc
    if len(raw) not in (14, 18) or (raw[0], len(raw)) not in ((1, 14), (2, 18)):
        raise ValueError("Onbekend RM-GPS-formaat (v1=14 bytes, v2=18 bytes)")
    version, flags = raw[0], raw[1]
    if flags & ~7 or (version == 1 and flags & ~1):
        raise ValueError("Onbekende RM-GPS-statusvlaggen")
    valid = bool(flags & 1)
    lat = int.from_bytes(raw[2:6], "big", signed=True) / 1_000_000
    lon = int.from_bytes(raw[6:10], "big", signed=True) / 1_000_000
    if valid and not (-90 <= lat <= 90 and -180 <= lon <= 180):
        raise ValueError("GPS-coordinaten buiten bereik")
    if not valid:
        lat = lon = None
    gps_epoch = int.from_bytes(raw[10:14], "big")
    gps_time = (datetime.fromtimestamp(gps_epoch, timezone.utc).isoformat(timespec="seconds")
                .replace("+00:00", "Z") if gps_epoch else None)
    result = {
        "payload_version": "RM-GPS-v" + str(version),
        "gps_valid": valid, "latitude": lat, "longitude": lon,
        "gps_time": gps_time if valid else None,
        "motion": False, "event_type": "periodiek",
        "battery_v": None, "battery_method": None,
        "gps_satellites": None,
    }
    if version == 2:
        reason = REASONS.get(raw[17])
        if reason is None:
            raise ValueError("Ongeldige RM-GPS-reden")
        battery_mv = int.from_bytes(raw[14:16], "big")
        battery_ok = bool(flags & 4) and 2500 <= battery_mv <= 4400
        result.update(
            motion=bool(flags & 2),
            event_type=reason,
            battery_v=battery_mv / 1000 if battery_ok else None,
            battery_method=("ongekalibreerde batterij-ADC" if battery_ok else None),
            gps_satellites=raw[16] or None,
        )
    return result
