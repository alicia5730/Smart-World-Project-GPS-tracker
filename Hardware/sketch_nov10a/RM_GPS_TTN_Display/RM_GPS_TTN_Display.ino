/*
 * RM-GPS-Display-v3: standalone GPS/TTN + live 160x80 TFT (4 pages)
 * RM Verkeerstechniek - Heltec Wireless Tracker V1.1 + LIS2DW12 (I2C).
 *
 * USB PROTOTYPE: continu sensor poll; beweging -> zo snel mogelijk TTN-v2
 * bericht (ook zonder GPS-fix). Na beweging volgt een GPS-update zodra een
 * nieuwe fix is verkregen en radio/TTN dit toelaten. Zonder beweging iedere
 * 12 uur een periodiek rapport, ONAFHANKELIJK van beweging.
 * TTN FPort 2; 18-byte binaire payload inclusief ruwe batterijspanning.
 *
 * Belangrijk: USB_TESTMODUS=false heeft GEEN beweging-detectie in slaapstand.
 * Voor productie zijn LIS2DW12 INT1 + ESP32 wake/power budget nodig.
 * Geen garanties over tijdige radiotransmissie (EU868 duty cycle).
 *
 * LIS2DW12: 3V3, GND, SDA=GPIO4, SCL=GPIO5, SA0=HIGH (I2C 0x19).
 * Bij SA0=LOW is adres 0x18; de firmware herkent beide.
 */
#include <Arduino.h>
#include <Wire.h>
#include <time.h>
#include <string.h>
#include "LoRaWan_APP.h"
#include "HT_TinyGPS++.h"
#include "HT_st7735.h"
#include "rm_payload_v2.h"
// Supports screen/GPS-only debugging without TTN keys.h. No credentials in Git.
#if __has_include("keys.h")
#define RM_LOCAL_KEYS_PRESENT 1
#include "keys.h"
#else
#define RM_LOCAL_KEYS_PRESENT 0
static const char* TTN_DEV_EUI = "";
static const char* TTN_JOIN_EUI = "";
static const char* TTN_APP_KEY = "";
#endif

// Ook bij foutieve TTN-configuratie moet USB-identificatie blijven werken.
void pollUsbDiscovery();

// Device label is local to the screen. Dashboard name/project is linked by DevEUI.
static const char TRACKER_NAME[] = "RM-TRACKER-001";
static const uint8_t SCREEN_BUTTON_PIN = 0;  // BOOT/PRG (press only after power-on)
static const uint8_t SCREEN_BACKLIGHT_PIN = 21; // V1.1 TFT only; GPIO3 also powers GPS
static const uint32_t SCREEN_ON_MS = 30000UL;  // auto-off after local/downlink request
static const uint8_t SCREEN_DOWNLINK_PORT = 3;
static const uint8_t SCREEN_PAGES = 4;
static const uint32_t SCREEN_REFRESH_MS = 1800UL;
// During the LoRaWAN join the TFT redraws less often to avoid long SPI work
// near RX1/RX2 windows. This changes neither GPS UART nor the 4 TFT pages.
static const uint32_t SCREEN_JOIN_REFRESH_MS = 10000UL;
static const uint32_t SCREEN_PAGE_MS = 8000UL;
static const uint32_t BATTERY_REFRESH_MS = 12000UL;
static const bool USB_TESTMODUS = true;  // continuous motion/screen, not low-power
// A/B GPS troubleshooting: set true to stop TFT SPI/updates; GPS GPIO3 stays HIGH.
// Compare true/false outdoors, at same place. Never leave TFT off unintentionally.
static const bool GPS_DIAG_TFT_OFF = false;
// A/B step 2: when display is enabled, start TFT only after OTAA join and
// the first uplink/request have settled. The screen SPI may disrupt SX1262 RX.
static const bool TFT_START_AFTER_JOIN = true;
static const uint32_t TFT_POST_JOIN_DELAY_MS = 15000UL;
// 2 geplande berichten per 24 uur; beweging reset de timer NIET.
static const uint32_t REPORT_12H = 12UL * 60UL * 60UL * 1000UL;
static const uint32_t GPS_WAIT_MAX = 180000UL;
static const uint32_t FOLLOWUP_MIN_GAP = 180000UL;  // afzonderlijke GPS-follow-up
static const uint32_t RADIO_BUSY_GAP = 12000UL;     // wacht RX1/RX2 af
static const uint32_t MOTION_REARM_IDLE = 30000UL;  // 1 alarm per bewegingsperiode
static const uint32_t SENSOR_SAMPLE_MS = 250UL;
static const int32_t MOTION_THRESHOLD = 1200;
static const uint8_t GPS_POWER = 3, GPS_RX = 33, GPS_TX = 34;
static const uint8_t LIS_SDA = 4, LIS_SCL = 5;
static const uint8_t BAT_READ = 1, BAT_ENABLE = 2;
// Batterijpercentage en waarschuwingen
static const int BAT_LOW_PERCENT = 20;
static const int BAT_CRITICAL_PERCENT = 10;

static const float BAT_CALIBRATION_FACTOR = 1.0f;

int cachedBatteryPercent = -1;

