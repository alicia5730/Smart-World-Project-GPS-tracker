// Heltec Wireless Tracker v1.1, EU868, OTAA, USB-testprototype.
// Vereist Heltec ESP32 board package + HELTEC ESP32 library.
// Kies Wireless Tracker, LoRaWAN Region EU868, DevEUI CUSTOM.
#include "LoRaWan_APP.h"
#include "HT_TinyGPS++.h"
#include "HT_st7735.h"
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
HT_st7735 screen;
// V1.1: GPIO3 voedt GPS EN TFT. Nooit uitzetten voor alleen het scherm.
// GPIO21 bedient de backlight. Bewaar alle Serial-berichten.
const uint8_t SCREEN_LED = 21, SCREEN_PORT = 3, SCREEN_COMMAND = 0xD1;
const uint32_t SCREEN_TIMEOUT_MS = 30000UL; // maximaal 30 seconden zichtbaarheid
bool screenOn = false;
uint32_t screenUntil = 0;
bool screenReady = false;
bool gpsPowered = true;

void screenDetails() {
  if (!screenOn || !screenReady) return;
  screen.st7735_fill_screen(ST7735_BLACK);
  screen.st7735_write_str(0, 0, String("RM GPS TRACKER"));
  screen.st7735_write_str(0, 15, gps.location.isValid() && gps.location.age() < 5000 ? String("GPS: FIX") : String("GPS: LAATSTE FIX"));
  screen.st7735_write_str(0, 30, String("LAT: ") + String(gps.location.lat(), 5));
  screen.st7735_write_str(0, 45, String("LON: ") + String(gps.location.lng(), 5));
  screen.st7735_write_str(0, 60, String("TTN EU868 / OTAA"));
}

void setScreen(bool on) {
  // Bij uitgeschakelde Vext eerst GPS/TFT voeding kort inschakelen.
  if (on && !gpsPowered) {
    digitalWrite(3, HIGH);
    gpsPowered = true;
    delay(20);
    screen.st7735_init();
  }
  screenOn = on;
  digitalWrite(SCREEN_LED, on ? HIGH : LOW);
  if (on) {
    screenUntil = millis() + SCREEN_TIMEOUT_MS;
    screenDetails();
  }
  Serial.printf("Tracker scherm: %s\n", on ? "30 seconden AAN" : "UIT");
}

// TTN downlink: FPort 3, 0xD1 0x01 = 30 s tonen, 0xD1 0x00 = direct uit.
extern "C" void downLinkDataHandle(McpsIndication_t *message) {
  if (!message || !message->RxData || message->Port != SCREEN_PORT ||
      message->BufferSize != 2 || message->Buffer[0] != SCREEN_COMMAND ||
      message->Buffer[1] > 1) return;
  setScreen(message->Buffer[1] == 1);
}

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
  appDataSize = 14; // Behoud bestaande GPS-v1 payload zonder extra bytes.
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
  pinMode(SCREEN_LED, OUTPUT); digitalWrite(SCREEN_LED, LOW);
  // TFT wordt eenmalig geinitialiseerd, daarna standaard donker.
  screen.st7735_init();
  screenReady = true;
  digitalWrite(GNSS_POWER, HIGH); // TFT init mag GPS-voeding niet uitlaten.
  setScreen(false);
  Serial1.setRxBufferSize(2048);
  Serial1.begin(115200, SERIAL_8N1, GNSS_RX, GNSS_TX);
  Serial.println("Start GPS + TTN OTAA. Test buiten met beide antennes aangesloten.");
}
void loop() {
  if (screenOn && (int32_t)(millis() - screenUntil) >= 0) setScreen(false);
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
      if (!gpsPowered) {
        digitalWrite(GNSS_POWER, HIGH);
        gpsPowered = true;
        delay(20);
      }
      if (!prepareCoordinates()) {
        if (millis() - lastNotice >= 10000) {
          lastNotice = millis();
          Serial.printf("Wachten op verse GPS-fix. NMEA tekens: %lu\n", (unsigned long)gps.charsProcessed());
        }
        delay(5);
        break;
      }
      LoRaWAN.send();
      // GNSS hoeft pas bij de volgende geplande locatiebepaling weer aan.
      // Let op: GPIO3 schakelt tegelijk de TFT-voeding uit.
      if (!screenOn) {
        digitalWrite(GNSS_POWER, LOW);
        gpsPowered = false;
      }
      deviceState = DEVICE_STATE_CYCLE;
      break;
    case DEVICE_STATE_CYCLE:
      txDutyCycleTime = appTxDutyCycle + randr(-APP_TX_DUTYCYCLE_RND, APP_TX_DUTYCYCLE_RND);
      LoRaWAN.cycle(txDutyCycleTime);
      deviceState = DEVICE_STATE_SLEEP;
      break;
    case DEVICE_STATE_SLEEP:
      // Schermverlichting niet laten aanstaan tijdens LoRaWAN-slaap.
      if (screenOn) {
        while ((int32_t)(millis() - screenUntil) < 0) {
          delay(50); // alleen na een expliciete gebruikersaanvraag
        }
        setScreen(false);
      }
      if (gpsPowered) {
        digitalWrite(GNSS_POWER, LOW);
        gpsPowered = false;
      }
      LoRaWAN.sleep(loraWanClass);
      break;
    default:
      deviceState = DEVICE_STATE_INIT;
      break;
  }
}
