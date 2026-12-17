# Hardware — Heltec Wireless Tracker V1.1

## Onderdelen
Heltec Wireless Tracker V1.1, LIS2DW12 I²C-module, geschikte GNSS- en EU868-LoRa-antennes, USB-datakabel en een geschikte beveiligde 1S-accu/connector. De pilot gebruikt een Japcell INR18650 3500 mAh volgens de projectopstelling; capaciteit is geen bewezen gebruiksduur.

## Aansluiten
Schakel USB en batterij uit vóór bedrading. Controleer pinlabels, niet de volgorde van de header. Draadkleuren zijn slechts conventies.

| Heltec | LIS2DW12 | Voorbeeldkleur |
|---|---|---|
| 3V3 | VCC | rood |
| GND | GND | zwart |
| GPIO 4 | SDA | groen |
| GPIO 5 | SCL | geel |

Firmware detecteert I²C-adres 0x18/0x19. Controleer losse contacten en beschadigde jumperdraden. Sluit de accu uitsluitend op de passende batterijconnector aan; verifieer polariteit en spanning met een multimeter. Geen beschadigde cellen of primaire niet-oplaadbare batterijen aan een laadkring aansluiten. Houd de antennes aangesloten.

## Firmware
Open [RM_GPS_TTN_Display.ino](../Hardware/sketch_nov10a/RM_GPS_TTN_Display/RM_GPS_TTN_Display.ino) in Arduino IDE. Selecteer Heltec Wireless Tracker V1.1, EU868, custom DevEUI, correcte COM-poort en USB CDC On Boot indien beschikbaar. Gebruik de passende Heltec-boardbibliotheken. Maak lokaal naast de sketch een keys.h:
```cpp
#pragma once
const char *TTN_DEV_EUI = "16_HEX_TEKENS";
const char *TTN_JOIN_EUI = "16_HEX_TEKENS";
const char *TTN_APP_KEY = "32_HEX_TEKENS";
```
Vervang de placeholders door eigen TTN-waarden. Commit dit bestand nooit. Upload en controleer Serial Monitor op 115200 baud. RM_IDENTIFY hoort RM_HELTEC_READY fw=v2 op te leveren. Controleer join en uplink onafhankelijk in TTN.

## Gebruik en diagnose
Het TFT is standaard donker; druk na opstarten op USER/BOOT (GPIO0) voor de schermpagina's wanneer de firmware/radiostatus dit toelaat. GPIO3 voedt GPS en TFT, GPIO21 regelt backlight. Beweging vraagt een extra uplink aan; periodieke rapportage circa 12 uur, opnieuw geankerd bij reboot. GPS vereist een geldige fix.
Test USB en batterij afzonderlijk. Meet spanning onder belasting; ontbrekende batterijmeting betekent onbekend, niet leeg. USB_TESTMODUS=true is een prototype-instelling, geen bewezen zuinige productieconfiguratie. Zie [beperkingen](BEKENDE_BEPERKINGEN.md).