uint8_t devEui[8] = {}, appEui[8] = {}, appKey[16] = {};
uint8_t nwkSKey[16] = {}, appSKey[16] = {};
uint32_t devAddr = 0;
uint16_t userChannelsMask[6] = { 0x00FF, 0, 0, 0, 0, 0 };
LoRaMacRegion_t loraWanRegion = LORAMAC_REGION_EU868;
DeviceClass_t loraWanClass = CLASS_A;
bool overTheAirActivation = true, loraWanAdr = true, isTxConfirmed = false;
uint8_t appPort = 2, confirmedNbTrials = 1;
uint32_t appTxDutyCycle = REPORT_12H;

extern TimerEvent_t TxNextPacketTimer;

TinyGPSPlus gps;
uint8_t lisAddress = 0x19;
bool sensorOK = false, prevSample = false, motionActive = false;
bool movementPending = false, gpsFollowupPending = false;
bool firstReport = true, gpsWaitActive = false;
bool periodicDue = false, immediateSendRequested = false;
bool lastFixState = false;
uint8_t reasonToSend = 3, moveSamples = 0, sensorFailures = 0;
int16_t oldX = 0, oldY = 0, oldZ = 0;
uint32_t lastMotionAt = 0, movementDetectedAt = 0, lastSampleAt = 0, lastRecoveryAt = 0;
uint32_t lastSendAt = 0, lastPeriodicAt = 0, lastValidGpsAt = 0, gpsFollowupAfter = 0;
uint32_t gpsWaitAt = 0, lastNoticeAt = 0, lastFixNoticeAt = 0;
uint32_t lastSensorEventLogAt = 0;
bool hasSentAny = false;
// Local TFT overview and diagnostics: never claim TTN/database delivery from Tx request.
HT_st7735 display;
bool ttnConfigOK = false, buttonDownBefore = false;
bool screenRequested = false, screenVisible = false;
uint32_t screenUntil = 0;
volatile int8_t pendingScreenCommand = -1;

// FPort 3, D1 01 = 30 sec tonen, D1 00 = uit. Alleen toestand opslaan
// in LoRaWAN RX callback; TFT/SPI nooit tijdens RX1/RX2 bedienen.
extern "C" void downLinkDataHandle(McpsIndication_t *message) {
  if (!message || !message->RxData || message->Port != SCREEN_DOWNLINK_PORT ||
      message->BufferSize != 2 || message->Buffer[0] != 0xD1 ||
      message->Buffer[1] > 1) return;
  pendingScreenCommand = int8_t(message->Buffer[1]);
}


uint8_t screenPage = 0, lastTxReason = 0;
uint16_t cachedBatteryMv = 0;
uint32_t lastScreenAt = 0, lastPageAt = 0, lastButtonAt = 0;
uint32_t lastBatteryRead = 0, lastOverviewLog = 0, txRequestCount = 0;
uint32_t lastMacRetryAt = 0, lastMacRetryNoticeAt = 0;
static const uint32_t MAC_RETRY_GAP_MS = 3000UL;
uint32_t lastTtnJoinWaitLog = 0;
bool lastTtnJoinSeen = false;
bool tftInitialized = false;
uint32_t tftJoinedAt = 0;
void startTftOnce();
void screenBacklight(bool enabled) {
  screenVisible = enabled;
  digitalWrite(SCREEN_BACKLIGHT_PIN, enabled ? HIGH : LOW);
  if (enabled) {
    screenUntil = millis() + SCREEN_ON_MS;
    lastScreenAt = 0;
  }
}

