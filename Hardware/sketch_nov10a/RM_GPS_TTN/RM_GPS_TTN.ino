// Heltec Wireless Tracker v1.1, EU868, OTAA, USB-testprototype.
// Vereist Heltec ESP32 board package + HELTEC ESP32 library.
// Kies Wireless Tracker, LoRaWAN Region EU868, DevEUI CUSTOM.
#include "LoRaWan_APP.h"
#include "HT_TinyGPS++.h"
#include <time.h>
#include "keys.h"
#include "gps_payload.h"

uint8_t devEui[8], appEui[8], appKey[16];
uint8_t nwkSKey[16] = {}, appSKey[16] = {}; // ABP niet gebruikt.
uint32_t devAddr = 0;
uint16_t userChannelsMask[6] = {0x00FF, 0, 0, 0, 0, 0};
LoRaMacRegion_t loraWanRegion = LORAMAC_REGION_EU868;
DeviceClass_t loraWanClass = CLASS_A;
bool overTheAirActivation = true, loraWanAdr = true, isTxConfirmed = false;
uint8_t appPort = 2, confirmedNbTrials = 1;
uint32_t appTxDutyCycle = 2UL * 60UL * 60UL * 1000UL;
// Eerste verzending na join + GPS-fix. Daarna ongeveer elke twee uur.
// Voor dagelijks gebruik: 24UL * 60UL * 60UL * 1000UL.

TinyGPSPlus gps;
const int GNSS_POWER = 3, GNSS_RX = 33, GNSS_TX = 34;
uint32_t lastNotice = 0;

int hexDigit(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return -1;
}
bool readHex(const char *s, uint8_t *out, size_t count) {
  if (strlen(s) != 2 * count) return false;
  for (size_t i = 0; i < count; ++i) {
    int a = hexDigit(s[i * 2]), b = hexDigit(s[i * 2 + 1]);
    if (a < 0 || b < 0) return false;
    out[i] = (uint8_t)((a << 4) | b);
  }
  return true;
}
uint32_t gpsUtc() {
  if (!gps.date.isValid() || !gps.time.isValid() || gps.date.age() > 5000 || gps.time.age() > 5000 || gps.date.year() < 2020) return 0;
  struct tm t = {};
  t.tm_year = gps.date.year() - 1900; t.tm_mon = gps.date.month() - 1;
  t.tm_mday = gps.date.day(); t.tm_hour = gps.time.hour();
  t.tm_min = gps.time.minute(); t.tm_sec = gps.time.second(); t.tm_isdst = 0;
  time_t epoch = mktime(&t);
  return epoch > 0 && (uint64_t)epoch <= UINT32_MAX ? (uint32_t)epoch : 0;
}
bool prepareCoordinates() {
  if (!gps.location.isValid() || gps.location.age() > 5000) return false;
  if (!encodeGps(gps.location.lat(), gps.location.lng(), gpsUtc(), appData)) return false;
  appDataSize = 14;
  Serial.printf("GPS gereed: %.6f, %.6f. LoRaWAN verzending aangevraagd.\n", gps.location.lat(), gps.location.lng());
  return true;
}
void setup() {
  Serial.begin(115200);
  delay(1200);
  if (!readHex(TTN_DEV_EUI, devEui, 8) || !readHex(TTN_JOIN_EUI, appEui, 8) || !readHex(TTN_APP_KEY, appKey, 16)) {
    Serial.println("Vul eerst DevEUI, JoinEUI en AppKey in keys.h in.");
    while (true) delay(1000);
  }
#if (LORAWAN_DEVEUI_AUTO)
  Serial.println("Kies Tools > LoRaWAN DevEUI > CUSTOM en upload opnieuw.");
  while (true) delay(1000);
#endif
  Mcu.begin(HELTEC_BOARD, SLOW_CLK_TPYE);
  setenv("TZ", "UTC0", 1); tzset();
  pinMode(GNSS_POWER, OUTPUT); digitalWrite(GNSS_POWER, HIGH);
  Serial1.setRxBufferSize(2048);
  Serial1.begin(115200, SERIAL_8N1, GNSS_RX, GNSS_TX);
  Serial.println("Start GPS + TTN OTAA. Test buiten met beide antennes aangesloten.");
}
void loop() {
  while (Serial1.available()) gps.encode(Serial1.read());
  switch (deviceState) {
    case DEVICE_STATE_INIT:
      LoRaWAN.init(loraWanClass, loraWanRegion);
      LoRaWAN.setDefaultDR(3);
      break;
    case DEVICE_STATE_JOIN:
      LoRaWAN.join();
      break;
    case DEVICE_STATE_SEND:
      if (!prepareCoordinates()) {
        if (millis() - lastNotice >= 10000) {
          lastNotice = millis();
          Serial.printf("Wachten op verse GPS-fix. NMEA tekens: %lu\n", (unsigned long)gps.charsProcessed());
        }
        delay(5);
        break;
      }
      LoRaWAN.send();
      deviceState = DEVICE_STATE_CYCLE;
      break;
    case DEVICE_STATE_CYCLE:
      txDutyCycleTime = appTxDutyCycle + randr(-APP_TX_DUTYCYCLE_RND, APP_TX_DUTYCYCLE_RND);
      LoRaWAN.cycle(txDutyCycleTime);
      deviceState = DEVICE_STATE_SLEEP;
      break;
    case DEVICE_STATE_SLEEP:
      LoRaWAN.sleep(loraWanClass);
      break;
    default:
      deviceState = DEVICE_STATE_INIT;
      break;
  }
}
