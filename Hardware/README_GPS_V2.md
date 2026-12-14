# RM-GPS v2 — firmware, TTN, SQLite en live dashboard

**Branch:** fix/gps-motion-ttn-pipeline | **Pull request:** #46 (draft)

De bestaande dashboardvormgeving blijft 100% behouden: er zijn geen wijzigingen
in styles.css en de HTML-structuur blijft hetzelfde. Functioneel zijn
server.js en app.js aangesloten op live-data.js.

## Hoe de gegevens stromen

Heltec Wireless Tracker V1.1 + DFRobot LIS2DW12 -> LoRaWAN EU868/OTAA ->
The Things Stack (TTN) -> Python MQTT-ontvanger -> SQLite gps_tracking.db ->
atomische JSON-snapshot -> ingelogde Node.js API -> SSE -> bestaand dashboard.

Daarnaast actualiseert Python **op een aparte achtergrondthread** de bestaande
dashboard-demo/data/trackers.xlsx met dezelfde twaalf kolommen. **Deze Excel-export
blokkeert een nieuwe live-melding niet meer**. De Python MQTT-callback bewaart de
ontvangen uplink duurzaam en wekt direct de SQLite-verwerker, zonder de vroegere
wachttijd van vijf seconden. De Node SSE-server stuurt vervolgens het signaal
naar de browser (bestandscontrole circa één seconde). De website leest voor LIVE-gegevens nu JSON
in plaats van de hele Excel-werkmap bij iedere wijziging. Alleen de betreffende
kaartmarker wordt verplaatst; de pagina wordt niet opnieuw geladen.
Bij een tijdelijke verbroken SSE-verbinding probeert de browser reconnect;
er is ook een stille synchronisatie iedere minuut.

## Vertragingen onderzoeken
De Serial Monitor meldt wanneer de sensor een beweging ontdekt en wanneer
LoRaWAN.send() wordt aangevraagd:
- DIAGNOSE BEWEGING -> RADIO-AANVRAAG: ... ms
- TTN VERZENDAANVRAAG: ... (GEEN bewijs dat gateway het ontving)

De Python-console geeft per MQTT-bericht:
- TTN ontvangen: ...; TTN->Python=...s
- LIVE JSON bijgewerkt: ... (geen Excel-herlezing)
- TTN -> LIVE verwerkt: ...

Deze tijdstippen meten verschillende stappen:
- Arduino detectie -> LoRaWAN-aanvraag: lokale firmware en mogelijke join;
- aanvraag -> TTN Live data: radio en netwerk; kan vertragen door EU868 dutycycle,
  spreading factor, gateways, join en dekking; verzending is niet gegarandeerd;
- TTN received_at -> Python: MQTT transport, via aparte Python-regel;
- Python callback -> LIVE JSON: SQLite en bestands-snapshot, direct aangestuurd;
- LIVE JSON -> browser: SSE (normaal rond één seconde plus netwerk).

Zonder gesynchroniseerde klok is de Arduino-naar-TTN-tijd niet uit
losse millis()- en pc-kloktijden te reconstrueren. Vergelijk met de
TTN Live data received_at en test buiten met beide antennes aangesloten.


**Demo-trackerregels worden nooit in de live-API getoond.** Alleen DevEUI's
waarvan daadwerkelijk TTN-metingen in SQLite staan, verschijnen. Een echte
tracker zonder eerste GPS-fix kan in de tabel staan, maar nog niet op de kaart.

Het dashboard onderscheidt:
- Laatste TTN-contact (beweging mag zonder GPS-fix);
- Laatste geldige GPS-locatie en GPS-tijd (niet overschrijven met 0,0);
- Benaderd adres van een geldige GPS-locatie (PDOK Locatieserver; GPS-positie
  wordt aan PDOK verzonden bij het tonen van de geselecteerde tracker);
- Batterijspanning (ongekalibreerd); GEEN verzonnen batterijpercentage.

## EERST: geheimen veiligstellen

1. Bewaar bestaande lokale keys.h en .auth-config.json buiten de checkout.
2. De oudere openbare Git-geschiedenis bevatte TTN AppKey en TOTP-/sessiegeheimen.
   De branch verwijdert getrackte geheimen maar Git-geschiedenis blijft publiek.
   **Roteer TTN AppKey** in de TTN-console, update daarna je lokale keys.h.
3. Het dashboard-authenticatiebestand .auth-config.json is uit Git verwijderd
   en via .gitignore uitgesloten. **Verwijder/roteer de oude lokaal**; de server
   maakt bij eerste start een nieuwe secret. Je moet Google/Microsoft
   Authenticator dan opnieuw koppelen.
4. De eerste Authenticator-koppel-QR is alleen beschikbaar via localhost
   zolang de app nog niet gekoppeld is. Later kan een anonieme bezoeker
   geen gekoppelde TOTP-secret via de QR-knop opvragen. De login heeft
   limieten op foute codes. Node bindt standaard aan 127.0.0.1; openbaar
   hosten vereist afzonderlijke HTTPS/reverse proxy, netwerk- en
   gebruikersbeveiliging.
