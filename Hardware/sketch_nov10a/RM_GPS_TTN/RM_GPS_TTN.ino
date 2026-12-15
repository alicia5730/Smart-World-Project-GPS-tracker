/*
 * RM Verkeerstechniek - Heltec Wireless Tracker V1.1 + LIS2DW12 (I2C).
 *
 * USB PROTOTYPE: continu sensor poll; beweging -> zo snel mogelijk TTN-v2
 * bericht (ook zonder GPS-fix). Na beweging volgt een GPS-update zodra een
 * nieuwe fix is verkregen en radio/TTN dit toelaten. Zonder beweging iedere
 * 12 uur een periodiek rapport. TTN FPort 2; 18-byte binaire payload.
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
#include "keys.h"  // lokale OTAA gegevens; niet in openbare repo zetten
#include "rm_payload_v2.h"

// Ook bij foutieve TTN-configuratie moet USB-identificatie blijven werken.
void pollUsbDiscovery();

static const bool USB_TESTMODUS = true; // dit prototype moet aan USB hangen
static const uint32_t REPORT_12H = 12UL * 60UL * 60UL * 1000UL;
static const uint32_t GPS_WAIT_MAX = 180000UL;
static const uint32_t FOLLOWUP_MIN_GAP = 180000UL; // afzonderlijke GPS-follow-up
static const uint32_t RADIO_BUSY_GAP = 12000UL;     // wacht RX1/RX2 af
static const uint32_t MOTION_REARM_IDLE = 30000UL;  // 1 alarm per bewegingsperiode
static const uint32_t SENSOR_SAMPLE_MS = 250UL;
static const int32_t MOTION_THRESHOLD = 1200;
static const uint8_t GPS_POWER = 3, GPS_RX = 33, GPS_TX = 34;
static const uint8_t LIS_SDA = 4, LIS_SCL = 5;
static const uint8_t BAT_READ = 1, BAT_ENABLE = 2;

uint8_t devEui[8] = {}, appEui[8] = {}, appKey[16] = {};
uint8_t nwkSKey[16] = {}, appSKey[16] = {};
uint32_t devAddr = 0;
uint16_t userChannelsMask[6] = {0x00FF, 0, 0, 0, 0, 0};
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
bool periodicDue = false;
bool lastFixState = false;
uint8_t reasonToSend = 3, moveSamples = 0, sensorFailures = 0;
int16_t oldX=0, oldY=0, oldZ=0;
uint32_t lastMotionAt=0, movementDetectedAt=0, lastSampleAt=0, lastRecoveryAt=0;
uint32_t lastSendAt=0, lastValidGpsAt=0, gpsFollowupAfter=0;
uint32_t gpsWaitAt=0, lastNoticeAt=0, lastFixNoticeAt=0;
uint32_t lastSensorEventLogAt=0;
bool hasSentAny = false;

int nibble(char c) {
  if(c >= '0' && c <= '9') return c-'0';
  if(c >= 'a' && c <= 'f') return c-'a'+10;
  if(c >= 'A' && c <= 'F') return c-'A'+10;
  return -1;
}
bool readKey(const char* txt, uint8_t* dst, size_t count) {
  if(!txt || strlen(txt) != count*2) return false;
  for(size_t i=0; i<count; i++) {
    int a=nibble(txt[i*2]), b=nibble(txt[i*2+1]);
    if(a<0 || b<0) return false;
    dst[i] = uint8_t((a<<4)|b);
  }
  return true;
}
bool lisWrite(uint8_t reg, uint8_t value) {
  Wire.beginTransmission(lisAddress);
  Wire.write(reg);
  Wire.write(value);
  return Wire.endTransmission()==0;
}
bool lisRead(uint8_t reg, uint8_t* dst, uint8_t count) {
  Wire.beginTransmission(lisAddress);
  Wire.write(reg);
  if(Wire.endTransmission(false)!=0) return false;
  if(Wire.requestFrom(lisAddress, count)!=count) return false;
  for(uint8_t i=0; i<count; i++) dst[i] = Wire.read();
  return true;
}
bool setupLis() {
  Wire.end();
  Wire.begin(LIS_SDA, LIS_SCL);
  Wire.setClock(100000);
  Wire.setTimeOut(40);
  for(uint8_t address : {uint8_t(0x19), uint8_t(0x18)}) {
    lisAddress = address;
    uint8_t id=0;
    if(lisRead(0x0F, &id, 1) && id==0x44) {
      // BDU + automatic address increment; 50Hz low power.
      if(lisWrite(0x21,0x0C) && lisWrite(0x20,0x40)) {
        prevSample=false; moveSamples=0; sensorFailures=0;
        Serial.printf("LIS2DW12 verbonden: 0x%02X / WHO_AM_I=0x44\n", lisAddress);
        return true;
      }
    }
  }
  return false;
}
void checkMovement() {
  if(!USB_TESTMODUS) return; // diepe slaap kan deze draden niet als wake-bron gebruiken
  uint32_t now=millis();
  if(uint32_t(now-lastSampleAt)<SENSOR_SAMPLE_MS) return;
  lastSampleAt=now;
  if(!sensorOK) {
    if(lastRecoveryAt==0 || uint32_t(now-lastRecoveryAt)>=5000) {
      lastRecoveryAt=now;
      sensorOK=setupLis();
      if(!sensorOK) Serial.println("LIS2DW12 niet bereikbaar (3V3/GND/SDA/SCL)");
    }
    return;
  }
  uint8_t b[6];
  if(!lisRead(0x28,b,6)) {
    prevSample=false; moveSamples=0;
    if(++sensorFailures>=5) {
      sensorOK=false;
      lastRecoveryAt=now;
      Serial.println("LIS2DW12 I2C fout; opnieuw initialiseren...");
    }
    return;
  }
  sensorFailures=0;
  int16_t x=int16_t((uint16_t(b[1])<<8)|b[0]);
  int16_t y=int16_t((uint16_t(b[3])<<8)|b[2]);
  int16_t z=int16_t((uint16_t(b[5])<<8)|b[4]);
  if(prevSample) {
    int32_t delta=labs(int32_t(x)-oldX)+labs(int32_t(y)-oldY)+labs(int32_t(z)-oldZ);
    if(delta>MOTION_THRESHOLD) {
      lastMotionAt=now;
      if(!motionActive) {
        if(++moveSamples>=2) {
          motionActive=true;
          movementPending=true;
          movementDetectedAt=now;
          gpsFollowupPending=true;
          gpsFollowupAfter=now; // GPS-fix moet NA bewegingsdetectie zijn
          Serial.printf("BEWEGING: direct TTN melden (delta=%ld)\n",long(delta));
        }
      } else if(uint32_t(now-lastSensorEventLogAt)>5000) {
        lastSensorEventLogAt=now;
        Serial.printf("Nog in beweging (delta=%ld)\n",long(delta));
      }
    } else {
      moveSamples=0;
      if(motionActive && uint32_t(now-lastMotionAt)>=MOTION_REARM_IDLE) {
        motionActive=false;
        Serial.println("30s stilstand: nieuwe beweging kan weer een alarm geven");
      }
    }
  }
  oldX=x; oldY=y; oldZ=z; prevSample=true;
}
void pollGps() {
  while(Serial1.available()) gps.encode(Serial1.read());
  if(gps.location.isValid() && gps.location.isUpdated() && gps.location.age()<=5000)
    lastValidGpsAt=millis();
  bool fresh=gps.location.isValid() && gps.location.age()<=5000;
  if(fresh && !lastFixState) {
    Serial.printf("GPS FIX: %.6f, %.6f, satellieten=%lu\n",
      gps.location.lat(),gps.location.lng(),gps.satellites.value());
  }
  lastFixState=fresh;
  uint32_t now=millis();
  if(gpsFollowupPending && uint32_t(now-lastFixNoticeAt)>=15000) {
    lastFixNoticeAt=now;
    Serial.printf("GPS-follow-up: vers=%s, satellieten=%lu, NMEA=%lu\n",
      fresh ? "JA":"NEE",gps.satellites.value(),(unsigned long)gps.charsProcessed());
  }
}
bool gpsFresh() {
  return gps.location.isValid() && gps.location.age()<=5000;
}
uint32_t gpsUtc() {
  if(!gpsFresh() || !gps.date.isValid() || !gps.time.isValid()
     || gps.date.age()>5000 || gps.time.age()>5000 || gps.date.year()<2020)
    return 0;
  struct tm t={};
  t.tm_year=gps.date.year()-1900;
  t.tm_mon=gps.date.month()-1;
  t.tm_mday=gps.date.day();
  t.tm_hour=gps.time.hour();
  t.tm_min=gps.time.minute();
  t.tm_sec=gps.time.second();
  time_t epoch=mktime(&t);
  return epoch>0 && uint64_t(epoch)<=UINT32_MAX ? uint32_t(epoch):0;
}
uint16_t batteryMv() {
  // Waarde is alleen ruwe ADC-indicatie; zonder Li-ion batterij of kalibratie
  // mag het dashboard hier GEEN percentage/restduur aan verbinden.
  pinMode(BAT_ENABLE,OUTPUT);
  digitalWrite(BAT_ENABLE,HIGH);
  delay(15);
  analogSetPinAttenuation(BAT_READ,ADC_11db);
  uint32_t mV=uint32_t(lroundf(float(analogReadMilliVolts(BAT_READ))*4.9f));
  digitalWrite(BAT_ENABLE,LOW);
  return mV>=2500 && mV<=4400 ? uint16_t(mV) : 0;
}
bool joined() {
  MibRequestConfirm_t mib={};
  mib.Type=MIB_NETWORK_JOINED;
  return LoRaMacMibGetRequestConfirm(&mib)==LORAMAC_STATUS_OK && mib.Param.IsNetworkJoined;
}
bool buildFrame(uint8_t reason) {
  bool fix=gpsFresh();
  uint8_t sats=(gps.satellites.isValid() && gps.satellites.age()<=10000)
    ? uint8_t(min(255UL,gps.satellites.value())) : 0;
  if(!rmEncodeV2(fix,fix?gps.location.lat():0,fix?gps.location.lng():0,
                 gpsUtc(),reason==2,batteryMv(),sats,reason,appData)) return false;
  appDataSize=18;
  Serial.printf("Payload v2: reden=%u, GPS=%s, beweging=%s, %u bytes\n",
     reason,fix?"JA":"NEE",reason==2?"JA":"NEE",unsigned(appDataSize));
  if(fix) Serial.printf("LOCATIE %.6f, %.6f\n",gps.location.lat(),gps.location.lng());
  return true;
}
void requestImmediateSend(uint8_t reason) {
  // LoRaMAC gebruikt dezelfde timer voor de volgende geplande uitzending.
  TimerStop(&TxNextPacketTimer);
  reasonToSend=reason;
  gpsWaitActive=false;
  deviceState=DEVICE_STATE_SEND;
}
void setup() {
  Serial.begin(115200);
  delay(1200);
  // USB-identiteit betekent dat RM-firmware draait, niet dat OTAA al werkt.
  // Geef de identiteit vóór de sleutel-/DevEUI-check door aan Web Serial.
  Serial.println("RM_HELTEC_READY fw=v2");
  if(!readKey(TTN_DEV_EUI,devEui,8) ||
     !readKey(TTN_JOIN_EUI,appEui,8) ||
     !readKey(TTN_APP_KEY,appKey,16)) {
    Serial.println("FOUT: vul lokale TTN sleutels in keys.h in");
    while(true) { pollUsbDiscovery(); delay(10); }
  }
#if LORAWAN_DEVEUI_AUTO
  Serial.println("Kies Tools > LoRaWAN DevEUI > CUSTOM");
  while(true) { pollUsbDiscovery(); delay(10); }
#endif
  Mcu.begin(HELTEC_BOARD,SLOW_CLK_TPYE);
  setenv("TZ","UTC0",1);
  tzset();
  pinMode(GPS_POWER,OUTPUT);
  digitalWrite(GPS_POWER,HIGH);
  Serial1.setRxBufferSize(2048);
  Serial1.begin(115200,SERIAL_8N1,GPS_RX,GPS_TX);
  sensorOK=setupLis();
  if(!sensorOK) Serial.println("LIS2DW12 niet gevonden; bedrading controleren");
  Serial.println("RM-GPS v2 USB prototype: beweging = direct, anders elke 12 uur");
  Serial.println("RM_HELTEC_READY fw=v2");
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
  pollGps();
  checkMovement();
  uint32_t now=millis();
  switch(deviceState) {
    case DEVICE_STATE_INIT:
      LoRaWAN.init(loraWanClass,loraWanRegion);
      LoRaWAN.setDefaultDR(0);
      break;
    case DEVICE_STATE_JOIN:
      LoRaWAN.join();
      break;
    case DEVICE_STATE_SEND: {
      if(!joined()) {
        // JOIN is nog bezig: nooit packet maken voordat TTN-sessie bestaat.
        Mcu.timerhandler(); Radio.IrqProcess(); delay(10);
        break;
      }
      if(movementPending) reasonToSend=2;
      if(hasSentAny && uint32_t(now-lastSendAt)<RADIO_BUSY_GAP) {
        Mcu.timerhandler(); Radio.IrqProcess(); delay(10);
        break;
      }
      if(reasonToSend!=2) {
        if(!gpsWaitActive) {
          gpsWaitActive=true; gpsWaitAt=now;
          Serial.println("Geplande meting: GPS-fix zoeken (max 3 min)...");
        }
        if(!gpsFresh() && uint32_t(now-gpsWaitAt)<GPS_WAIT_MAX) {
          if(uint32_t(now-lastNoticeAt)>10000) {
            lastNoticeAt=now;
            Serial.printf("Wachten GPS-fix, NMEA=%lu\n",(unsigned long)gps.charsProcessed());
          }
          Mcu.timerhandler(); Radio.IrqProcess(); delay(10);
          break;
        }
      }
      uint8_t reason=reasonToSend;
      const bool initialMotionAlert = movementPending;
      if(!buildFrame(reason)) { Serial.println("Payload-encode mislukt"); delay(1000); break; }
      // Heltec send() is non-blocking; 'verzendaanvraag' != ontvangen bij TTN.
      if(reason==2 && initialMotionAlert) {
        Serial.printf("DIAGNOSE BEWEGING -> RADIO-AANVRAAG: %lu ms\n",
          (unsigned long)(millis()-movementDetectedAt));
      }
      LoRaWAN.send();
      Serial.printf("TTN VERZENDAANVRAAG: reden=%u, GPS=%s (geen ontvangstbevestiging)\n",
        reason,gpsFresh()?"JA":"NEE");
      lastSendAt=millis();
      hasSentAny=true;
      firstReport=false;
      periodicDue=false;
      if(reason==2) movementPending=false;
      // GPS-follow-up uitsluitend na een werkelijk nieuwe fix na beweging.
      // Direct motion alert is NIET hetzelfde als de latere eindpositie.
      // Een nieuwe GPS-follow-up is pas voltooid na stilstand.
      if(reason==2 && !initialMotionAlert && !motionActive && gpsFresh() &&
         lastValidGpsAt>=lastMotionAt) gpsFollowupPending=false;
      if(reason!=2 && gpsFresh() && lastValidGpsAt>=gpsFollowupAfter)
        gpsFollowupPending=false;
      reasonToSend=1;
      gpsWaitActive=false;
      deviceState=DEVICE_STATE_CYCLE;
      break;
    }
    case DEVICE_STATE_CYCLE:
      // Periodieke timer iedere 12 uur reset vanaf laatste verzendaanvraag.
      LoRaWAN.cycle(REPORT_12H);
      deviceState=DEVICE_STATE_SLEEP;
      break;
    case DEVICE_STATE_SLEEP:
      if(USB_TESTMODUS) {
        Mcu.timerhandler();
        Radio.IrqProcess();
        bool followupReady=gpsFollowupPending && !motionActive && gpsFresh() &&
          (lastValidGpsAt>=lastMotionAt) &&
          hasSentAny && uint32_t(now-lastSendAt)>=FOLLOWUP_MIN_GAP;
        if(joined() && (movementPending || followupReady)) {
          // Een GPS-follow-up is geen tweede bewegingsalarm.
          // Gebruik de bestaande locatie/periodiek-code (reden 1) voor follow-up.
          requestImmediateSend(movementPending ? 2 : 1);
          if(followupReady && !movementPending)
            Serial.println("Nieuwe GPS-fix na beweging: TTN locatie-follow-up");
        }
        delay(10);
      } else {
        LoRaWAN.sleep(loraWanClass);
      }
      break;
    default:
      deviceState=DEVICE_STATE_INIT;
      break;
  }
}
