/*
 * RM Verkeerstechniek | Heltec Wireless Tracker V1.1 + LIS2DW12
 * RM-GPS-v2: beweging = direct LoRaWAN-verzendaanvraag; stilstand = elke 12 uur.
 * Bij beweging wacht de firmware NOOIT op een GPS-fix voor de eerste melding.
 * Is er nog geen fix? Dan wordt GPS=NEE verstuurd en blijft de vorige echte
 * locatie in Excel staan. Zodra GPS later beschikbaar is volgt (radio-correct)
 * een extra locatieverzending, als de aanvraag nog binnen het tijdvenster valt.
 *
 * USB_TESTMODUS=true: sensor blijft actief; geen diepe slaap.
 * USB_TESTMODUS=false: slaapt energiezuinig, maar detecteert GEEN beweging
 * tijdens diepe slaap zolang INT1 niet op een wake-pin is aangesloten.
 * De EU868-netwerkdutycycle kan directe verzoeken wettelijk vertragen;
 * ontvangst in TTN is nooit gegarandeerd door een unconfirmed uplink.
 *
 * behoud je eigen keys.h lokaal en deel nooit je AppKey.
 */
#include <Arduino.h>
#include <Wire.h>
#include "LoRaWan_APP.h"
#include "HT_TinyGPS++.h"
#include <time.h>
#include <string.h>
#include "keys.h"              // bestaand, lokaal; bevat geheime OTAA AppKey
#include "gpspayload.h"

#if defined(WIRELESS_TRACKER_V2)
#error "Deze pinconfiguratie is alleen voor Heltec Wireless Tracker V1.1"
#endif

// --- Instellingen ---
static const bool USB_TESTMODUS = true;
static const uint32_t HALF_DAG_INTERVAL_MS = 12UL * 60UL * 60UL * 1000UL;
// 30 s rust is ALLEEN om een nieuwe bewegingsgebeurtenis te herkennen.
// De EERSTE melding wordt meteen aangevraagd (geen 30 s wachttijd).
static const uint32_t HERBEWAPEN_NA_RUST_MS = 30UL * 1000UL;
// Een latere GPS-follow-up is optioneel en gebeurt met ruime radio-tussenruimte.
static const uint32_t GPS_FOLLOWUP_MIN_GAP_MS = 3UL * 60UL * 1000UL;
static const uint32_t GPS_FOLLOWUP_WINDOW_MS = 15UL * 60UL * 1000UL;
static const uint32_t GPS_TIMEOUT_MS = 180UL * 1000UL;
static const uint32_t SENSOR_INTERVAL_MS = 250;
static const long SENSOR_DREMPEL = 1200; // uit echte X/Y/Z-test; kalibreren buiten

static const uint8_t GNSS_VEXT = 3;
static const uint8_t GNSS_RX = 33;
static const uint8_t GNSS_TX = 34;
static const uint8_t LIS_SDA = 4;
static const uint8_t LIS_SCL = 5;
static const uint8_t LIS_ADDRESS = 0x19;

// Heltec Wireless Tracker V1.1: Vbat_Read GPIO1, ADC Ctrl GPIO2, deler ~4.9.
// Alleen echte Li-ion VBAT-metingen (niet USB-voeding!) als geldig interpreteren.
// Controleer de hardwarevariant en kalibreer met multimeter voor buitengebruik.
static const uint8_t BAT_ADC = 1;
static const uint8_t BAT_ENABLE = 2;
static const float BAT_MULTIPLIER = 4.9f;

uint8_t devEui[8], appEui[8], appKey[16];
uint8_t nwkSKey[16] = {}, appSKey[16] = {};
uint32_t devAddr = 0;
uint16_t userChannelsMask[6] = {0x00FF, 0, 0, 0, 0, 0};
LoRaMacRegion_t loraWanRegion = LORAMAC_REGION_EU868;
DeviceClass_t loraWanClass = CLASS_A;
bool overTheAirActivation = true, loraWanAdr = true, isTxConfirmed = false;
uint8_t appPort = 2, confirmedNbTrials = 1;
uint32_t appTxDutyCycle = HALF_DAG_INTERVAL_MS;
extern TimerEvent_t TxNextPacketTimer; // door Heltec LoRaWan_APP.cpp beheerd

