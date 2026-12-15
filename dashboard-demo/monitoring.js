'use strict';

// Detecteer alleen bevestigde wijzigingen op basis van ontvangen GPS-locaties.
// Kleine GPS-schommelingen vallen binnen de ingestelde drempel.
const DEFAULT_MOVEMENT_METERS = 15;
const DEFAULT_HEALTH_HOURS = 30;
const EARTH_RADIUS_METERS = 6371000;

function distanceMeters(aLat, aLon, bLat, bLon) {
  const rad = (x) => x * Math.PI / 180;
  const dLat = rad(bLat - aLat), dLon = rad(bLon - aLon);
  const x = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function validCoordinates(lat, lon) {
  return lat !== null && lat !== undefined && lon !== null && lon !== undefined &&
    Number.isFinite(Number(lat)) && Number.isFinite(Number(lon)) &&
    Math.abs(Number(lat)) <= 90 && Math.abs(Number(lon)) <= 180 &&
    !(Number(lat) === 0 && Number(lon) === 0);
}

function healthStatus(lastContact, now = Date.now(), limitHours = DEFAULT_HEALTH_HOURS) {
  if (!lastContact || !Number.isFinite(Date.parse(lastContact))) return 'unknown';
  return now - Date.parse(lastContact) > limitHours * 3600000 ? 'inactive' : 'active';
}

function outsideZone(project, lat, lon) {
  if (!project || !validCoordinates(lat, lon)) return null;
  return distanceMeters(Number(project.lat), Number(project.lon), Number(lat), Number(lon)) >
    Number(project.radius_km) * 1000;
}

module.exports = { DEFAULT_MOVEMENT_METERS, DEFAULT_HEALTH_HOURS, distanceMeters,
  validCoordinates, healthStatus, outsideZone };
