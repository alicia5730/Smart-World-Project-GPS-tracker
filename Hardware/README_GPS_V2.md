# RM-GPS v2: installatie en grenzen

Branch: fix/gps-motion-ttn-pipeline. Scope: Heltec Wireless Tracker V1.1 + LIS2DW12; TTN MQTT; SQLite-gegevensopslag; compatibele Excel voor het bestaande dashboard. GEEN dashboard-demo-bestanden gewijzigd.

## Beweging, GPS en verzending
- Beweging bij actieve Heltec: meteen een v2-uplink aanvragen op FPort 2 (18 bytes). De GPS-fix hoeft daarvoor niet beschikbaar te zijn.
- Stilstand: een gepland GPS-rapport iedere 12 uur; na OTAA join ook een initieel rapport.
- Na bewegingsbericht zonder verse GPS-fix: een extra GPS-follow-up zodra een fix NA de beweging beschikbaar is, met minimaal 3 minuten tussen aanvragen.
- EU868 dutycycle, TTN-netwerkdekking en LoRaMAC kunnen daadwerkelijke verzending vertragen. Een Serial Monitor-regel bewijst geen TTN-ontvangst.
- USB_TESTMODUS=true: sensor pollt continu; voor testen op USB. USB_TESTMODUS=false heeft geen bewegingsdetectie tijdens diepe slaap. Voor batterijgebruik is LIS2DW12 INT1 naar ESP32-wake-pin plus apart ontwerp nodig.
- Sensor: 3V3, GND, SDA=GPIO4, SCL=GPIO5; detecteert I2C-adres 0x18 of 0x19. GNSS antenne EN LoRa 868 MHz antenne moeten aangesloten zijn.
- Batterij: ongekalibreerde spanning, GEEN betrouwbaar percentage of restduur. Test met multimeter en echte batterij.

## Zeer belangrijk: TTN sleutels veiligstellen
De eerdere openbare GitHub-geschiedenis bevatte een echte TTN AppKey. Deze is uit de branch verwijderd, maar niet uit de Git-geschiedenis. VERNIEUW de AppKey in TTN en werk de lokale keys.h bij. Verander GEEN sleutels in een openbaar commit en publiceer geen log met de AppKey.
Maak eerst een kopie van je huidige lokale keys.h buiten de repository. Schakelen naar deze branch verwijdert het getrackte keys.h-bestand uit de checkout. Kopieer keys.example.h naar keys.h, vul je nieuwste DevEUI, JoinEUI en geroteerde AppKey in. De nieuwe .gitignore negeert keys.h.
Ook de bestaande getrackte dashboard-authenticatiegeheimen moeten apart worden geroteerd; wegens jouw verzoek zijn dashboardbestanden op deze branch niet gewijzigd.

## Installatie
Arduino IDE: Heltec Wireless Tracker V1.1; LoRaWAN regio EU868; DevEUI CUSTOM. Gebruik alleen de ene RM_GPS_TTN.ino in zijn map met rm_payload_v2.h en lokale keys.h. Serial Monitor 115200 baud. Upload en hardwaretest vereist.

PowerShell vanaf repositoryroot:

    cd Hardware\data
    py -m pip install -r requirements.txt

EENMALIGE import van bestaande echte TTN-geschiedenis en verwijderen van DEMO-trackers uit dashboardwerkmap (automatische BACK-UP vóór reset):

    py -u .\ttn_naar_excel.py --migrate-excel --reset-demo

Aanvullend eventueel afgekeurde berichten herstellen:

    py -u .\ttn_naar_excel.py --recover-rejected

Live TTN MQTT ontvanger starten:

    py -u .\ttn_naar_excel.py

Gebruik de interactieve API-key prompt of TTN_API_KEY als omgevingsvariabele. Laat credentials buiten config.json. De ontvanger gebruikt bestaande mqtt_host, mqtt_username en instance_port uit config.json.

SQLite database: Hardware/data/gps_tracking.db. Dit is voortaan de bron van waarheid. De ontvanger schrijft automatisch de bestaande 12 kolommen in dashboard-demo/data/trackers.xlsx. Tabblad Projecten, bekende materiaalnamen en projectkoppelingen blijven intact. Onbekende DevEUI krijgt Niet gekoppeld en Onbekend. Als er nooit geldige GPS is geweest, blijft de gebeurtenis in SQLite en verschijnt er nog geen marker (de bestaande kaart vereist coördinaten). Bij GPS=NEE wordt nooit de oude positie vervangen door 0,0.

Dashboard starten in tweede terminal (niet gewijzigd):

    cd dashboard-demo
    npm.cmd ci
    npm.cmd start

http://localhost:8080

BELANGRIJKE GRENZEN: De oorspronkelijke GitHub app.js leest Excel alleen bij paginalaad. Deze branch verandert app.js of server.js niet. Automatische schermverversing en echt vloeiende push-updates zijn zonder UI-wijziging niet gegarandeerd. De backend actualiseert trackers.xlsx automatisch, maar de website moet dat volgens zijn bestaande code opnieuw laden.
Eveneens kan het originele dashboard een ontbrekend batterijpercentage als 100% tonen: dat is een UI-beperking die onder dit expliciete wijzigingsverbod niet aangepast kan worden.

## Testen

    py -m unittest discover -s Hardware/tests -p "test_*.py" -v

Test de volledige keten op echte hardware: GPS=NEE beweging -> SQLite event en laatste oude locatie; GPS=JA na verplaatsing -> nieuwe coördinaten; stilstand 12 uur; dubbele uplink -> deduplicatie; uitval -> MQTT reconnect. Python-tests draaien via GitHub Actions.

## Productiegeschiktheid
Voor 3.000–4.000 trackers is TTN Sandbox NIET de bedrijfsoplossing. Voor productie: betaald/private LoRaWAN-netwerk inclusief gateway- en airtimecapaciteit, provisioning/rotatie, batterijonderzoek, wake-interrupt, kostenmodel, monitoring, back-ups, privacy en multi-user dataopslag. SQLite + compatibele Excel is nu bewust een prototype op één computer, niet de definitieve productiearchitectuur.
