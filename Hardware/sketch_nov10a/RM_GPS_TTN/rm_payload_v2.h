#pragma once
#include <stdint.h>
#include <math.h>
// RM-GPS v2, EU868 FPort2, 18 bytes:
// 0: versie=2; 1: flags (bit0 GPS, bit1 beweging, bit2 batterij)
// 2..5: int32 latitude micrograden BE, 6..9: int32 longitude micrograden BE
// 10..13: GPS Unix UTC uint32 BE (0=onbekend)
// 14..15: batterij mV uint16 BE (0=onbekend)
// 16: satellieten, 17: reden 1=periodiek 2=beweging 3=opstart
static inline void rmPut32(uint8_t *p, uint32_t v) {
  p[0]=uint8_t(v>>24); p[1]=uint8_t(v>>16); p[2]=uint8_t(v>>8); p[3]=uint8_t(v);
}
static inline void rmPut16(uint8_t *p, uint16_t v) {
  p[0]=uint8_t(v>>8); p[1]=uint8_t(v);
}
static inline bool rmEncodeV2(bool gpsOK, double lat, double lon, uint32_t utc,
                              bool moved, uint16_t batteryMv, uint8_t satellites,
                              uint8_t reason, uint8_t *out) {
  if (!out || reason < 1 || reason > 3) return false;
  if (gpsOK && (!isfinite(lat) || !isfinite(lon) || lat < -90.0 || lat > 90.0 ||
                lon < -180.0 || lon > 180.0)) return false;
  out[0] = 2;
  out[1] = (gpsOK ? 1 : 0) | (moved ? 2 : 0) | (batteryMv ? 4 : 0);
  rmPut32(out+2, gpsOK ? uint32_t(int32_t(llround(lat*1000000.0))) : 0);
  rmPut32(out+6, gpsOK ? uint32_t(int32_t(llround(lon*1000000.0))) : 0);
  rmPut32(out+10, gpsOK ? utc : 0);
  rmPut16(out+14, batteryMv);
  out[16] = satellites;
  out[17] = reason;
  return true;
}