TinyGPSPlus gps;
bool lisOK = false;
bool gpsPowerOn = false;
bool movedSinceLastReport = false;
bool movementPending = false;
bool motionEpisodeActive = false;
bool gpsFollowupPending = false;
uint32_t gpsFollowupStartedMs = 0;
int16_t prevX = 0, prevY = 0, prevZ = 0;
bool hasPrev = false;
uint8_t consecutiveMovement = 0;
uint32_t lastMotionMs = 0, lastSensorMs = 0, lastReportMs = 0;
uint32_t lastMotionLogMs = 0, lastLisRecoveryMs = 0;
uint8_t lisReadFailures = 0;
uint32_t gpsWaitStartedMs = 0, lastNoticeMs = 0;
bool gpsWaitStarted = false;
uint8_t reasonToSend = 3; // 1=periodiek, 2=beweging, 3=opstart

int hexDigit(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}
bool readHex(const char *s, uint8_t *out, size_t count) {
  if (!s || strlen(s) != count * 2) return false;
  for (size_t i = 0; i < count; ++i) {
    int a = hexDigit(s[i * 2]), b = hexDigit(s[i * 2 + 1]);
    if (a < 0 || b < 0) return false;
    out[i] = (uint8_t)((a << 4) | b);
  }
  return true;
}
void gnssPower(bool enabled) {
  pinMode(GNSS_VEXT, OUTPUT);
  digitalWrite(GNSS_VEXT, enabled ? HIGH : LOW);
  gpsPowerOn = enabled;
}
bool lisWrite(uint8_t reg, uint8_t value) {
  Wire.beginTransmission(LIS_ADDRESS);
  Wire.write(reg); Wire.write(value);
  return Wire.endTransmission() == 0;
}
bool lisRead(uint8_t reg, uint8_t *out, size_t n) {
  Wire.beginTransmission(LIS_ADDRESS);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(LIS_ADDRESS, (uint8_t)n) != n) return false;
  for (size_t i = 0; i < n; ++i) out[i] = Wire.read();
  return true;
}
bool startMotionSensor() {
  Wire.begin(LIS_SDA, LIS_SCL);
  Wire.setClock(100000);
  Wire.setTimeOut(40);  // I2C wacht niet oneindig als een draad losraakt
  uint8_t id = 0;
  if (!lisRead(0x0F, &id, 1) || id != 0x44) return false;
  // CTRL2: BDU + IF_ADD_INC. CTRL1: 50 Hz low-power.
  return lisWrite(0x21, 0x0C) && lisWrite(0x20, 0x40);
}
void monitorMovement() {
  if (!USB_TESTMODUS) return; // diepe slaap ≠ continu pollen
  const uint32_t now = millis();
  if ((uint32_t)(now - lastSensorMs) < SENSOR_INTERVAL_MS) return;
  lastSensorMs = now;

  // Sensor was bij het inschakelen niet bereikbaar: regelmatig opnieuw proberen.
  if (!lisOK) {
    if (lastLisRecoveryMs == 0 || (uint32_t)(now - lastLisRecoveryMs) >= 5000) {
      lastLisRecoveryMs = now;
      Wire.end();
      delay(5);
      lisOK = startMotionSensor();
      if (lisOK) {
        Serial.println("LIS2DW12: sensor alsnog verbonden");
        hasPrev = false;
        lisReadFailures = 0;
      }
    }
    return;
  }

  uint8_t b[6];
  if (!lisRead(0x28, b, 6)) {
    hasPrev = false; // geen kunstmatige bewegingspiek na herstel
    consecutiveMovement = 0;
    if (lisReadFailures < 255) ++lisReadFailures;
    if (lisReadFailures == 1)
      Serial.println("WAARSCHUWING: LIS2DW12 I2C-leesfout");
    if (lisReadFailures >= 5 &&
        (lastLisRecoveryMs == 0 || (uint32_t)(now - lastLisRecoveryMs) >= 5000)) {
      lastLisRecoveryMs = now;
      Wire.end();
      delay(5);
      lisOK = startMotionSensor();
      if (lisOK) {
        Serial.println("LIS2DW12: I2C hersteld");
        lisReadFailures = 0;
      } else {
        Serial.println("LIS2DW12: geen antwoord; controleer 3V3/GND/SDA/SCL");
        lisReadFailures = 5;
      }
    }
    return;
  }
  if (lisReadFailures) {
    Serial.println("LIS2DW12: I2C verbinding hersteld");
    lisReadFailures = 0;
  }

  const int16_t x = (int16_t)((uint16_t)b[1] << 8 | b[0]);
  const int16_t y = (int16_t)((uint16_t)b[3] << 8 | b[2]);
  const int16_t z = (int16_t)((uint16_t)b[5] << 8 | b[4]);

  if (hasPrev) {
    const long delta = labs((long)x - prevX) +
                       labs((long)y - prevY) +
                       labs((long)z - prevZ);
    if (delta > SENSOR_DREMPEL) {
      lastMotionMs = now;
      if (!motionEpisodeActive) {
        if (consecutiveMovement < 3) ++consecutiveMovement;
        if (consecutiveMovement >= 2) { // 2 opeenvolgende monsters, ca. 0,5 s
          motionEpisodeActive = true;
          movementPending = true;
          movedSinceLastReport = true;
          Serial.printf("BEWEGING GEDETECTEERD (delta=%ld): DIRECT TTN AANVRAGEN\n", delta);
        }
      } else if ((uint32_t)(now - lastMotionLogMs) >= 3000) {
        // Bestaande bewegingsperiode is al gemeld, geen radio-spam per schudbeweging.
        lastMotionLogMs = now;
        Serial.printf("Nog in beweging (delta=%ld); dezelfde gebeurtenis\n", delta);
      }
    } else {
      consecutiveMovement = 0;
      if (motionEpisodeActive &&
          (uint32_t)(now - lastMotionMs) >= HERBEWAPEN_NA_RUST_MS) {
        motionEpisodeActive = false;
        Serial.println("30 s stilstand: bewegingsdetectie opnieuw bewapend");
      }
    }
  }
  prevX = x;
  prevY = y;
  prevZ = z;
  hasPrev = true;
}

