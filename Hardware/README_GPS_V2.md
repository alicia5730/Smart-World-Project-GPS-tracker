# RM-GPS v2 — firmware, TTN, SQLite en live dashboard

**Branch:** fix/gps-motion-ttn-pipeline | **Pull request:** #46 (draft)

De bestaande dashboardvormgeving blijft 100% behouden: er zijn geen wijzigingen
in styles.css en de HTML-structuur blijft hetzelfde. Functioneel zijn
server.js en app.js aangesloten op live-data.js.

## Hoe de gegevens stromen

Heltec Wireless Tracker V1.1 + DFRobot LIS2DW12 -> LoRaWAN EU868/OTAA ->
The Things Stack (TTN) -> Python MQTT-ontvanger ->
**één SQLite-database Hardware/data/gps_tracking.db** (TTN events plus
projecten, materialen en gebruikers) -> live JSON-snapshot ->
ingelogde Node.js API (combineert die snapshot met de geregistreerde
metadata uit DEZELFDE database) -> SSE -> bestaand dashboard.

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


**Demo-trackerregels mogen niet in de live-API terechtkomen.** TTN-DevEUI's
uit echte events en door medewerkers bewust geregistreerde materialen zijn
zichtbaar. Import van oude voorbeeld-Excelbestanden kan alsnog voorbeeld-
registraties creëren; importeer uitsluitend gecontroleerde RM-gegevens.
Een tracker zonder eerste GPS-fix staat in de tabel, nog niet op de kaart.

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

## BELANGRIJK: oude dashboard-database veilig migreren VOOR git pull

In een recente merge uit main stonden onbedoeld twee SQLite-bestanden naast
elkaar: dashboard-demo/data/rm-trackers.db (projecten/gebruikers) en
Hardware/data/gps_tracking.db (TTN-historie). De **enige operationele database
is nu Hardware/data/gps_tracking.db**. De bestanden rm-trackers.db,
rm-trackers.db-wal en rm-trackers.db-shm zijn uit Git-tracking verwijderd.
Dit verwijdert GEEN Git-geschiedenis, maar Git kan die oude bestanden bij
updaten van je lokale checkout wel verwijderen. **Maak eerst een back-up!**

Windows PowerShell, vanaf de repository-root, voordat je de branch bijwerkt:

    # 1. Stop Python TTN-ontvanger, Node en SQLite-viewers met Ctrl+C.
    $backup = Join-Path $env:USERPROFILE "Desktop\RM-GPS-backup-$(Get-Date -Format yyyyMMdd-HHmmss)"
    New-Item -ItemType Directory -Force $backup | Out-Null
    New-Item -ItemType Directory -Force (Join-Path $backup "legacy-dashboard") | Out-Null
    New-Item -ItemType Directory -Force (Join-Path $backup "ttn") | Out-Null
    Copy-Item "dashboard-demo\data\rm-trackers.db*" (Join-Path $backup "legacy-dashboard") -ErrorAction SilentlyContinue
    Copy-Item "Hardware\data\gps_tracking.db*" (Join-Path $backup "ttn") -ErrorAction SilentlyContinue
    Copy-Item "dashboard-demo\.auth-config.json" $backup -ErrorAction SilentlyContinue
    Write-Host "Back-up staat in $backup"

Sla voor het migreren ook je lokale keys.h veilig op. Kopieer **.db én
de -wal/-shm-bestanden samen**, alleen als de programma's gestopt zijn.
Controleer of de bestanden werkelijk in de back-upmap staan.

Daarna pas de huidige branch ophalen:

    git fetch origin
    git switch fix/gps-motion-ttn-pipeline
    git pull --ff-only origin fix/gps-motion-ttn-pipeline

Als Git klaagt over gewijzigde rm-trackers.db-wal/-shm in je werkboom,
controleer de back-up en sluit alle processen. Verwijder niet zomaar je
gps_tracking.db en voer geen git clean -fdx uit. GitHub Desktop kan
de gewijzigde *oude* databasebestanden na de back-up ongedaan maken
voordat de checkout wordt bijgewerkt.

Migreer daarna één keer bestaande admin-gebruikers, projecten en materiaalregistraties:

    node .\dashboard-demo\migrate-legacy-db.js "$backup\legacy-dashboard\rm-trackers.db"

Dit script heeft de bron alleen-lezen open, voegt ontbrekende administratie
toe en laat bestaande TTN-events ongemoeid. Er worden géén onbetrouwbare
demo-GPS-meetgeschiedenissen overgenomen. Controleer het migratieverslag:
rijen die al bestaan worden overgeslagen. Is de oude admin-DB leeg, dan
hoef je deze migratie niet uit te voeren.

**Let op:** na de opschoning is de oude rm-trackers.db geen actieve database
meer. Start Python en het dashboard pas nadat je deze stappen hebt afgerond.

## Lokaal een adminaccount toevoegen

Het Node-dashboard gebruikt de gedeelde SQLite-database. Maak nieuwe
adminaccounts op de beheercomputer zonder TOTP-geheimen in Git op te nemen:

    cd dashboard-demo
    node .\add-admin.js 0612345678 "Voorbeeld Medewerker"

