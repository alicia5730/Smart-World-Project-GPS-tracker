#pragma once
#include <stdint.h>
#include <math.h>
// RM-GPS-v1: versie(1), flags(1), lat(4), lon(4), GPS Unix UTC(4).
// Signed coordinaten in miljoensten van een graad; alles big endian.
inline void put32(uint8_t *dst, uint32_t value) {
  for (int i = 0; i < 4; ++i) dst[i] = (uint8_t)(value >> (24 - i * 8));
}
inline bool encodeGps(double lat, double lon, uint32_t utc, uint8_t *out) {
  if (!isfinite(lat) || !isfinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return false;
  out[0] = 1;
  out[1] = 1; // bit 0: geldige, verse GPS-fix.
  put32(out + 2, (uint32_t)(int32_t)llround(lat * 1000000.0));
  put32(out + 6, (uint32_t)(int32_t)llround(lon * 1000000.0));
  put32(out + 10, utc); // 0 betekent tijd onbekend.
  return true;
}
