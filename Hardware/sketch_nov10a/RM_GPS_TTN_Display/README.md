# RM-GPS Display v3 — Heltec Wireless Tracker V1.1

This is a NEW independent sketch. The original RM_GPS_TTN.ino and RM_Battery_Test.ino are unchanged.

## Arduino IDE
Open Hardware/sketch_nov10a/RM_GPS_TTN_Display/RM_GPS_TTN_Display.ino.
Select Heltec Wireless Tracker (V1.1) / ESP32-S3, region EU868,
LoRaWAN DevEUI CUSTOM, USB CDC On Boot Enabled if available, correct COM port.
Use Heltec board package libraries LoRaWan_APP.h, HT_TinyGPS++.h, HT_st7735.h.
The needed rm_payload_v2.h is in this folder.

**No keys.h needed to test display, GPS and battery.** In that case the
device compiles, displays TTN GEEN KEYS and does not send TTN frames.
To enable TTN OTAA, copy keys.example.h to a LOCAL keys.h IN THIS SAME FOLDER,
then fill your own ROTATED TTN DevEUI, JoinEUI and AppKey. NEVER commit keys.h.
The former TTN AppKey was exposed in public Git history; rotate it first.

## Eerst werkende OTAA-sleutels overnemen (belangrijk bij sketchwissel)

**Dit is een aparte Arduino-sketchmap.** `RM_GPS_TTN/keys.h` wordt NIET
automatisch gelezen door `RM_GPS_TTN_Display/RM_GPS_TTN_Display.ino`.
De oude GPS-only sketch kon dus gewoon joinen terwijl de display-sketch
met dezelfde hardware `TTN UIT` meldt. Dit betekent niet dat de bestaande
DevEUI/JoinEUI/AppKey inhoudelijk verkeerd zijn.

Voer vanuit PowerShell op de **eigen Windows-computer** uit:

```powershell
cd Hardware\sketch_nov10a\RM_GPS_TTN_Display
powershell -ExecutionPolicy Bypass -File .\herstel-ttn-keys.ps1
```

Het script gebruikt `keys.h` in deze map als die al aanwezig is. Anders
kopieert het veilig de eerder werkende `..\RM_GPS_TTN\keys.h`.
Het controleert alleen lengte en HEX-vorm van de drie waarden en laat
geen waarden zien. Het zal een bestaand `keys.h` **nooit overschrijven**.
Het bestand blijft lokaal en staat in `.gitignore`.

Upload vervolgens **de display-sketch opnieuw**, met `EU868` en
`LoRaWAN DevEUI: CUSTOM`. Alleen het bestand kopiëren verandert de reeds
geflashte firmware niet. Verwacht `TTN EU868 OTAA gereed voor join`,
`joining...`, en na een succesvolle radioverbinding `joined`.
Geen `joining...`? Bekijk de nieuwe specifieke `TTN KEYS`-melding.
`joining...` maar geen `joined`? Onderzoek TTN Join-request/Join-accept,
de antenne en ontvangstvensters. Dit staat los van de Cloudflare webhook
en van de TTN-downlink-API-key voor de schermtoggle.

## LCD 160x80: 4 live pages
When the screen is visible, pages change every 8 seconds; PRG/BOOT cycles pages.
1. Overview: tracker label, GNSS fix, satellites, raw battery voltage, motion, TTN join, Tx requests.
2. Coordinates: latitude, longitude, satellites, HDOP, speed, altitude, UTC.
3. Network: TTN join, LoRa uplink REQUEST count/age/type; real reception UNKNOWN.
4. Battery and LIS2DW12: raw millivolts, percentage UNKNOWN until calibration, motion, NMEA count, uptime.
Serial Monitor 115200 baud also prints a summary every 15 seconds.
RM_IDENTIFY yields RM_HELTEC_READY fw=v2 (compatible with existing dashboard).

The display and GPS SHARE GPIO3 power on V1.1. GNSS UART1 GPIO33/34.
LIS2DW12 is I2C SDA4 / SCL5 (address 0x18/0x19).
Battery uses ADC GPIO1, voltage divider enable GPIO2.
TRACKER_NAME in the sketch is the physical screen label; the dashboard
tracker name/project/material is linked separately by DevEUI and not transmitted.

## Display op aanvraag (batterijbesparing)

De vier bestaande pagina's en alle Serial-diagnose blijven bestaan, maar het TFT
staat na opstarten standaard donker. Druk kort op BOOT/PRG (na boot) om het scherm
30 seconden te tonen; druk opnieuw om van pagina te wisselen. Ook via het
dashboard kun je per tracker **30 sec aan** of **uit** aanvragen.

De schermcommando's zijn TTN downlinks op **FPort 3**:
`D1 01` = 30 sec tonen; `D1 00` = uit. De bestaande GPS-uplink blijft
**FPort 2 / 18 bytes**. Een Class A-downlink komt pas bij de **volgende uplink**
aan, niet direct. In het dashboard staat daarom uitsluitend "in TTN-wachtrij",
nooit een fictieve bevestiging van de fysieke schermstand.

**Heltec V1.1:** GPIO21 is alleen TFT-backlight (active HIGH), GPIO3 voedt
TFT **én GPS**. GPIO3 blijft HIGH. GPS/motion/TTN blijven werken met donker
scherm. Dit is een USB-testprototype (`USB_TESTMODUS=true`): echte diepe
slaap en batterijlevensduur zijn nog **niet** getest of geoptimaliseerd.

