/*
  RM Battery Test v2 - Heltec Wireless Tracker V1.1 (ESP32-S3)

  Test ALLEEN de aangesloten 1S Li-ion/LiPo accu.
  Er is GEEN keys.h, LoRaWAN, GPS of extra library nodig.

  Controleer VOOR het aansluiten van USB:
  - BAT+ / BAT- polariteit en afwezigheid van kortsluiting.
  - Geschikte oplaadbare 1S Li-ion/LiPo (maximaal 4.2 V).

  Seriele monitor: 115200 baud
  GPIO1: batterij ADC; GPIO2: spanningsdeler aanzetten (HIGH).
  Heltec Wireless Tracker V1.1: Vbat = ADC-spanning x 4.9.

  De procenten zijn alleen een SCHATTING vanuit rustspanning.
  Tijdens USB-opladen en onder belasting wijkt dit af.
*/

#include <Arduino.h>
#include <math.h>

const uint8_t BATTERY_ADC_PIN = 1;
const uint8_t BATTERY_ENABLE_PIN = 2;
const float BATTERY_DIVIDER = 4.9f;
const uint8_t NUMBER_OF_READINGS = 16;

struct Level {
  uint16_t millivolts;
  uint8_t percent;
};

const Level LEVELS[] = {
  {3300, 0}, {3500, 5}, {3600, 10}, {3700, 20},
  {3750, 30}, {3800, 40}, {3850, 50}, {3900, 60},
  {3950, 70}, {4000, 80}, {4100, 90}, {4200, 100}
};
const size_t LEVEL_COUNT = sizeof(LEVELS) / sizeof(LEVELS[0]);

uint32_t readBatteryMillivolts() {
  // Zet de spanningsdeler alleen tijdens de meting aan.
  digitalWrite(BATTERY_ENABLE_PIN, HIGH);
  delay(40);

  // ESP32-S3 ADC kalibratie uit de Heltec board package.
  analogReadResolution(12);
  analogSetPinAttenuation(BATTERY_ADC_PIN, ADC_11db);
  (void)analogReadMilliVolts(BATTERY_ADC_PIN); // eerste sample weggooien

  uint32_t sum = 0;
  for (uint8_t i = 0; i < NUMBER_OF_READINGS; i++) {
    sum += analogReadMilliVolts(BATTERY_ADC_PIN);
    delay(5);
  }
  digitalWrite(BATTERY_ENABLE_PIN, LOW);

  const float adcMv = float(sum) / NUMBER_OF_READINGS;
  return uint32_t(lroundf(adcMv * BATTERY_DIVIDER));
}

uint8_t estimatePercent(uint32_t millivolts) {
  if (millivolts <= LEVELS[0].millivolts) return 0;
  if (millivolts >= LEVELS[LEVEL_COUNT - 1].millivolts) return 100;

  for (size_t i = 1; i < LEVEL_COUNT; i++) {
    if (millivolts <= LEVELS[i].millivolts) {
      const uint32_t a = LEVELS[i - 1].millivolts;
      const uint32_t b = LEVELS[i].millivolts;
      const uint32_t p = LEVELS[i - 1].percent;
      const uint32_t q = LEVELS[i].percent;
      return uint8_t(p + ((millivolts - a) * (q - p) + (b - a) / 2) / (b - a));
    }
  }
  return 100;
}

void printBar(uint8_t percent) {
  Serial.print('[');
  const uint8_t bars = uint8_t((uint16_t(percent) * 20 + 50) / 100);
  for (uint8_t i = 0; i < 20; i++) {
    Serial.print(i < bars ? '#' : '-');
  }
  Serial.print(']');
}

void setup() {
  Serial.begin(115200);
  pinMode(BATTERY_ENABLE_PIN, OUTPUT);
  digitalWrite(BATTERY_ENABLE_PIN, LOW);
  delay(1500);

  Serial.println();
  Serial.println("============================================");
  Serial.println("RM BATTERIJTEST V2 - HELTEC TRACKER V1.1");
  Serial.println("Geen TTN-sleutels of keys.h nodig");
  Serial.println("Spanning + geschat percentage iedere 3 sec.");
  Serial.println("============================================");
}

void loop() {
  const uint32_t millivolts = readBatteryMillivolts();

  if (millivolts < 2500 || millivolts > 4400) {
    Serial.printf("ONGELDIGE METING: %lu mV. Controleer accu, polariteit, pinnen en multimeter.\n",
                  (unsigned long)millivolts);
  } else if (millivolts > 4250) {
    Serial.printf("WAARSCHUWING: %.3f V boven verwacht Li-ion bereik! Controleer met multimeter.\n",
                  millivolts / 1000.0f);
  } else {
    const uint8_t percent = estimatePercent(millivolts);
    Serial.printf("BATTERIJ: %.3f V (%lu mV) | SCHATTING: %u%% ",
                  millivolts / 1000.0f, (unsigned long)millivolts,
                  unsigned(percent));
    printBar(percent);
    Serial.println();

    if (millivolts < 3400) {
      Serial.println("WAARSCHUWING: lage accuspanning; controleer veilig opladen.");
    } else if (millivolts > 4200) {
      Serial.println("Controleer of USB aan het opladen is en vergelijk met multimeter.");
    }
  }

  delay(3000);
}