5. Commit nooit keys.h, .auth-config.json, gps_tracking.db of JSON-snapshots.

## Code lokaal testen

Maak eerst back-ups van je Excelbestanden en lokale sleutels; ga daarna
vanuit de repositoryroot naar de nieuwe branch:

    git fetch origin
    git switch --track origin/fix/gps-motion-ttn-pipeline

Plaats vervolgens een nieuwe lokale keys.h in
Hardware/sketch_nov10a/RM_GPS_TTN/ op basis van keys.example.h.

**Arduino:** kies Heltec Wireless Tracker V1.1, EU868 en DevEUI CUSTOM.
Zorg voor beide antennes (GPS + LoRa 868 MHz). LIS2DW12 gebruikt
3V3/GND/SDA=GPIO4/SCL=GPIO5 (I2C 0x18 of 0x19). Upload RM_GPS_TTN.ino,
open Serial Monitor 115200 baud. Hou alleen 1 .ino in de sketchmap.

**Belangrijk:** USB_TESTMODUS=true detecteert beweging terwijl de Heltec
wakker is. Voor batterijzuinige bewegingdetectie is LIS2DW12 INT1 naar
een passende ESP32 wake-pin met apart energiebeheer nodig. Dit prototype
is niet gevalideerd voor maanden batterijduur.

**Windows PowerShell, Python installeren en migreren**:

    cd Hardware\data
    py -m pip install -r requirements.txt
    py -u .\ttn_naar_excel.py --migrate-excel --reset-demo

De eenmalige --reset-demo maakt eerst een backup van trackers.xlsx,
verwijdert fictieve regels en bewaart de projectlijst.
--migrate-excel importeert echte eerdere metingen uit
RM_GPS_database.xlsx; die bestaande werkmap wordt NIET vernietigd.

Eventueel oude afgekeurde berichten herstellen:

    py -u .\ttn_naar_excel.py --recover-rejected

**Python live ontvanger (terminal 1):**

    py -u .\ttn_naar_excel.py

API-key wordt veilig gevraagd of via TTN_API_KEY gelezen.
Bij beweging zonder GPS-fix komt een event in SQLite. Het laatste
geldige coördinaat blijft staan. Nieuwe GPS-fix na beweging veroorzaakt
een aanvul-uplink zodra LoRaWAN dat toelaat.
Een logregel "TTN VERZENDAANVRAAG" op de Heltec bewijst GEEN
daadwerkelijk ontvangen uplink; controleer TTN Live data.

**Node dashboard (terminal 2):**

    cd dashboard-demo
    npm.cmd ci
    npm.cmd start

Open http://localhost:8080 op dezelfde computer. Koppel de Authenticator
opnieuw na het vernieuwen van de eerder gelekte secret.
Stuur geen .auth-config.json, login-cookies of TTN-keys in chats.

De ingelogde endpoints zijn:
- GET /api/trackers : actuele trackers + projecten als JSON vanuit SQLite-snapshot;
- GET /api/live : Server-Sent Events bij nieuwe trackerdata.
Beide vereisen een geldige ingelogde sessie. De snapshot in /data
wordt niet als publiek statisch bestand aangeboden.

Excel wordt nog bijgewerkt en kan als rapport/export dienen. Wanneer Excel
geopend is, blijft de JSON-liveketen werken; de Excel-export wordt later
opnieuw geprobeerd.

## Gedrag en beperkingen

- Bewegingsmelding -> TTN zodra LoRaWAN het toestaat (OTAA, dutycycle en
  radiodekking beperken de werkelijke snelheid). Geen GPS-wachttijd.
- Stilstand -> elke 12 uur een gepland rapport, plus een initieel bericht na join.
- Na verplaatsing -> GPS-follow-up nadat beweging is geëindigd en een nieuwe
  geldige GPS-fix beschikbaar is, met minimaal 3 min tussen aanvragen.
- Een onderdak of metaalconstructie kan GNSS blokkeren. Beweging zonder GPS
  geeft wel nieuw contact, niet een actuele nieuwe positie.
- GPS-adressen via PDOK zijn BENADERINGEN, niet altijd een huisnummer;
  lat/lon en GPS-fix-tijd blijven de bron.
- Dit is een prototype op één computer, niet de bedrijfsarchitectuur voor
  3000–4000 trackers. Productie vraagt een capaciteitsberekening,
  beheerd LoRaWAN-netwerk, provisioning, batterij-/wakeontwerp,
  monitoring, retentie, backup, multi-user API en passende database.

## Automatische tests

    py -m unittest discover -s Hardware/tests -p "test_*.py" -v

GitHub Actions controleert de Python-pipeline en syntax van
dashboard-demo/server.js, app.js en live-data.js.
De firmware moet nog echt worden gecompileerd en getest op de Heltec.
PR #46 is daarom bewust een **draft**. Niet naar main mergen zonder
hardwaretest van bewegen -> TTN -> SQLite -> live marker.
