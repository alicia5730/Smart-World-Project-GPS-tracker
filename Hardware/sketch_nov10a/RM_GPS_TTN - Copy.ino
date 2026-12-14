
#include <Arduino.h>
#include "LoRaWan_APP.h"
#include "HT_TinyGPS++.h"
#include <time.h>
#include <string.h>
#include "keys.h"
#include "gps_payload.h"
#include <Wire.h>

// ==========================================
// RM GPS TRACKER - HELTEC WIRELESS TRACKER V1.1
// GPS -> LoRaWAN EU868 -> TTN -> Python -> Excel
// ==========================================

// ===== TTN SLEUTELS =====

uint8_t devEui[8];
uint8_t appEui[8];
uint8_t appKey[16];

uint8_t nwkSKey[16] = {};
uint8_t appSKey[16] = {};
uint32_t devAddr = 0;

// ===== LORAWAN INSTELLINGEN =====

uint16_t userChannelsMask[6] = {
  0x00FF, 0, 0, 0, 0, 0
};

LoRaMacRegion_t loraWanRegion =
  LORAMAC_REGION_EU868;

DeviceClass_t loraWanClass = CLASS_A;

bool overTheAirActivation = true;
bool loraWanAdr = true;
bool isTxConfirmed = false;

uint8_t appPort = 2;
uint8_t confirmedNbTrials = 1;

// TESTMODUS: 10 minuten
// Later terugzetten naar 2 uur
uint32_t appTxDutyCycle =
  10UL * 60UL * 1000UL;

// ===== GPS INSTELLINGEN =====

TinyGPSPlus gps;

const int GNSS_POWER = 3;
const int GNSS_RX = 33;
const int GNSS_TX = 34;

uint32_t lastNotice = 0;
uint32_t lastGpsStatus = 0;

bool joinGemeld = false;

// ==========================================
// TTN SLEUTELS INLEZEN
// ==========================================

int hexDigit(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return -1;
}

bool readHex(
  const char *s,
  uint8_t *out,
  size_t count
) {
  if (!s || strlen(s) != 2 * count) {
    return false;
  }

  for (size_t i = 0; i < count; ++i) {
    int a = hexDigit(s[i * 2]);
    int b = hexDigit(s[i * 2 + 1]);

    if (a < 0 || b < 0) {
      return false;
    }

    out[i] = (uint8_t)((a << 4) | b);
  }

  return true;
}

// ==========================================
// GPS UTC TIJD
// ==========================================

uint32_t gpsUtc() {

  if (!gps.date.isValid() ||
      !gps.time.isValid() ||
      gps.date.age() > 5000 ||
      gps.time.age() > 5000 ||
      gps.date.year() < 2020) {
    return 0;
  }

  struct tm t = {};

  t.tm_year = gps.date.year() - 1900;
  t.tm_mon = gps.date.month() - 1;
  t.tm_mday = gps.date.day();

  t.tm_hour = gps.time.hour();
  t.tm_min = gps.time.minute();
  t.tm_sec = gps.time.second();
  t.tm_isdst = 0;

  time_t epoch = mktime(&t);

  if (epoch <= 0 ||
      (uint64_t)epoch > UINT32_MAX) {
    return 0;
  }

  return (uint32_t)epoch;
}

// ==========================================
// GPS GEGEVENS VOORBEREIDEN
// ==========================================

bool prepareCoordinates() {

  if (!gps.location.isValid() ||
      gps.location.age() > 5000) {
    return false;
  }

  double latitude = gps.location.lat();
  double longitude = gps.location.lng();

  uint32_t timestamp = gpsUtc();

  // Bestaand RM-GPS-v1 payloadformaat
  if (!encodeGps(
    latitude,
    longitude,
    timestamp,
    appData
  )) {
    return false;
  }

  // 14 bytes:
  // versie, flags, latitude, longitude, UTC
  appDataSize = 14;

  Serial.println();
  Serial.println("===== GPS LOCATIE =====");

  Serial.print("Latitude: ");
  Serial.println(latitude, 6);

  Serial.print("Longitude: ");
  Serial.println(longitude, 6);

  Serial.print("Satellieten: ");
  if (gps.satellites.isValid()) {
    Serial.println(gps.satellites.value());
  } else {
    Serial.println("Onbekend");
  }

  Serial.print("UTC timestamp: ");
  Serial.println(timestamp);

  Serial.println("GPS-payload gereed voor TTN.");
  Serial.println("=======================");

  return true;
}

// ==========================================
// GPS STATUS TONEN
// ==========================================

void printGpsStatus() {

  if (millis() - lastGpsStatus < 10000) {
    return;
  }

  lastGpsStatus = millis();

  Serial.println();
  Serial.println("----- GPS STATUS -----");

  Serial.print("NMEA tekens: ");
  Serial.println(gps.charsProcessed());

  Serial.print("Satellieten: ");
  if (gps.satellites.isValid()) {
    Serial.println(gps.satellites.value());
  } else {
    Serial.println("Onbekend");
  }

  Serial.print("GPS fix: ");

  bool fix =
    gps.location.isValid() &&
    gps.location.age() <= 5000;

  Serial.println(fix ? "JA" : "NEE");

  if (fix) {
    Serial.print("Latitude: ");
    Serial.println(gps.location.lat(), 6);

    Serial.print("Longitude: ");
    Serial.println(gps.location.lng(), 6);
  }

  Serial.println("----------------------");
}


