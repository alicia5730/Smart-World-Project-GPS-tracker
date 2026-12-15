/*
 * RM Verkeerstechniek | Battery test | Heltec Wireless Tracker V1.1
 *
 * TESTSKETCH: vervangt tijdelijk de GPS/TTN-sketch. Geen LoRa, GPS of keys.h nodig.
 * Open Arduino Serial Monitor op 115200 baud voor spanning en GESCHAT percentage.
 *
 * ALLEEN voor een oplaadbare 1S Li-ion/LiPo-batterij (nominaal 3,7 V,
 * maximaal 4,2 V). Controleer de + en - polariteit van de accustekker!
 * Sluit geen AA, LiFePO4 of 2S-accu op deze laadconnector aan.
 *
 * V1.1: GPIO1 = Vbat_Read (ADC1_CH0), GPIO2 = ADC Ctrl (HIGH = aan).
 * Volgens Heltec: VBAT = Vbat_Read * 4.9.
 *
 * BELANGRIJK: percentage is slechts een spanningsschatting, GEEN echte
 * capaciteitsmeting. Temperatuur, belasting, celtype en opladen via USB
 * kunnen het percentage flink beinvloeden. Bij USB-voeding kan de accu
 * worden opgeladen; de spanning is dan niet de rustspanning.
 */

#include <Arduino.h>
#include <math.h>

static constexpr uint8_t VBAT_ADC_PIN  = 1;
static constexpr uint8_t VBAT_CTRL_PIN = 2;
static constexpr float VBAT_DIVIDER    = 4.9f;  // V1.1 datasheet, met multimeter kalibreren
static constexpr uint8_t SAMPLE_COUNT = 20;
static constexpr uint32_t REPORT_EVERY_MS = 3000UL;

// Indicatieve, niet-lineaire 1S Li-ion/LiPo spanningscurve in rust.
// De waarden zijn alleen bedoeld voor een snelle functietest.
struct BatteryPoint {
  uint16_t millivolts;
  uint8_t percent;
};

static constexpr BatteryPoint SOC_TABLE[] = {
  {3300,   0}, {3500,   5}, {3600,  10}, {3700,  20},
  {3750,  30}, {3800,  40}, {3850,  50}, {3900,  60},
  {3950,  70}, {4000,  80}, {4100,  90}, {4200, 100}
};
static constexpr size_t SOC_POINTS = sizeof(SOC_TABLE) / sizeof(SOC_TABLE[0]);

// Retourneer een gemiddelde van meerdere ADC-metingen; 0 = ongeldig/afwezig.
uint16_t readBatteryMillivolts() {
  pinMode(VBAT_CTRL_PIN, OUTPUT);
  digitalWrite(VBAT_CTRL_PIN, HIGH);
  delay(25); // spanningsdeler laten stabiliseren

  analogReadResolution(12);
  analogSetPinAttenuation(VBAT_ADC_PIN, ADC_11db);
  (void)analogReadMilliVolts(VBAT_ADC_PIN); // eerste ADC-meting weggooien
  delay(5);

  uint32_t sumAdcMv = 0;
  for (uint8_t i = 0; i < SAMPLE_COUNT; ++i) {
    sumAdcMv += analogReadMilliVolts(VBAT_ADC_PIN);
    delay(3);
  }
  digitalWrite(VBAT_CTRL_PIN, LOW); // deler uitschakelen na meting

  const float adcMv = float(sumAdcMv) / float(SAMPLE_COUNT);
  const uint32_t batteryMv = uint32_t(lroundf(adcMv * VBAT_DIVIDER));
  if (batteryMv < 2500 || batteryMv > 4400) return 0;
  return uint16_t(batteryMv);
}

uint8_t estimatedBatteryPercent(uint16_t batteryMv) {
  if (batteryMv <= SOC_TABLE[0].millivolts) return 0;
  if (batteryMv >= SOC_TABLE[SOC_POINTS - 1].millivolts) return 100;

  for (size_t i = 1; i < SOC_POINTS; ++i) {
    if (batteryMv <= SOC_TABLE[i].millivolts) {
      const BatteryPoint &low = SOC_TABLE[i - 1];
      const BatteryPoint &high = SOC_TABLE[i];
      const uint32_t deltaV = batteryMv - low.millivolts;
      const uint32_t rangeV = high.millivolts - low.millivolts;
      const uint32_t rangePct = high.percent - low.percent;
      return uint8_t(low.percent + (deltaV * rangePct + rangeV / 2) / rangeV);
    }
  }
  return 100;
}

void printBatteryBar(uint8_t percent) {
  const uint8_t filled = uint8_t((uint16_t(percent) * 20 + 50) / 100);
  Serial.print('[');
  for (uint8_t i = 0; i < 20; ++i) Serial.print(i < filled ? '#' : '-');
  Serial.print(']');
}

void setup() {
  Serial.begin(115200);
  pinMode(VBAT_CTRL_PIN, OUTPUT);
  digitalWrite(VBAT_CTRL_PIN, LOW);
  delay(1200);
  Serial.println();
  Serial.println("=== RM HELTEC V1.1 | BATTERIJTEST ===");
  Serial.println("Meet GPIO1 via GPIO2, deler x4.9");
  Serial.println("1S Li-ion/LiPo 3.7 V nominaal, max. 4.2 V");
  Serial.println("Percentage is GESCHAT; USB-opladen vertekent de meting.");
  Serial.println("Gebruik een multimeter om de ADC te controleren.");
  Serial.println("--------------------------------------------");
}

void loop() {
  static uint32_t lastReportAt = 0;
  const uint32_t now = millis();
  if (lastReportAt != 0 && uint32_t(now - lastReportAt) < REPORT_EVERY_MS) {
    delay(20);
    return;
  }
  lastReportAt = now;
  const uint16_t batteryMv = readBatteryMillivolts();

  if (batteryMv == 0) {
    Serial.println("BATTERIJ: geen betrouwbare ADC-waarde. Is een accu aangesloten?");
    Serial.println("Controleer batterij, connector, V1.1-versie en ADC-kalibratie.");
    return;
  }

  Serial.printf("Spanning: %.3f V (%u mV) | Geschat: ",
                batteryMv / 1000.0f, unsigned(batteryMv));
  if (batteryMv > 4250) {
    Serial.println("ONBEKEND - te hoge spanning; controleer multimeter/bedrading!");
    return;
  }
  const uint8_t percent = estimatedBatteryPercent(batteryMv);
  Serial.printf("%u%% ", unsigned(percent));
  printBatteryBar(percent);
  Serial.println();

  if (batteryMv < 3300) {
    Serial.println("WAARSCHUWING: lage accuspanning. Niet verder ontladen.");
  } else if (batteryMv < 3600) {
    Serial.println("Let op: accu is vermoedelijk bijna leeg.");
  } else if (batteryMv > 4200) {
    Serial.println("LET OP: >4.20 V; controleer USB-opladen en ADC-kalibratie.");
  }
}
