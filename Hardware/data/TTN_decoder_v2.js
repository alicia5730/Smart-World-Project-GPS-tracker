// RM-GPS v1/v2 TTN uplink formatter (The Things Stack).
// ECMAScript 5.1 compatible (no const, let, arrow functions, imports).
// Optioneel: Python decodeert v1/v2 ook zelf via frm_payload.
// FPort 2: v1 14 bytes; v2 18 bytes. Nooit GPS=NEE als (0,0) tonen.
function decodeUplink(input) {
  var b = input.bytes || [];
  if (input.fPort !== 2) return { errors: ['Verwacht FPort 2'] };
  var v = b[0];
  if (!((v === 1 && b.length === 14) || (v === 2 && b.length === 18))) {
    return { errors: ['Onbekend RM-GPS binaire payload'] };
  }
  var flags = b[1];
  if (flags & ~7 || (v === 1 && (flags & ~1))) {
    return { errors: ['Onbekende statusvlaggen'] };
  }
  function u32(i) {
    return ((b[i] * 0x1000000) + (b[i+1] << 16) +
      (b[i+2] << 8) + b[i+3]) >>> 0;
  }
  function signed32(i) {
    return u32(i) | 0;
  }
  var valid = !!(flags & 1);
  var lat = signed32(2) / 1000000;
  var lon = signed32(6) / 1000000;
  if (valid && (Math.abs(lat) > 90 || Math.abs(lon) > 180)) {
    return { errors: ['GPS buiten bereik'] };
  }
  var utc = u32(10);
  var data = {
    payload_version: 'RM-GPS-v' + v,
    gps_valid: valid,
    latitude: valid ? lat : null,
    longitude: valid ? lon : null,
    gps_time: valid && utc ? new Date(utc * 1000).toISOString() : null,
    motion: false,
    event_type: 'periodiek',
    battery_v: null,
    battery_method: null,
    gps_satellites: null
  };
  if (v === 2) {
    var reasons = {1:'periodiek',2:'beweging',3:'opstart'};
    var reason = reasons[b[17]];
    if (!reason) return { errors: ['Ongeldige event reason'] };
    var mv = (b[14] << 8) + b[15];
    var validBattery = !!(flags & 4) && mv >= 2500 && mv <= 4400;
    data.motion = !!(flags & 2);
    data.event_type = reason;
    data.battery_v = validBattery ? mv / 1000 : null;
    data.battery_method = validBattery ? 'ongekalibreerde batterij-ADC' : null;
    data.gps_satellites = b[16] || null;
  }
  return { data: data };
}