De opdracht voegt de gebruiker toe als `admin`; een bestaande gebruiker
wordt bijgewerkt zonder de bestaande Authenticator-secret te resetten.
Herhalen maakt geen dubbel account. Start daarna het dashboard met
`npm.cmd start` en log in via `http://localhost:8080`. Bij het eerste
inloggen van een nieuwe gebruiker verschijnt de QR-code voor Google/
Microsoft Authenticator. De eerste koppeling is uitsluitend lokaal
beschikbaar. De gebruiker moet toegang hebben tot de computer en de
juiste database, anders wordt niemand geregistreerd.

## Heltec automatisch herkennen en registreren

- Flash de nieuwe RM_GPS_TTN.ino. Die antwoordt via USB-Serial op
  RM_IDENTIFY met RM_HELTEC_READY fw=v2 (nooit OTAA-geheimen).
  De herkenning blijft werken bij ongeldige OTAA-keys of DevEUI AUTO:
  TTN blijft in dat geval geblokkeerd en de Serial Monitor meldt de fout.
  Een herkenningsantwoord is dus geen bewijs van een werkende TTN-join.
- Open het dashboard via http://localhost:8080 in Chrome/Edge.
- Sluit Arduino Serial Monitor af (de USB COM-poort mag niet in gebruik zijn).
- Log in, klik **Materiaal/tracker toevoegen** en **USB-Heltec zoeken**.
  De eerste keer vraagt de browser expliciet toestemming om de COM-poort
  te gebruiken. Later kan een eerder toegestane Heltec automatisch worden
  herkend wanneer deze aangesloten wordt. Een willekeurige USB/COM-poort
  wordt nooit zomaar als Heltec aangemerkt.
- De medewerker **voert zelf de DevEUI in** (16 hexadecimale tekens),
  kiest het materiaaltype en het project, en slaat op.
- Bij **Bekijk ontvangen DevEUI's** verschijnen via TTN gevonden
  apparaten die nog niet aan een materiaal gekoppeld zijn. Zo kun je
  registreren zonder USB.
- Een USB-detectie registreert de Heltec niet automatisch in TTN:
  de OTAA-keys moeten nog steeds overeenkomen met de actieve The Things
  Stack-omgeving. Bij een overstap van Sandbox naar Cloud blijft het
  project-/materiaalbeheer provider-onafhankelijk.
- De website heeft Web Serial nodig (Chrome/Edge, HTTPS of localhost).
  Zonder toestemming kan een browser geen willekeurige USB-apparaten
  automatisch uitlezen; handmatig DevEUI invoeren werkt altijd.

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
    node --version      # minimaal Node.js 22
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

## Per-tracker schermbediening zonder extra health-laag

De oorspronkelijke monitoring blijft behouden. In **materiaal-details** kun je
**Scherm 30 sec aan** / **Scherm uit** aanvragen. Werkt lokaal én in Cloudflare,
mits je de nieuwe `RM_GPS_TTN_Display.ino` op de Heltec hebt geflasht en
een TTN-device-ID uit een eerdere uplink bekend is.

* Cloudflare: stel `TTN_DOWNLINK_API_KEY` in als Worker secret
  (zie `cloudflare/README.md`).
* Lokaal Node: stel op de server `TTN_APPLICATION_ID` en
  `TTN_DOWNLINK_API_KEY` in als omgevingsvariabelen vóór `node server.js`;
  `TTN_API_BASE` is optioneel (EU1 standaard).
* De key hoort alleen op de server, nooit in dashboard-JS of Git.
* TTN **Class A** ontvangt de 2-byte opdracht pas na een volgende uplink,
  dus niet direct en zonder bevestiging van de fysieke schermstand.
* FPort 3 voor display; bestaande motion/GPS/batterij-uplink FPort 2 blijft 18 bytes.
  Het TFT-scherm wordt alleen op verzoek getekend, met alle vier bestaande pagina's.

De lokale centrale database is **`Hardware/data/gps_tracking.db`** (niet
`dashboard-demo/data/rm-trackers.db`). Bewaar backups, inclusief eventuele
`-wal`/`-shm`-bestanden, terwijl de server en Python-ontvanger gestopt zijn.
Gebruikers en DevEUI's worden niet automatisch uit een oude database overgezet.
De lokale admin maak of herstel je via het reeds bestaande
`node add-admin.js <eigen-nummer> "Naam"` (na backup en op je eigen computer).
Opstarten maakt geen hardcoded admin meer aan. Cloudflare gebruikt aparte D1
gebruikers en heeft zijn eigen admin-/activatieprocedure.

## Gedrag en beperkingen

- Bewegingsmelding -> TTN zodra LoRaWAN het toestaat (OTAA, dutycycle en
  radiodekking beperken de werkelijke snelheid). Geen GPS-wachttijd.
- Stilstand -> elke 12 uur een gepland rapport, plus een initieel bericht na join.
- Na verplaatsing -> GPS-follow-up nadat beweging is geëindigd en een nieuwe
  geldige GPS-fix beschikbaar is, met minimaal 3 min tussen aanvragen.
  Het aanvullende locatiebericht gebruikt voorlopig reden 1 (periodiek),
  beweging=false; reden 2 blijft uitsluitend voor een nieuw bewegingsalarm.
  De huidige 18-byte payload heeft nog geen aparte follow-up-redencode.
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

GitHub Actions controleert de Python-pipeline, de gedeelde SQLite-
integratie met Node 22 en syntax van de webserver, het dashboard,
de USB-discovery en de migratiecode.
De firmware moet nog echt worden gecompileerd en getest op de Heltec.
PR #46 is daarom bewust een **draft**. Niet naar main mergen zonder
hardwaretest van bewegen -> TTN -> SQLite -> live marker.