int nibble(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}
bool readKey(const char* txt, uint8_t* dst, size_t count) {
  if (!txt || strlen(txt) != count * 2) return false;
  for (size_t i = 0; i < count; i++) {
    int a = nibble(txt[i * 2]), b = nibble(txt[i * 2 + 1]);
    if (a < 0 || b < 0) return false;
    dst[i] = uint8_t((a << 4) | b);
  }
  return true;
}
bool lisWrite(uint8_t reg, uint8_t value) {
  Wire.beginTransmission(lisAddress);
  Wire.write(reg);
  Wire.write(value);
  return Wire.endTransmission() == 0;
}
bool lisRead(uint8_t reg, uint8_t* dst, uint8_t count) {
  Wire.beginTransmission(lisAddress);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(lisAddress, count) != count) return false;
  for (uint8_t i = 0; i < count; i++) dst[i] = Wire.read();
  return true;
}
bool setupLis() {
  Wire.end();
  Wire.begin(LIS_SDA, LIS_SCL);
  Wire.setClock(100000);
  Wire.setTimeOut(40);
  for (uint8_t address : { uint8_t(0x19), uint8_t(0x18) }) {
    lisAddress = address;
    uint8_t id = 0;
    if (lisRead(0x0F, &id, 1) && id == 0x44) {
      // BDU + automatic address increment; 50Hz low power.
      if (lisWrite(0x21, 0x0C) && lisWrite(0x20, 0x40)) {
        prevSample = false;
        moveSamples = 0;
        sensorFailures = 0;
        Serial.printf("LIS2DW12 verbonden: 0x%02X / WHO_AM_I=0x44\n", lisAddress);
        return true;
      }
    }
  }
  return false;
}
void checkMovement() {
  if (!USB_TESTMODUS) return;  // diepe slaap kan deze draden niet als wake-bron gebruiken
  uint32_t now = millis();
  if (uint32_t(now - lastSampleAt) < SENSOR_SAMPLE_MS) return;
  lastSampleAt = now;
  if (!sensorOK) {
    if (lastRecoveryAt == 0 || uint32_t(now - lastRecoveryAt) >= 5000) {
      lastRecoveryAt = now;
      sensorOK = setupLis();
      if (!sensorOK) Serial.println("LIS2DW12 niet bereikbaar (3V3/GND/SDA/SCL)");
    }
    return;
  }
  uint8_t b[6];
  if (!lisRead(0x28, b, 6)) {
    prevSample = false;
    moveSamples = 0;
    if (++sensorFailures >= 5) {
      sensorOK = false;
      lastRecoveryAt = now;
      Serial.println("LIS2DW12 I2C fout; opnieuw initialiseren...");
    }
    return;
  }
  sensorFailures = 0;
  int16_t x = int16_t((uint16_t(b[1]) << 8) | b[0]);
  int16_t y = int16_t((uint16_t(b[3]) << 8) | b[2]);
  int16_t z = int16_t((uint16_t(b[5]) << 8) | b[4]);
  if (prevSample) {
    int32_t delta = labs(int32_t(x) - oldX) + labs(int32_t(y) - oldY) + labs(int32_t(z) - oldZ);
    if (delta > MOTION_THRESHOLD) {
      lastMotionAt = now;
      if (!motionActive) {
        if (++moveSamples >= 2) {
          motionActive = true;
          movementPending = true;
          movementDetectedAt = now;
          gpsFollowupPending = true;
          gpsFollowupAfter = now;  // GPS-fix moet NA bewegingsdetectie zijn
          Serial.printf("BEWEGING: vastgelegd; TTN bericht zodra join en radioregels dit toelaten (delta=%ld)\n", long(delta));
        }
      } else if (uint32_t(now - lastSensorEventLogAt) > 5000) {
        lastSensorEventLogAt = now;
        Serial.printf("Nog in beweging (delta=%ld)\n", long(delta));
      }
    } else {
      moveSamples = 0;
      if (motionActive && uint32_t(now - lastMotionAt) >= MOTION_REARM_IDLE) {
        motionActive = false;
        Serial.println("30s stilstand: nieuwe beweging kan weer een alarm geven");
      }
    }
  }
  oldX = x;
  oldY = y;
  oldZ = z;
  prevSample = true;
}
void pollGps() {
  while (Serial1.available()) gps.encode(Serial1.read());
  if (gps.location.isValid() && gps.location.isUpdated() && gps.location.age() <= 5000)
    lastValidGpsAt = millis();
  bool fresh = gps.location.isValid() && gps.location.age() <= 5000;
  if (fresh && !lastFixState) {
    Serial.printf("GPS FIX: %.6f, %.6f, satellieten=%lu\n",
                  gps.location.lat(), gps.location.lng(), gps.satellites.value());
  }
  lastFixState = fresh;
  uint32_t now = millis();
  if (gpsFollowupPending && uint32_t(now - lastFixNoticeAt) >= 15000) {
    lastFixNoticeAt = now;
    Serial.printf("GPS-follow-up: vers=%s, satellieten=%lu, NMEA=%lu, checksumOK=%lu, checksumFOUT=%lu, fixZinnen=%lu\n",
                  fresh ? "JA" : "NEE", gps.satellites.value(), (unsigned long)gps.charsProcessed(),
                  (unsigned long)gps.passedChecksum(), (unsigned long)gps.failedChecksum(),
                  (unsigned long)gps.sentencesWithFix());
  }
}
bool gpsFresh() {
  return gps.location.isValid() && gps.location.age() <= 5000;
}
uint32_t gpsUtc() {
  if (!gpsFresh() || !gps.date.isValid() || !gps.time.isValid()
      || gps.date.age() > 5000 || gps.time.age() > 5000 || gps.date.year() < 2020)
    return 0;
  struct tm t = {};
  t.tm_year = gps.date.year() - 1900;
  t.tm_mon = gps.date.month() - 1;
  t.tm_mday = gps.date.day();
  t.tm_hour = gps.time.hour();
  t.tm_min = gps.time.minute();
  t.tm_sec = gps.time.second();
  time_t epoch = mktime(&t);
  return epoch > 0 && uint64_t(epoch) <= UINT32_MAX ? uint32_t(epoch) : 0;
}
uint16_t batteryMv() {
  // Heltec V1.1: GPIO2 schakelt de spanningsdeler, GPIO1 leest VBAT.
  // Een mediaan van 5 ADC-samples dempt uitschieters; NIET GEKALIBREERD.
  pinMode(BAT_ENABLE, OUTPUT);
  digitalWrite(BAT_ENABLE, HIGH);
  delay(15);
  analogSetPinAttenuation(BAT_READ, ADC_11db);
  uint16_t samples[5];
  for (uint8_t i = 0; i < 5; ++i) {
    samples[i] = uint16_t(analogReadMilliVolts(BAT_READ));
    delay(2);
  }
  digitalWrite(BAT_ENABLE, LOW);
  for (uint8_t i = 1; i < 5; ++i) {
    uint16_t value = samples[i];
    int8_t j = int8_t(i) - 1;
    while (j >= 0 && samples[j] > value) {
      samples[j + 1] = samples[j];
      --j;
    }
    samples[j + 1] = value;
  }
  uint32_t mV = uint32_t(lroundf(float(samples[2]) * 4.9f));
  Serial.printf(
    "BAT DEBUG: ADC=%u mV, BEREKEND=%lu mV\n",
    unsigned(samples[2]),
    (unsigned long)mV
  );
  return mV >= 2500 && mV <= 4400 ? uint16_t(mV) : 0;
}
bool joined() {
  MibRequestConfirm_t mib = {};
  mib.Type = MIB_NETWORK_JOINED;
  return LoRaMacMibGetRequestConfirm(&mib) == LORAMAC_STATUS_OK && mib.Param.IsNetworkJoined;
}
int batteryPercentage(uint16_t batteryMv) {
  if (batteryMv < 2500 || batteryMv > 4400) {
    return -1;
  }

  float voltage = batteryMv * BAT_CALIBRATION_FACTOR;

  // Indicatieve ontlaadcurve voor een 1S Li-ion/LiPo
  static const uint16_t voltages[] = {
    3300, 3500, 3600, 3700, 3750,
    3800, 3850, 3900, 4000, 4100, 4200
  };

  static const uint8_t percentages[] = {
    0, 5, 10, 20, 30,
    40, 50, 60, 75, 90, 100
  };

  const int count = sizeof(voltages) / sizeof(voltages[0]);

  if (voltage <= voltages[0]) return 0;
  if (voltage >= voltages[count - 1]) return 100;

  for (int i = 1; i < count; i++) {
    if (voltage <= voltages[i]) {
      float fraction =
        (voltage - voltages[i - 1]) /
        (voltages[i] - voltages[i - 1]);

      return int(lroundf(
        percentages[i - 1] +
        fraction * (percentages[i] - percentages[i - 1])
      ));
    }
  }

  return -1;
}

