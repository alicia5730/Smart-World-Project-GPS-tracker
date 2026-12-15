// Persistent, per-DevEUI position-change alerts for Cloudflare D1.
// Do NOT treat every tiny GPS variation as physical movement.
// Require two consecutive, consistent fixes >= 10m from the last confirmed baseline.
// Independent of LIS motion event and project geofence.
export const MOVEMENT_THRESHOLD_M = 10;
const CONFIRM_WITHIN_M = 10;
const MIN_SATELLITES = 5;

export function distanceMeters(latA, lonA, latB, lonB) {
  if (![latA,lonA,latB,lonB].every(Number.isFinite)) return null;
  const rad = Math.PI / 180;
  const dLat = (latB - latA) * rad, dLon = (lonB - lonA) * rad;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(latA * rad) * Math.cos(latB * rad) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

export function assessPositionChange(previous, next) {
  if (!previous) return { action:'initialize' };
  const last = Date.parse(previous.last_received_at);
  const current = Date.parse(next.received_at);
  if (!Number.isFinite(current) || !Number.isFinite(last) || current <= last)
    return { action:'ignore' }; // idempotent and out-of-order protection
  const meters = distanceMeters(Number(previous.baseline_lat),Number(previous.baseline_lon),
    next.latitude,next.longitude);
  if (meters === null) return { action:'ignore' };
  if (meters < MOVEMENT_THRESHOLD_M) return { action:'stable' };
  const hasCandidate = previous.candidate_lat != null && previous.candidate_lon != null &&
    previous.candidate_at != null && Date.parse(previous.candidate_at) < current;
  const consistent = hasCandidate && distanceMeters(Number(previous.candidate_lat),
    Number(previous.candidate_lon),next.latitude,next.longitude) <= CONFIRM_WITHIN_M;
  return consistent
    ? { action:'alert',meters:Math.round(meters) }
    : { action:'candidate' };
}

export async function recordPositionChange(db, packet) {
  // Earlier firmware or no-fix packets should never produce movement alerts.
  if (!packet.gps_valid || !Number.isFinite(packet.latitude) || !Number.isFinite(packet.longitude))
    return;
  if (packet.payload_version === 'RM-GPS-v2' &&
      (!Number.isInteger(packet.satellites) || packet.satellites < MIN_SATELLITES))
    return;
  const previous = await db.prepare('SELECT * FROM tracker_movement_state WHERE dev_eui=?')
    .bind(packet.dev_eui).first();
  const verdict = assessPositionChange(previous, packet);
  if (verdict.action === 'ignore') return;
  if (verdict.action === 'initialize') {
    await db.prepare(`INSERT OR IGNORE INTO tracker_movement_state
      (dev_eui,baseline_lat,baseline_lon,last_received_at) VALUES(?,?,?,?)`)
      .bind(packet.dev_eui,packet.latitude,packet.longitude,packet.received_at).run();
    return;
  }
  if (verdict.action === 'stable') {
    await db.prepare(`UPDATE tracker_movement_state SET last_received_at=?,
      candidate_lat=NULL,candidate_lon=NULL,candidate_at=NULL
      WHERE dev_eui=? AND last_received_at=?`)
      .bind(packet.received_at,packet.dev_eui,previous.last_received_at).run();
    return;
  }
  if (verdict.action === 'candidate') {
    await db.prepare(`UPDATE tracker_movement_state SET last_received_at=?,
      candidate_lat=?,candidate_lon=?,candidate_at=?
      WHERE dev_eui=? AND last_received_at=?`)
      .bind(packet.received_at,packet.latitude,packet.longitude,packet.received_at,
        packet.dev_eui,previous.last_received_at).run();
    return;
  }
  // Recording the alert and moving its reference are performed together.
  // Retried TTN webhook envelopes have the same dedup_key.
  await db.batch([
    db.prepare(`UPDATE tracker_movement_state
      SET baseline_lat=?,baseline_lon=?,last_received_at=?,
        candidate_lat=NULL,candidate_lon=NULL,candidate_at=NULL,
        last_alert_at=?,last_alert_distance_m=?
      WHERE dev_eui=? AND last_received_at=?`)
      .bind(packet.latitude,packet.longitude,packet.received_at,packet.received_at,
        verdict.meters,packet.dev_eui,previous.last_received_at),
    db.prepare(`INSERT OR IGNORE INTO tracker_movement_alerts
      (dedup_key,dev_eui,received_at,gps_time,from_lat,from_lon,to_lat,to_lon,distance_m)
      SELECT ?,?,?,?,?,?,?,?,?
      WHERE EXISTS (SELECT 1 FROM tracker_movement_state
        WHERE dev_eui=? AND last_received_at=? AND last_alert_at=?)`)
      .bind(packet.dedup_key,packet.dev_eui,packet.received_at,packet.gps_time,
        previous.baseline_lat,previous.baseline_lon,packet.latitude,packet.longitude,verdict.meters,
        packet.dev_eui,packet.received_at,packet.received_at)
  ]);
}