// LoRaWAN-uplink pas aanvragen nadat OTAA is voltooid.
bool networkJoined() {
  MibRequestConfirm_t mib = {};
  mib.Type = MIB_NETWORK_JOINED;
  return LoRaMacMibGetRequestConfirm(&mib) == LORAMAC_STATUS_OK &&
         mib.Param.IsNetworkJoined;
}

uint32_t gpsUtc() {
  if (!gps.date.isValid() || !gps.time.isValid() ||
      gps.date.age() > 5000 || gps.time.age() > 5000 || gps.date.year() < 2020) return 0;
  struct tm t = {};
  t.tm_year = gps.date.year() - 1900;
  t.tm_mon = gps.date.month() - 1;
  t.tm_mday = gps.date.day();
  t.tm_hour = gps.time.hour(); t.tm_min = gps.time.minute();
  t.tm_sec = gps.time.second(); t.tm_isdst = 0;
  time_t epoch = mktime(&t); // UTC0 in setup
  return epoch > 0 && (uint64_t)epoch <= UINT32_MAX ? (uint32_t)epoch : 0;
}
bool gpsFresh() {
  return gps.location.isValid() && gps.location.age() <= 5000;
}
uint16_t getBatteryMv() {
  pinMode(BAT_ENABLE, OUTPUT);
  digitalWrite(BAT_ENABLE, HIGH);
  delay(15);
  analogSetPinAttenuation(BAT_ADC, ADC_11db);
  uint32_t millivolts = analogReadMilliVolts(BAT_ADC);
  digitalWrite(BAT_ENABLE, LOW);
  uint32_t batteryMv = (uint32_t)lroundf((float)millivolts * BAT_MULTIPLIER);
  if (batteryMv < 2500 || batteryMv > 4400) return 0;
  return (uint16_t)batteryMv;
}
void prepareFrame() {
  const bool valid = gpsFresh();
  const uint32_t utc = gpsUtc();
  uint16_t battery = getBatteryMv();
  uint8_t sats = (gps.satellites.isValid() && gps.satellites.age() <= 10000)
    ? (uint8_t)min((unsigned long)255, gps.satellites.value()) : 0;
  if (!rmEncodeV2(valid, valid ? gps.location.lat() : 0.0,
      valid ? gps.location.lng() : 0.0, utc,
      reasonToSend == 2 || movedSinceLastReport, battery, sats,
      reasonToSend, appData)) {
    Serial.println("FOUT: payload codering mislukt");
    appDataSize = 0;
    return;
  }
  appDataSize = 18;
  Serial.printf("RM-GPS-v2: GPS=%s, batterij=%s, beweging=%s, reden=%u, payload=18 byte\n",
    valid ? "JA" : "NEE", battery ? "gemeten" : "onbekend",
    (reasonToSend == 2 || movedSinceLastReport) ? "JA" : "NEE", reasonToSend);
  if (valid) Serial.printf("LOCATIE %.6f, %.6f\n", gps.location.lat(), gps.location.lng());
}
void setup() {
  Serial.begin(115200);
  delay(1000);
  if (!readHex(TTN_DEV_EUI, devEui, 8) ||
      !readHex(TTN_JOIN_EUI, appEui, 8) ||
      !readHex(TTN_APP_KEY, appKey, 16)) {
    Serial.println("FOUT: controleer lokale keys.h");
    while (true) delay(1000);
  }
#if LORAWAN_DEVEUI_AUTO
  Serial.println("FOUT: Tools > LoRaWAN DevEUI > CUSTOM vereist");
  while (true) delay(1000);
#endif
  Mcu.begin(HELTEC_BOARD, SLOW_CLK_TPYE);
  setenv("TZ", "UTC0", 1); tzset();
  gnssPower(true);
  Serial1.setRxBufferSize(2048);
  Serial1.begin(115200, SERIAL_8N1, GNSS_RX, GNSS_TX);
  lisOK = startMotionSensor();
  Serial.printf("LIS2DW12: %s\n", lisOK ? "0x44 gevonden" : "NIET GEVONDEN");
  Serial.printf("Start RM-GPS-v2 %s; EU868, OTAA, poort 2, elke 12 uur + DIRECT bij beweging\n",
    USB_TESTMODUS ? "USB-TESTMODUS" : "SLAAPMODUS (beweging in slaap niet actief!)");
}
void loop() {
  if (gpsPowerOn) while (Serial1.available()) gps.encode(Serial1.read());
  monitorMovement(); // OOK tijdens GPS-wachten en LoRaWAN-radiowachten
  const uint32_t now = millis();

  switch (deviceState) {
    case DEVICE_STATE_INIT:
      LoRaWAN.init(loraWanClass, loraWanRegion);
      LoRaWAN.setDefaultDR(0); // jouw eerder werkende EU868-instelling
      break;

    case DEVICE_STATE_JOIN:
      LoRaWAN.join();
      break;

    case DEVICE_STATE_SEND: {
      if (!gpsPowerOn) gnssPower(true);
      // BEWEGING heeft altijd voorrang op een lopende periodieke GPS-wachttijd.
      if (movementPending) {
        reasonToSend = 2;
        gpsWaitStarted = false;
      }

      if (reasonToSend != 2) { // periodiek/opstart: maximaal 3 min op verse GPS wachten
        if (!gpsWaitStarted) {
          gpsWaitStarted = true;
          gpsWaitStartedMs = now;
          Serial.println(reasonToSend == 3 ?
            "Opstart: GPS-fix zoeken..." : "12-uursmeting: GPS-fix zoeken...");
        }
        if (!gpsFresh() &&
            (uint32_t)(now - gpsWaitStartedMs) < GPS_TIMEOUT_MS) {
          if ((uint32_t)(now - lastNoticeMs) >= 10000) {
            lastNoticeMs = now;
            Serial.printf("Wachten GPS-fix, NMEA: %lu\n",
                          (unsigned long)gps.charsProcessed());
          }
          Mcu.timerhandler();
          Radio.IrqProcess();
          delay(5);
          break;
        }
      } else {
        // NIET wachten op GPS! Dit is precies het gevraagde directe bewegingsalarm.
        Serial.println("BEWEGINGSALARM: TTN-uplink nu aanvragen (ook zonder GPS-fix)");
      }

      const bool wantsGpsFollowup = (reasonToSend == 2 && !gpsFresh());
      prepareFrame(); // 18 bytes, event_type = beweging/periodiek/opstart
      if (appDataSize != 18) {
        Serial.println("FOUT: geen geldig LoRaWAN-payload");
        deviceState = DEVICE_STATE_CYCLE;
        break;
      }
      LoRaWAN.send(); // LoRaMAC/TTN kunnen vanwege radio-dutycycle vertragen
      lastReportMs = millis();
      if (reasonToSend == 2) {
        if (wantsGpsFollowup) {
          gpsFollowupPending = true;
          gpsFollowupStartedMs = lastReportMs;
          Serial.println("Bewegingsverzoek zonder GPS afgegeven; GPS-follow-up gepland");
        } else {
          gpsFollowupPending = false;
        }
      }
      Serial.printf("TTN VERZENDAANVRAAG: reden=%u, GPS=%s\n",
                    reasonToSend, gpsFresh() ? "JA" : "NEE");
      movementPending = false;
      movedSinceLastReport = false;
      gpsWaitStarted = false;
      if (!USB_TESTMODUS) gnssPower(false);
      deviceState = DEVICE_STATE_CYCLE;
      break;
    }

    case DEVICE_STATE_CYCLE:
      // Zonder beweging één bericht iedere 12 uur; bewegingsalarm vervroegt dit.
      // Na elke verzendaanvraag start een nieuwe 12-uursperiode.
      LoRaWAN.cycle(HALF_DAG_INTERVAL_MS);
      reasonToSend = 1;
      deviceState = DEVICE_STATE_SLEEP;
      break;

    case DEVICE_STATE_SLEEP:
      if (USB_TESTMODUS) {
        // Geen Mcu.sleep(): sensor en USB blijven werken.
        Mcu.timerhandler();
        Radio.IrqProcess();

        if (gpsFollowupPending &&
            (uint32_t)(now - gpsFollowupStartedMs) > GPS_FOLLOWUP_WINDOW_MS) {
          gpsFollowupPending = false;
          Serial.println("GPS-follow-up vervallen: geen bruikbare fix binnen 15 min");
        }

        const bool gpsReadyFollowup = gpsFollowupPending && gpsFresh() &&
          (uint32_t)(now - lastReportMs) >= GPS_FOLLOWUP_MIN_GAP_MS;
        if ((movementPending || gpsReadyFollowup) &&
            deviceState == DEVICE_STATE_SLEEP && networkJoined()) {
          TimerStop(&TxNextPacketTimer); // onderbreek het 12-uursalarm
          reasonToSend = 2;
          gpsWaitStarted = false;
          deviceState = DEVICE_STATE_SEND;
          if (movementPending)
            Serial.println("TTN: beweging heeft VOORRANG, geen GPS-wachttijd");
          else
            Serial.println("TTN: GPS-follow-up na bewegingsmelding");
        }
        delay(5);
      } else {
        // LET OP: zonder fysieke LIS2DW12 INT1-wakedraad geen beweging in slaap.
        LoRaWAN.sleep(loraWanClass);
      }
      break;

    default:
      deviceState = DEVICE_STATE_INIT;
      break;
  }
}