const char* batteryStatus(int percentage) {
  if (percentage < 0) return "ONBEKEND";
  if (percentage <= BAT_CRITICAL_PERCENT) return "KRITIEK";
  if (percentage <= BAT_LOW_PERCENT) return "LAAG";
  if (percentage <= 50) return "MATIG";

  return "GOED";
}

bool buildFrame(uint8_t reason) {
  bool fix = gpsFresh();
  uint8_t sats = (gps.satellites.isValid() && gps.satellites.age() <= 10000)
                   ? uint8_t(min(255UL, gps.satellites.value()))
                   : 0;
  const uint16_t measuredBatteryMv = batteryMv();
  if (!rmEncodeV2(fix, fix ? gps.location.lat() : 0, fix ? gps.location.lng() : 0,
                  gpsUtc(), reason == 2, measuredBatteryMv, sats, reason, appData)) return false;
  appDataSize = 18;
  Serial.printf("Payload v2: reden=%u, GPS=%s, beweging=%s, batterij=%u mV (ruw), %u bytes\n",
                reason, fix ? "JA" : "NEE", reason == 2 ? "JA" : "NEE",
                unsigned(measuredBatteryMv), unsigned(appDataSize));
  if (fix) Serial.printf("LOCATIE %.6f, %.6f\n", gps.location.lat(), gps.location.lng());
  return true;
}
void requestImmediateSend(uint8_t reason) {
  // LoRaMAC gebruikt dezelfde timer voor de volgende geplande uitzending.
  TimerStop(&TxNextPacketTimer);
  immediateSendRequested = true;
  reasonToSend = reason;
  gpsWaitActive = false;
  deviceState = DEVICE_STATE_SEND;
}

void updateBatteryScreen() {
  const uint32_t now = millis();

  if (lastBatteryRead &&
      uint32_t(now - lastBatteryRead) < BATTERY_REFRESH_MS) {
    return;
  }

  lastBatteryRead = now;
  cachedBatteryMv = batteryMv();
  cachedBatteryPercent = batteryPercentage(cachedBatteryMv);

  Serial.printf(
    "BAT STATUS: %u mV | Percentage=%d%% | Status=%s\n",
    unsigned(cachedBatteryMv),
    cachedBatteryPercent,
    batteryStatus(cachedBatteryPercent)
  );

  if (cachedBatteryPercent >= 0 &&
      cachedBatteryPercent <= BAT_CRITICAL_PERCENT) {
    Serial.println("WAARSCHUWING: batterij kritiek!");
  } else if (cachedBatteryPercent >= 0 &&
             cachedBatteryPercent <= BAT_LOW_PERCENT) {
    Serial.println("WAARSCHUWING: batterij bijna leeg!");
  }
}