void controleerBewegingssensor() {
  Serial.println("LIS2DW12 sensor controleren...");

  // SDA = GPIO4, SCL = GPIO5
  Wire.begin(4, 5);
  Wire.setClock(100000);

  // WHO_AM_I register uitlezen
  Wire.beginTransmission(0x19);
  Wire.write(0x0F);

  if (Wire.endTransmission(false) != 0) {
    Serial.println("FOUT: LIS2DW12 niet gevonden!");
    return;
  }

  if (Wire.requestFrom((uint8_t)0x19, (uint8_t)1) != 1) {
    Serial.println("FOUT: Geen antwoord van sensor!");
    return;
  }

  uint8_t sensorID = Wire.read();

  Serial.print("Sensor ID: 0x");
  Serial.println(sensorID, HEX);

  if (sensorID == 0x44) {
    Serial.println("LIS2DW12 SUCCESVOL VERBONDEN!");
  } else {
    Serial.println("Onverwachte sensor-ID!");
  }
}

// ==========================================
// SETUP
// ==========================================

void setup() {

  Serial.begin(115200);
  delay(1500);

  Serial.println();
  Serial.println("=======================");
  Serial.println("RM GPS TRACKER START");
  Serial.println("=======================");

  // Controleer TTN-sleutels
  if (!readHex(TTN_DEV_EUI, devEui, 8) ||
      !readHex(TTN_JOIN_EUI, appEui, 8) ||
      !readHex(TTN_APP_KEY, appKey, 16)) {

    Serial.println("FOUT: controleer keys.h");

    while (true) {
      delay(1000);
    }
  }

#if (LORAWAN_DEVEUI_AUTO)
  Serial.println(
    "FOUT: zet LoRaWAN DevEUI op CUSTOM"
  );

  while (true) {
    delay(1000);
  }
#endif

  // Heltec initialiseren
  Mcu.begin(HELTEC_BOARD, SLOW_CLK_TPYE);
  controleerBewegingssensor();

  // Tijdzone UTC
  setenv("TZ", "UTC0", 1);
  tzset();

  // GPS inschakelen
  pinMode(GNSS_POWER, OUTPUT);
  digitalWrite(GNSS_POWER, HIGH);

  // GPS UART starten
  Serial1.setRxBufferSize(2048);

  Serial1.begin(
    115200,
    SERIAL_8N1,
    GNSS_RX,
    GNSS_TX
  );

  Serial.println("GPS gestart.");
  Serial.println("LoRaWAN EU868 OTAA gestart.");
  Serial.println("Wachten op TTN-verbinding...");
}

// ==========================================
// LOOP
// ==========================================

void loop() {

  // GPS-data uitlezen
  while (Serial1.available()) {
    gps.encode(Serial1.read());
  }

  switch (deviceState) {

    // ===== RADIO INITIALISEREN =====

    case DEVICE_STATE_INIT:

      Serial.println("LoRaWAN radio initialiseren...");

      LoRaWAN.init(
        loraWanClass,
        loraWanRegion
      );

      // DR0 werkte tijdens de radiotest
      LoRaWAN.setDefaultDR(0);

      break;

    // ===== VERBINDEN MET TTN =====

    case DEVICE_STATE_JOIN:

      Serial.println("TTN Join-request starten...");

      LoRaWAN.join();

      break;

    // ===== GPS VERZENDEN =====

    case DEVICE_STATE_SEND:

      if (!joinGemeld) {
        joinGemeld = true;

        Serial.println();
        Serial.println("TTN JOIN GESLAAGD!");
        Serial.println("Wachten op GPS-fix...");
      }

      printGpsStatus();

      if (!prepareCoordinates()) {

        if (millis() - lastNotice >= 10000) {

          lastNotice = millis();

          Serial.println(
            "Nog geen verse GPS-fix. Wachten..."
          );
        }

        delay(5);
        break;
      }

      Serial.println();
      Serial.println("GPS naar TTN verzenden...");
      Serial.println("Payload: 14 bytes, poort 2");

      LoRaWAN.send();

      // Verzendcyclus starten
      deviceState = DEVICE_STATE_CYCLE;

      break;

    // ===== VOLGENDE VERZENDING =====

    case DEVICE_STATE_CYCLE:

      Serial.println(
        "Verzendaanvraag verwerkt; volgende cyclus plannen."
      );

      txDutyCycleTime =
        appTxDutyCycle +
        randr(
          -APP_TX_DUTYCYCLE_RND,
          APP_TX_DUTYCYCLE_RND
        );

      LoRaWAN.cycle(txDutyCycleTime);

      deviceState = DEVICE_STATE_SLEEP;

      break;

    // ===== ORIGINELE LORAWAN-SLAAPSTAND =====

    case DEVICE_STATE_SLEEP:

      LoRaWAN.sleep(loraWanClass);

      break;

    default:

      deviceState = DEVICE_STATE_INIT;

      break;
  }
}