## Existing TTN protocol preserved
EU868, OTAA, FPort 2, 18-byte RM-GPS-v2 frame unchanged. reason=1 periodic or
GPS follow-up, 2 motion, 3 startup. No TTN decoder or database migration.
Motion requested as soon as the network permits, GPS location update after motion
when new fix and duty-cycle allow; 2 scheduled reports per 24 hours (~12h intervals)
independent of movement, anchored to first MAC-accepted uplink after boot.
After a reboot, the 12h anchor restarts. Not a fixed 08:00/20:00 clock.
Radio send is asynchronous and unconfirmed: TX REQUEST is **not**
proof that any gateway, TTN or the SQLite database received the message.

## Current operational pipeline (Cloudflare)
Heltec -> LoRaWAN gateway -> TTN application `rm-gps` -> Custom webhook
`rm-gps-cloud` (Basic auth, JSON uplinks, path `/api/ttn/uplink`) ->
Cloudflare Worker `rm-gps-tracker` -> D1 `rm-gps-cloud` -> secure dashboard.
TTN webhook and Worker operate even with the laptop or browser turned off.
Correct TTN URL path with NO trailing spaces. Battery raw volts and last contact
are shown per tracker in the dashboard and the Excel-compatible CSV.

The following old Python receiver instructions are legacy/local alternatives,
not required for the currently deployed Cloudflare dashboard.

## Very important: laptop off vs browser closed
Heltec -> LoRaWAN gateway -> The Things Network -> Python MQTT receiver
Hardware/data/ttn_naar_excel.py -> Hardware/data/gps_tracking.db
-> live JSON -> Node dashboard (localhost).

If the browser is closed, no one is logged in, or the Node server is stopped,
the independent PYTHON receiver can still ingest TTN messages into SQLite
AS LONG AS IT IS RUNNING and has an internet connection.
If the laptop or Python receiver is OFF, that local SQLite cannot receive
new data; TTN is not a permanent guaranteed buffer. For uninterrupted storage
use an always-on server or Raspberry Pi / cloud MQTT receiver with backups.

Run the receiver on the DB computer:
  cd Hardware/data
  py -m pip install -r requirements.txt
  py -u ttn_naar_excel.py
The TTN API key is requested locally or read from TTN_API_KEY; never share it.

## Battery power warning / no USB symptom
You measured around 3.927V with USB connected, but the board does NOT start
when USB is unplugged. This firmware CANNOT correct a solder/connector/power
fault. First check BAT+ and BAT- polarization and voltage with USB disconnected,
using a multimeter without shorting pins; inspect protection circuit/switch
and solder joints. Stop immediately for heat, swelling or wrong polarity.
Do NOT rely on battery-only operation until the physical power fault is fixed.

Firmware sends the median of 5 uncalibrated ADC samples as battery millivolts
in EVERY existing v2 FPort 2 frame. TFT and Cloudflare dashboard no longer
invent a battery percentage or remaining days. Charge/USB and absent batteries
may distort readings; validate against a real cell and a multimeter before
enabling calibrated low-battery warnings.

USB_TESTMODUS=true: no deep sleep; TFT and GPS stay active and the LIS2DW12
is polled. This is for USB test, NOT multi-month battery operation.
Turning it false does not give motion wake-up; production requires accelerometer
INT1 wiring and a power budget. Both GPS and LoRa antennas should be attached.

## Validation
This new display-enabled sketch is code-reviewed and has CI static contract
tests, but is NOT compiled on your local Heltec board or field-tested on TTN.
After upload, check Serial Monitor and TTN Live Data. Keep PR #46 draft until
actual GPS-fix, motion, uplink reception and battery hardware tests are done.

## JOIN=NEE, beweging werkt, maar geen uplinks in TTN

Als TTN Live Data herhaaldelijk `join-request`, `join-accept` en eventueel
`Downlink successfully transmitted` laat zien, terwijl Heltec `TTN_JOIN=NEE`
en `TX_REQUESTS=0` meldt, heeft de Heltec de OTAA-join nog niet voltooid.
Er zijn dan **nul** bewegingsuplinks — niet "een trage Cloudflare-webhook".

De firmware geeft nu **eerst** de LoRaMAC timers/radio-IRQ aandacht, vóór
GPS-parsing, LIS-I2C en TFT-redraw. Tijdens het joinproces wordt het
scherm maximaal ongeveer elke 10 s bijgewerkt in plaats van 1,8 s;
na `TTN JOIN GELUKT` werkt het TFT weer normaal.
Beweging blijft als pending event bewaard totdat join is gelukt en
radio/duty-cycle versturen toelaat. `BEWEGING: vastgelegd` is nog **niet**
het bewijs dat TTN de beweging ontvangen heeft.

Controleer vervolgens in TTN de **gateway** Live Data: is de downlink
werkelijk uitgezonden? Is het de bedoelde gateway? Controleer LoRa-antenne
(SX1262), afstand, signaalkwaliteit, EU868 en RX-vensters. Probeer niet
herhaaldelijk te resetten of onbegrensd schudden; join-verkeer en uplinks
verbruiken airtime. Het public TTN communitynetwerk heeft een airtimebeleid.
Geen TTN-sleutels delen of aan de firmwarelog toevoegen.

Als `TTN JOIN GELUKT` verschijnt, test één bewegingsperiode en zoek
`Forward uplink data message` met FPort 2 bij het TTN-device; pas daarna
Cloudflare D1 controleren.