void displayLine(uint8_t line, String s, uint16_t color = ST7735_WHITE) {
  // 160 pixels / Font_7x10 width: max 21 characters without line wrapping.
  if (s.length() > 21) s.remove(21);
  display.st7735_write_str(0, uint16_t(line) * 10, s, Font_7x10, color, ST7735_BLACK);
}
String lastTxAgo() {
  return hasSentAny ? String((millis() - lastSendAt) / 1000UL) + "s" : "--";
}
String txReason() {
  switch (lastTxReason) {
    case 1: return "LOC/PER";
    case 2: return "MOTION";
    case 3: return "START";
    default: return "--";
  }
}
void pollDisplayButton() {
  const uint32_t now = millis();
  const bool down = digitalRead(SCREEN_BUTTON_PIN) == LOW;
  if (down && !buttonDownBefore && uint32_t(now - lastButtonAt) > 250) {
    if (!screenVisible) screenRequested = true; // lokaal direct details kunnen openen
    else screenPage = uint8_t((screenPage + 1) % SCREEN_PAGES);
    lastButtonAt = now;
    lastPageAt = now;
    lastScreenAt = 0;
  }
  buttonDownBefore = down;
  if (screenVisible && uint32_t(now - lastPageAt) >= SCREEN_PAGE_MS) {
    screenPage = uint8_t((screenPage + 1) % SCREEN_PAGES);
    lastPageAt = now;
    lastScreenAt = 0;
  }
}
void drawOverview() {
  const uint32_t now = millis();
  const uint32_t refresh = (ttnConfigOK && deviceState != DEVICE_STATE_INIT && !joined())
                             ? SCREEN_JOIN_REFRESH_MS
                             : SCREEN_REFRESH_MS;
  if (lastScreenAt && uint32_t(now - lastScreenAt) < refresh) return;
  lastScreenAt = now;
  const bool fix = gpsFresh();
  const bool onlineJoined = ttnConfigOK && deviceState != DEVICE_STATE_INIT && joined();
  const String sat = gps.satellites.isValid() ? String(gps.satellites.value()) : "--";
  display.st7735_fill_screen(ST7735_BLACK);
  if (screenPage == 0) {
    displayLine(0, "RM TRACKER / 1-4", ST7735_CYAN);
    displayLine(1, String(TRACKER_NAME), ST7735_YELLOW);
    displayLine(2, String("GPS: ") + (fix ? "FIX OK" : "ZOEKEN"),
                fix ? ST7735_GREEN : ST7735_YELLOW);
    displayLine(3, String("SATELLIETEN: ") + sat);
    displayLine(4, cachedBatteryMv ? String("BAT RUW: ") + String(cachedBatteryMv / 1000.0f, 2) + "V"
                                   : "BAT: ONBEKEND");
    displayLine(5, String("BEWEGING: ") + (motionActive ? "JA" : "NEE"));
    displayLine(6, String("TTN JOIN: ") + (!ttnConfigOK ? "GEEN KEYS" : (onlineJoined ? "JA" : "NEE")),
                onlineJoined ? ST7735_GREEN : ST7735_YELLOW);
    displayLine(7, String("TX AANVRAGEN: ") + String(txRequestCount));
  } else if (screenPage == 1) {
    displayLine(0, "GPS / LOCATIE 2-4", ST7735_CYAN);
    displayLine(1, fix ? "FIX: GELDIG" : "FIX: ZOEKEN...", fix ? ST7735_GREEN : ST7735_YELLOW);
    displayLine(2, fix ? String("LAT: ") + String(gps.location.lat(), 6) : "LAT: --");
    displayLine(3, fix ? String("LON: ") + String(gps.location.lng(), 6) : "LON: --");
    displayLine(4, String("SAT: ") + sat + " HDOP:" + (gps.hdop.isValid() ? String(gps.hdop.hdop(), 1) : "--"));
    displayLine(5, gps.speed.isValid() ? String("SNEL: ") + String(gps.speed.kmph(), 1) + "km/h" : "SNEL: --");
    displayLine(6, gps.altitude.isValid() ? String("HOOGTE: ") + String(gps.altitude.meters(), 0) + "m" : "HOOGTE: --");
    displayLine(7, gps.time.isValid() ? String("UTC ") + String(gps.time.hour()) + ":" + String(gps.time.minute()) + ":" + String(gps.time.second()) : "UTC: --");
  } else if (screenPage == 2) {
    displayLine(0, "TTN / ONLINE 3-4", ST7735_CYAN);
    displayLine(1, "EU868 OTAA PORT 2");
    displayLine(2, String("JOIN: ") + (!ttnConfigOK ? "GEEN KEYS" : (onlineJoined ? "JA" : "NEE")),
                onlineJoined ? ST7735_GREEN : ST7735_YELLOW);
    displayLine(3, String("TX AANVRAGEN: ") + String(txRequestCount));
    displayLine(4, String("LAATSTE TX: ") + lastTxAgo());
    displayLine(5, String("REDEN: ") + txReason());
    displayLine(6, "TTN RX: ONBEKEND", ST7735_YELLOW);
    displayLine(7, "DB: CHECK ONTVANGER");
  } else {
    displayLine(0, "BAT / SENSOR 4-4", ST7735_CYAN);
    displayLine(1, cachedBatteryMv ? String("BAT: ") + String(cachedBatteryMv / 1000.0f, 3) + "V"
                                   : "BAT: ONBEKEND");
    uint16_t batteryColor =
      cachedBatteryPercent < 0 ? ST7735_WHITE :
      cachedBatteryPercent <= 20 ? ST7735_RED :
      cachedBatteryPercent <= 50 ? ST7735_YELLOW :
      ST7735_GREEN;

    displayLine(
        2,
        cachedBatteryPercent >= 0
            ? String("BAT EST: ") +
              String(cachedBatteryPercent) + "%"
            : "BAT: ONBEKEND",
        batteryColor
    );

    displayLine(
        3,
        String("STATUS: ") +
        batteryStatus(cachedBatteryPercent),
        batteryColor
    );
    displayLine(4, String("LIS2DW12: ") + (sensorOK ? "OK" : "GEEN"), sensorOK ? ST7735_GREEN : ST7735_RED);
    displayLine(5, String("BEWEGING: ") + (motionActive ? "JA" : "NEE"));
    displayLine(6, String("GPS NMEA: ") + String(gps.charsProcessed()));
    displayLine(7, String("UPTIME: ") + String(millis() / 60000UL) + "min");
  }
}
void serialOverview() {
  if (uint32_t(millis() - lastOverviewLog) < 15000) return;
  lastOverviewLog = millis();
  Serial.printf("RM STATUS %s GPS=%s SAT=%lu BAT_RUW=%u mV (ONGEKALIBREERD) LIS=%s MOVE=%s TTN_JOIN=%s TX_REQUESTS=%lu DB=NIET_BEVESTIGD\n",
                TRACKER_NAME, gpsFresh() ? "FIX" : "ZOEKEN",
                (unsigned long)(gps.satellites.isValid() ? gps.satellites.value() : 0),
                unsigned(cachedBatteryMv),
                sensorOK ? "OK" : "FOUT", motionActive ? "JA" : "NEE",
                (ttnConfigOK && deviceState != DEVICE_STATE_INIT && joined()) ? "JA" : "NEE",
                (unsigned long)txRequestCount);
  Serial.printf("GPS DIAG TFT=%s NMEA_CHARS=%lu CHECKSUM_OK=%lu CHECKSUM_FOUT=%lu FIX_ZINNEN=%lu SAT_AGE_MS=%lu\n",
    GPS_DIAG_TFT_OFF?"UIT":(tftInitialized?"AAN":"WACHT_OP_JOIN"),
    (unsigned long)gps.charsProcessed(), (unsigned long)gps.passedChecksum(),
    (unsigned long)gps.failedChecksum(), (unsigned long)gps.sentencesWithFix(),
    (unsigned long)(gps.satellites.isValid()?gps.satellites.age():0));
}

