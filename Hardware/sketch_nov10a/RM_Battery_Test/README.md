# RM Battery Test v2 - Heltec Wireless Tracker V1.1

Deze batterijtest is **een aparte Arduino-sketch**; hij gebruikt geen keys.h,
GPS, LIS2DW12, LoRaWAN of TTN.

## Arduino IDE (Windows)

1. Controleer eerst met een multimeter of BAT+/BAT- correct zijn aangesloten
   en er geen soldeer-kortsluiting is. Gebruik alleen een geschikte oplaadbare
   1S Li-ion/LiPo-accu van maximaal 4.2 V.
2. Sluit Arduino Serial Monitor en open met **File > Open**:
   \`Hardware/sketch_nov10a/RM_Battery_Test/RM_Battery_Test.ino\`.
3. Controleer bovenin de Arduino IDE dat de actieve sketch
   **RM_Battery_Test.ino** heet, dus NIET **RM_GPS_TTN.ino**.
4. Tools > Board: **Heltec Wireless Tracker**.
5. Tools > USB CDC On Boot: **Enabled** (indien de optie zichtbaar is).
6. Tools > Port: kies de correcte COM-poort van de Heltec.
7. Klik op **Upload**, wacht tot het uploaden succesvol eindigt.
8. Open **Serial Monitor**, baudrate **115200**. Druk eventueel eenmaal op RST.

Voorbeeld (geen echte meting):

\`\`\`text
RM BATTERIJTEST V2 - HELTEC TRACKER V1.1
BATTERIJ: 3.850 V (3850 mV) | SCHATTING: 50% [##########----------]
\`\`\`

De Heltec V1.1 meet de accu via **GPIO1** met **GPIO2 HIGH** om
de spanningsdeler te activeren. De omrekening is: Vbat = ADC-spanning x 4.9.

**Let op:** percentage is indicatief voor een 1S Li-ion/LiPo in rust.
Met USB aangesloten kan de cel opladen, en de gemeten spanning is dan
geen betrouwbare indicator voor de resterende capaciteit. Een multimeter
is nodig om de meetfactor te controleren. Deze sketch bevat geen
batterijcapaciteitsmeting en detecteert de laadstatus niet.

De Arduino-melding \`fatal error: keys.h: No such file or directory\`
betekent dat je per ongeluk de GPS-sketch compileert. Open de batterijtest
via het pad hierboven. Voor deze test hoef je GEEN keys.h toe te voegen.

Na afloop kun je de originele GPS/TTN-sketch weer uploaden.