void setup() {
  Serial.begin(115200);
  delay(1200);
  Serial.println("RM_HELTEC_READY fw=v2");
  Serial.println("RM-GPS-Display-v3 (TFT, GPS, TTN, LIS, batterij)");
  Mcu.begin(HELTEC_BOARD, SLOW_CLK_TPYE);
  setenv("TZ", "UTC0", 1);
  tzset();
  // On V1.1, GPIO3 controls BOTH GPS and TFT power.
  pinMode(GPS_POWER, OUTPUT);
  digitalWrite(GPS_POWER, HIGH);
  pinMode(SCREEN_BACKLIGHT_PIN, OUTPUT);
  digitalWrite(SCREEN_BACKLIGHT_PIN, LOW); // standaard scherm uit, GPS blijft aan
  pinMode(SCREEN_BUTTON_PIN, INPUT_PULLUP);
  // Dec 14 (working GPS-only sketch) starts GPS-UART immediately after GPIO3.
  Serial1.setRxBufferSize(2048);
  Serial1.begin(115200,SERIAL_8N1,GPS_RX,GPS_TX);
  if(GPS_DIAG_TFT_OFF) {
    Serial.println("GPS DIAG: TFT UIT; GPS GPIO3 HIGH; TTN en LIS ongewijzigd.");
  } else if(TFT_START_AFTER_JOIN) {
    Serial.println("TFT uitgesteld tot TTN JOIN GELUKT + 15s; radio mag eerst joinen.");
  } else {
    startTftOnce();
  }
  sensorOK = setupLis();
  if (!sensorOK) Serial.println("LIS2DW12 niet gevonden; bedrading controleren");
  updateBatteryScreen();
  ttnConfigOK = readKey(TTN_DEV_EUI, devEui, 8) && readKey(TTN_JOIN_EUI, appEui, 8) && readKey(TTN_APP_KEY, appKey, 16);
#if LORAWAN_DEVEUI_AUTO
  ttnConfigOK = false;
  Serial.println("TTN config fout: Tools > LoRaWAN DevEUI > CUSTOM");
#endif
  if (!ttnConfigOK) {
#if RM_LOCAL_KEYS_PRESENT
    Serial.println("TTN KEYS: bestand gevonden in RM_GPS_TTN_Display, maar lengte/HEX-notatie is onjuist.");
#else
    Serial.println("TTN KEYS: niet gevonden in RM_GPS_TTN_Display; oude RM_GPS_TTN/keys.h wordt NIET vanzelf ingeladen.");
    Serial.println("Voer herstel-ttn-keys.ps1 uit en flash de DISPLAY-sketch opnieuw.");
#endif
    Serial.println("TTN UIT: lokale keys.h ontbreekt of heeft ongeldige OTAA sleutels.");
    Serial.println("Het TFT, GPS, batterij en LIS blijven wel werken.");
  } else {
    deviceState = DEVICE_STATE_INIT;
    Serial.println("TTN EU868 OTAA gereed voor join, FPort 2");
  }
  Serial.println("PRG knop = scherm 30 sec tonen / volgende pagina; pagina wisselt iedere 8 sec.");
  Serial.println("TX AANVRAAG != bewezen TTN ontvangst of opslag in SQLite.");
}
// Initialize the ST7735 once; never reset GPIO3 to LOW (also powers GNSS).
void startTftOnce() {
  if(GPS_DIAG_TFT_OFF || tftInitialized) return;
  display.st7735_init();
  digitalWrite(GPS_POWER, HIGH); // TFT en GNSS delen Vext op V1.1
  digitalWrite(SCREEN_BACKLIGHT_PIN, LOW); // TFT-init mag scherm niet permanent inschakelen
  lastPageAt=millis();
  lastScreenAt=0;
  display.st7735_fill_screen(ST7735_BLACK);
  displayLine(0,"RM GPS DISPLAY V3",ST7735_CYAN);
  displayLine(2,TRACKER_NAME,ST7735_YELLOW);
  displayLine(4,"TTN VERBONDEN");
  tftInitialized = true;
  Serial.println("TFT PAS NA JOIN geinitialiseerd; controleer nu TTN uplinks met TFT AAN.");
}
// USB/Web Serial identiteitsverificatie zonder DevEUI of OTAA-geheimen.
void pollUsbDiscovery() {
  static char cmd[24];
  static uint8_t n = 0;
  while (Serial.available()) {
    const char ch = char(Serial.read());
    if (ch == '\r' || ch == '\n') {
      cmd[n] = '\0';
      if (strcmp(cmd, "RM_IDENTIFY") == 0) {
        Serial.println("RM_HELTEC_READY fw=v2");
      }
      n = 0;
    } else if (ch >= 32 && ch <= 126) {
      if (n < sizeof(cmd) - 1) cmd[n++] = ch;
      else n = 0;
    }
  }
}

void loop() {
  pollUsbDiscovery();
  // Prioritize LoRaWAN timer/IRQ handling BEFORE NMEA parsing, I2C polling
  // and full-frame TFT SPI updates. TTN join-accept uses narrow RX1/RX2 slots.
  // This is a conservative scheduling fix, not proof of radio delivery.
  if (ttnConfigOK && USB_TESTMODUS && deviceState != DEVICE_STATE_INIT && deviceState != DEVICE_STATE_JOIN) {
    Mcu.timerhandler();
    Radio.IrqProcess();
  }
  if (ttnConfigOK && deviceState != DEVICE_STATE_INIT) {
    const bool joinedNow = joined();
    if (joinedNow != lastTtnJoinSeen) {
      Serial.printf("TTN JOIN %s; beweging wacht=%s\n",
                    joinedNow?"GELUKT":"VERBROKEN",movementPending?"JA":"NEE");
      lastTtnJoinSeen=joinedNow;
      tftJoinedAt = joinedNow ? millis() : 0;
    }
    if (!joinedNow && uint32_t(millis() - lastTtnJoinWaitLog) >= 15000UL) {
      lastTtnJoinWaitLog = millis();
      Serial.printf("TTN WACHT OP JOIN-ACCEPT BIJ HELTEC: pendingMotion=%s, TX=%lu (TTN-server accept is geen board RX)\n",
                    movementPending ? "JA" : "NEE", (unsigned long)txRequestCount);
    }
  }
  pollGps();
  checkMovement();
  updateBatteryScreen();
  // De lokale BOOT-knop kan een donker scherm direct 30 seconden tonen.
  pollDisplayButton();
  if (pendingScreenCommand >= 0) {
    const int8_t command = pendingScreenCommand;
    pendingScreenCommand = -1;
    screenRequested = command == 1;
    if (!screenRequested) screenBacklight(false);
    Serial.printf("TTN SCHERM: %s gevraagd (Class A downlink ontvangen)\\n",
                  screenRequested ? "30 SEC AAN" : "UIT");
  }
  if (screenVisible && int32_t(millis() - screenUntil) >= 0) {
    screenRequested = false;
    screenBacklight(false);
  }
  // TFT/SPI alleen buiten actieve LoRaWAN TX/RX-vensters.
  const bool radioSafe = !ttnConfigOK ||
    (deviceState == DEVICE_STATE_SLEEP &&
     (!hasSentAny || uint32_t(millis() - lastSendAt) >= RADIO_BUSY_GAP));
  const bool screenInitAllowed = !TFT_START_AFTER_JOIN || !ttnConfigOK ||
    (tftJoinedAt && uint32_t(millis()-tftJoinedAt) >= TFT_POST_JOIN_DELAY_MS && hasSentAny);
  if (!GPS_DIAG_TFT_OFF && screenRequested && radioSafe && screenInitAllowed) {
    if (!tftInitialized) startTftOnce();
    if (tftInitialized && !screenVisible) screenBacklight(true);
  }
  if (!GPS_DIAG_TFT_OFF && screenVisible && radioSafe) drawOverview();
  serialOverview();
  if (!ttnConfigOK) {
    delay(10);
    return;
  }  // screen/GPS work without keys.h
  uint32_t now = millis();
  if (hasSentAny && !periodicDue && uint32_t(now - lastPeriodicAt) >= REPORT_12H) {
    periodicDue = true;
    Serial.println("PERIODIEK VERSCHULDIGD: 12 uur sinds vorige geplande rapport; beweging reset niet");
  }
  switch (deviceState) {
    case DEVICE_STATE_INIT:
      LoRaWAN.init(loraWanClass, loraWanRegion);
      LoRaWAN.setDefaultDR(0);
      break;
    case DEVICE_STATE_JOIN:
      LoRaWAN.join();
      break;
    case DEVICE_STATE_SEND:
      {
        // De LoRaMAC-timer kan ontwaken voor de geplande 12 uur.
        if (hasSentAny && !immediateSendRequested && !periodicDue) {
          deviceState = DEVICE_STATE_CYCLE;
          break;
        }
        if (!joined()) {
          // JOIN is nog bezig: nooit packet maken voordat TTN-sessie bestaat.
          Mcu.timerhandler();
          Radio.IrqProcess();
          delay(10);
          break;
        }
        if (movementPending) reasonToSend = 2;
        if ((hasSentAny && uint32_t(now - lastSendAt) < RADIO_BUSY_GAP) ||
            (lastMacRetryAt && uint32_t(now - lastMacRetryAt) < MAC_RETRY_GAP_MS)) {
          Mcu.timerhandler();
          Radio.IrqProcess();
          delay(10);
          break;
        }
        if (reasonToSend != 2) {
          if (!gpsWaitActive) {
            gpsWaitActive = true;
            gpsWaitAt = now;
            Serial.println("Geplande meting: GPS-fix zoeken (max 3 min)...");
          }
          if (!gpsFresh() && uint32_t(now - gpsWaitAt) < GPS_WAIT_MAX) {
            if (uint32_t(now - lastNoticeAt) > 10000) {
              lastNoticeAt = now;
              Serial.printf("Wachten GPS-fix, NMEA=%lu\n", (unsigned long)gps.charsProcessed());
            }
            Mcu.timerhandler();
            Radio.IrqProcess();
            delay(10);
            break;
          }
        }
        uint8_t reason = reasonToSend;
        const bool initialMotionAlert = movementPending;
        if (!buildFrame(reason)) {
          Serial.println("Payload-encode mislukt");
          delay(1000);
          break;
        }
        // Heltec send() is non-blocking; 'verzendaanvraag' != ontvangen bij TTN.
        if (!LoRaWAN.sendIfReady()) {
          lastMacRetryAt = millis();
          if (!lastMacRetryNoticeAt ||
              uint32_t(lastMacRetryAt - lastMacRetryNoticeAt) >= 10000UL) {
            lastMacRetryNoticeAt = lastMacRetryAt;
            Serial.printf("TTN MAC BEZET/WEIGERT: reden=%u, pendingMotion=%s; wordt opnieuw geprobeerd\n",
                          reason, movementPending ? "JA" : "NEE");
          }
          // Do NOT increment TX count, clear movementPending, or set a 12h cycle.
          Mcu.timerhandler();
          Radio.IrqProcess();
          delay(10);
          break;
        }
        lastMacRetryAt = 0;
        if (reason == 2 && initialMotionAlert) {
          Serial.printf("DIAGNOSE BEWEGING -> MAC-AANVAARD: %lu ms\n",
                        (unsigned long)(millis() - movementDetectedAt));
        }
        Serial.printf("TTN MAC VERZENDAANVRAAG AANVAARD: reden=%u, GPS=%s (nog geen TTN ontvangstbewijs)\n",
                      reason, gpsFresh() ? "JA" : "NEE");
        const bool firstAccepted = !hasSentAny;
        lastSendAt = millis();
        lastTxReason = reason;
        ++txRequestCount;
        hasSentAny = true;
        firstReport = false;
        // Eerste MAC-aanvaarde TX start het 12u-ankerpunt.
        // Alleen een gepland rapport, niet een beweging, verzet dit tijdstip.
        if (firstAccepted || (reason == 1 && periodicDue)) {
          lastPeriodicAt = lastSendAt;
          periodicDue = false;
          Serial.println("12U PLANNING: volgende geplande locatie+batterijmelding over circa 12 uur");
        }
        immediateSendRequested = false;
        if (reason == 2) movementPending = false;
        // GPS-follow-up uitsluitend na een werkelijk nieuwe fix na beweging.
        // Direct motion alert is NIET hetzelfde als de latere eindpositie.
        // Een nieuwe GPS-follow-up is pas voltooid na stilstand.
        if (reason == 2 && !initialMotionAlert && !motionActive && gpsFresh() && lastValidGpsAt >= lastMotionAt) gpsFollowupPending = false;
        if (reason != 2 && gpsFresh() && lastValidGpsAt >= gpsFollowupAfter)
          gpsFollowupPending = false;
        reasonToSend = 1;
        gpsWaitActive = false;
        deviceState = DEVICE_STATE_CYCLE;
        break;
      }
    case DEVICE_STATE_CYCLE:
      {
        // LoRaMAC slapen tot het onafhankelijke periodieke anker.
        const uint32_t elapsed = uint32_t(millis() - lastPeriodicAt);
        const uint32_t untilDue = periodicDue || elapsed >= REPORT_12H
                                  ? RADIO_BUSY_GAP : REPORT_12H - elapsed;
        LoRaWAN.cycle(untilDue);
        deviceState = DEVICE_STATE_SLEEP;
        break;
      }
    case DEVICE_STATE_SLEEP:
      if (USB_TESTMODUS) {
        // Timer and IRQ were handled at the beginning of loop().
        bool followupReady = gpsFollowupPending && !motionActive && gpsFresh() && (lastValidGpsAt >= lastMotionAt) && hasSentAny && uint32_t(now - lastSendAt) >= FOLLOWUP_MIN_GAP;
        if (joined() && (movementPending || periodicDue || followupReady)) {
          // Een GPS-follow-up is geen tweede bewegingsalarm.
          // Gebruik de bestaande locatie/periodiek-code (reden 1) voor follow-up.
          requestImmediateSend(movementPending ? 2 : 1);
          if (followupReady && !movementPending && !periodicDue)
            Serial.println("Nieuwe GPS-fix na beweging: TTN locatie-follow-up");
        }
        delay(10);
      } else {
        LoRaWAN.sleep(loraWanClass);
      }
      break;
    default:
      deviceState = DEVICE_STATE_INIT;
      break;
  }
}
