# Smart World GPS Tracker

**GPS- en materiaaltrackingsysteem voor RM Verkeerstechniek**

[![GPS pipeline tests](https://github.com/alicia5730/Smart-World-Project-GPS-tracker/actions/workflows/test-gps-pipeline.yml/badge.svg?branch=fix%2Fgps-motion-ttn-pipeline)](https://github.com/alicia5730/Smart-World-Project-GPS-tracker/actions/workflows/test-gps-pipeline.yml)
[![Cloudflare dashboard tests](https://github.com/alicia5730/Smart-World-Project-GPS-tracker/actions/workflows/cloudflare-gps-check.yml/badge.svg?branch=fix%2Fgps-motion-ttn-pipeline)](https://github.com/alicia5730/Smart-World-Project-GPS-tracker/actions/workflows/cloudflare-gps-check.yml)

> **Status: werkend prototype / pilot, niet productiegevalideerd.** Echte Heltec-uplinks met GPS en beweging zijn op 15 december 2026 via The Things Network ontvangen en in Cloudflare D1 teruggevonden. De **Cloudflare-tests slagen**; de CI voor de GPS-pipeline is na het verwijderen van oude firmware- en helperbestanden nog **niet groen** (de contracttests verwijzen naar die verwijderde bestanden). Dit is geen garantie voor batterijduur, radiodekking, schermdownlinks of gebruik met duizenden trackers.

Smart World GPS Tracker koppelt fysieke verkeersmaterialen (zoals borden, bakens en hekken) aan GPS-trackers. De trackers registreren hun locatie, detecteren beweging en verzenden compacte LoRaWAN-berichten. Een beveiligd dashboard toont materialen, projecten, kaartlocaties, laatste TTN-contacten, bewegingsmeldingen en indicatieve accuspanning.

**Online pilot:** [RM GPS-dashboard](https://rm-gps-tracker.rm-tracking.workers.dev/) (inloggen vereist)  
**Actieve ontwikkelbranch:** [`fix/gps-motion-ttn-pipeline`](https://github.com/alicia5730/Smart-World-Project-GPS-tracker/tree/fix/gps-motion-ttn-pipeline) · [Pull request #46](https://github.com/alicia5730/Smart-World-Project-GPS-tracker/pull/46) (**draft**, niet gemerged naar `main`).

## Inhoud

1. [Doel en reikwijdte](#doel-en-reikwijdte)
2. [Functionaliteiten](#functionaliteiten)
3. [Systeemarchitectuur](#systeemarchitectuur)
4. [Technologie en verbindingen](#technologie-en-verbindingen)
5. [Hardware en bekabeling](#hardware-en-bekabeling)
6. [Firmware en verzendlogica](#firmware-en-verzendlogica)
7. [TTN-protocol en payload](#ttn-protocol-en-payload)
8. [Cloudflare en database](#cloudflare-en-database)
9. [Installatie: online Cloudflare-omgeving](#installatie-online-cloudflare-omgeving)
10. [Installatie: lokale ontwikkelomgeving](#installatie-lokale-ontwikkelomgeving)
11. [Beveiliging en gebruikersrechten](#beveiliging-en-gebruikersrechten)
12. [Testen en verificatie](#testen-en-verificatie)
13. [Problemen oplossen](#problemen-oplossen)
14. [Projectstructuur](#projectstructuur)
15. [Beperkingen en vervolgstappen](#beperkingen-en-vervolgstappen)
16. [Aanvullende documentatie](#aanvullende-documentatie)

## Doel en reikwijdte

Het project onderzoekt hoe RM Verkeerstechniek materialen zelfstandig kan volgen, zonder dat een medewerker telkens een QR-code hoeft te scannen. De beoogde werkwijze is: registreer een fysieke tracker op basis van zijn unieke **DevEUI**, koppel deze aan een materiaal en een project en bekijk de **laatst ontvangen geldige locatie** in het dashboard.

Het systeem heeft twee verschillende uitvoeringsomgevingen:

| Omgeving | Status | Dataopslag | Inkomende berichten | Bediening |
| --- | --- | --- | --- | --- |
| **Cloudflare (leidend voor de online pilot)** | Actieve implementatie | Cloudflare **D1 / SQLite** `rm-gps-cloud` | TTN **HTTPS-webhook** naar Worker | Beveiligd online dashboard |
| **Lokale ontwikkel-/compatibiliteitsomgeving** | Apart te starten | `Hardware/data/gps_tracking.db` | TTN **MQTT over TLS** via Python | Node.js-dashboard op localhost; Excel/JSON-export |

**Let op:** de lokale SQLite-database en Cloudflare D1 zijn **twee afzonderlijke databases**. Ze synchroniseren niet automatisch. Verwar een lokaal opgeslagen bericht niet met een bericht dat in de online database is afgeleverd. Excel is **niet** de primaire gegevensbron.

## Functionaliteiten

| Onderdeel | Wat het doet | Kanttekening |
| --- | --- | --- |
| **GPS-locatie** | Ontvangt coördinaten, satellieten en GPS-tijd; toont de laatste geldige positie | Geen continue live-GPS-stream; afhankelijk van uplinks en dekking |
| **Bewegingsdetectie** | LIS2DW12 registreert beweging en vraagt een extra uplink aan | Alarm kan wachten op OTAA-join en radioregels |
| **Periodieke rapportage** | Ongeveer iedere 12 uur een gepland rapport, onafhankelijk van beweging | Niet gegarandeerd exact om 08.00 en 20.00 uur; bij een herstart begint de 12-uursplanning opnieuw |
| **GPS-follow-up** | Nieuwe locatiemelding na beweging/stilstand zodra een verse fix beschikbaar is | Onderworpen aan minimuminterval en radiobeschikbaarheid |
| **Batterij-indicatie** | Ruwe batterijspanning in millivolt/volt bij v2-uplinks | ADC niet gekalibreerd; geen betrouwbaar percentage of levensduur |
| **Trackerregistratie** | Koppeling tussen materiaal-ID, DevEUI, materiaalsoort, bordcode en project | DevEUI moet overeenkomen met het echte TTN-device |
| **Projecten en geofences** | Projectlocaties, cirkelvormige zones en afwijkingsmeldingen | Laatst bekende GPS-positie; GPS-ruis mogelijk |
| **Positieveranderingsmeldingen** | Alarm bij bevestigde wijziging van minimaal 10 meter | Twee consistente fixes vereist, bij v2 minimaal 5 satellieten |
| **Verbindingsstatus** | Actief, inactief of onbekend op basis van echte TTN-ontvangsten | Inactief na meer dan 30 uur zonder TTN-contact |
| **Kaart en historie** | Interactieve kaart, materiaalfilters, laatste locatie en GPS-historie | Online dashboard ververst ongeveer iedere 20 seconden |
| **Import en export** | Projecten/materialen importeren en Excel-compatibele CSV-export | Handmatige import vervangt geen echte TTN-telemetrie |
| **Authenticatie** | Telefoonnummer, activatieprocedure en 6-cijferige Authenticator-code | Lokale TOTP-authenticatie; geen externe federatieve SSO-koppeling |
| **Gebruikersbeheer** | Beheerders-, medewerkers- en kijkrechten; auditlog | Alleen admins beheren gebruikers |
| **USB-herkenning** | Web Serial controleert via `RM_IDENTIFY` of een aangesloten USB-apparaat RM-firmware draait | Chrome/Edge, lokaal aangesloten apparaat en expliciete toestemming nodig |
| **Heltec-TFT** | Vier schermpagina's, standaard donker, BOOT/PRG en optionele dashboardknoppen | LoRaWAN Class A-downlinks komen pas na een volgende uplink binnen |

## Systeemarchitectuur

### Online datastroom — primaire pilot

~~~mermaid
flowchart TD
    H["Heltec Wireless Tracker V1.1<br/>GPS + LIS2DW12 + batterij-ADC"]
    G["LoRaWAN-gateway<br/>EU868"]
    T["The Things Stack / TTN<br/>Applicatie: rm-gps"]
    W["Cloudflare Worker<br/>rm-gps-tracker"]
    DB[("Cloudflare D1<br/>rm-gps-cloud")]
    UI["Beveiligd RM-dashboard<br/>kaart / projecten / gebruikers"]

    H -->|"OTAA + uplink FPort 2"| G
    G -->|"LoRaWAN-netwerk"| T
    T -->|"HTTPS JSON-webhook<br/>Basic Authentication"| W
    W <-->|"SQL via DB-binding"| DB
    UI <-->|"HTTPS API, sessiecookie"| W
    W -->|"TTN REST API<br/>downlink in wachtrij, FPort 3"| T
    T -.->|"Class A RX1/RX2<br/>na volgende uplink"| H
~~~

De Worker verwerkt `frm_payload` zelf, controleert de TTN-applicatie en authenticatie en schrijft events in D1. De database werkt de actuele trackerstatus bij; bestaande locatiegegevens blijven behouden wanneer een nieuw bericht **geen geldige GPS-fix** bevat. Duplicaten worden aan de hand van een unieke event-sleutel genegeerd.

De website gebruikt **HTTPS** om beschermde API-gegevens op te halen. Een ingelogde browser is **niet nodig** om de TTN-webhook te laten werken; de Worker draait onafhankelijk van je laptop.

### Lokale alternatieve datastroom

~~~text
Heltec → LoRaWAN-gateway → TTN MQTT (TLS, poort 8883)
                                   ↓
                     Hardware/data/ttn_naar_excel.py
                                   ↓
                  Hardware/data/gps_tracking.db (SQLite)
                                   ↓
                  live-trackers.json + Excel-compatibiliteit
                                   ↓
                      dashboard-demo/server.js
                                   ↓
                   browser op http://127.0.0.1:8080
~~~

De lokale ontvanger draait als **afzonderlijk Python-proces**. Als de computer/Python-ontvanger uitstaat, komen er in die lokale database geen nieuwe berichten binnen. De Cloudflare-webhook blijft daar onafhankelijk van.

## Technologie en verbindingen

| Laag | Technologie / protocol | Toepassing |
| --- | --- | --- |
| Microcontroller | **Heltec Wireless Tracker V1.1**, ESP32-S3 | Firmware, GPS, sensor en beeldscherm |
| GPS/GNSS | Seriële NMEA via UART, TinyGPS++ | Latitude, longitude, UTC-tijd, fix en satellieten |
| Bewegingssensor | **LIS2DW12**, I²C | Detectie van trillingen/verplaatsingsactiviteit |
| Radio | **LoRaWAN EU868**, OTAA, Class A, SX1262 | Uplinks en downlinks via gateways |
| Netwerkserver | **The Things Stack / The Things Network** | Join, LoRaWAN-transport en applicatie-uplinks |
| Cloud-integratie | HTTPS-webhook met HTTP Basic Authentication | TTN → Cloudflare Worker |
| Downlink | The Things Stack **REST API** met server-side Bearer-token | Per-tracker schermcommando's in wachtrij |
| Cloudbackend | **Cloudflare Workers** (JavaScript) | Validatie, authenticatie, API en verwerking |
| Cloudopslag | **Cloudflare D1** (SQL/SQLite) | Events, trackerstatus, projecten, gebruikers en historie |
| Cloudfrontend | HTML, CSS, JavaScript, Leaflet | Kaart, filters, acties en overzicht |
| Lokale ontvanger | Python 3, `paho-mqtt`, `openpyxl` | TTN MQTT, lokale SQLite, Excel/JSON |
| Lokale server | Node.js, `node:sqlite` | Beveiligde lokale dashboard-API en SSE |
| Authenticatie | TOTP (RFC 6238, 6 cijfers) + ondertekende cookies | Inloggen en rollen |
| Automatische tests | Python `unittest`, Node.js test runner, GitHub Actions | Unit-, integratie-, schema- en lokale Worker-tests |

## Hardware en bekabeling

**Primaire testopstelling:** Heltec Wireless Tracker V1.1 met ingebouwde GNSS, SX1262-LoRa-radio en 160 × 80 TFT; externe LIS2DW12-module op de I²C-bus.

| Signaal | ESP32-S3 / Heltec-pin | Opmerking |
| --- | --- | --- |
| LIS2DW12 SDA | GPIO **4** | I²C-data, 3,3 V-logica |
| LIS2DW12 SCL | GPIO **5** | I²C-klok |
| LIS2DW12 VCC / GND | **3V3 / GND** | Geen 5 V op de sensor zetten |
| LIS2DW12 SA0 | Hoog = **0x19**; laag = **0x18** | Firmware detecteert beide adressen |
| GPS RX / TX (firmware-UART) | GPIO **33 / 34** | NMEA via `Serial1` op 115200 baud |
| GNSS/TFT-voeding | GPIO **3** | Voedt beide; moet **HIGH blijven**, ook bij donker scherm |
| TFT-achtergrondlicht | GPIO **21** | Aan/uit zonder GPS uit te schakelen |
| BOOT/PRG | GPIO **0** | Lokaal scherm tonen / volgende pagina |
| Batterij-ADC | GPIO **1** | Ruwe spanningsmeting |
| Batterij-spanningsdeler | GPIO **2** | Meten inschakelen |
| LoRa | SX1262 + geschikte EU868-antenne | Antenne correct aansluiten vóór radiotests |

**Veiligheid:** controleer batterijpolariteit, beveiligingscircuit, spanning en voeding met een multimeter. Sluit geen beschadigde of gezwollen cel aan. Opstarten op uitsluitend accuvoeding, stroomverbruik en een beschermende behuizing zijn nog geen bewezen productiefuncties.

Meer details: [firmwarehandleiding](Hardware/sketch_nov10a/RM_GPS_TTN_Display/README.md) en [hardwareonderzoek](Hardware/README_GPS_V2.md).

## Firmware en verzendlogica

De displayfirmware staat in [`Hardware/sketch_nov10a/RM_GPS_TTN_Display/RM_GPS_TTN_Display.ino`](Hardware/sketch_nov10a/RM_GPS_TTN_Display/RM_GPS_TTN_Display.ino).

**Werking:**

1. Initialiseert ESP32-S3, GPS, LIS2DW12, ruwe batterijmeting en LoRaWAN.
2. Voert een **OTAA-join** uit met lokale DevEUI, JoinEUI en AppKey.
3. Maakt na een succesvolle join een eerste rapport; zonder join worden geen uplinks verstuurd.
4. Houdt beweging bij: voldoende sensorverandering activeert een wachtende bewegingsmelding.
5. Probeert de melding te verzenden zodra LoRaMAC beschikbaar is. Een geaccepteerde verzendaanvraag is **geen** TTN-ontvangstbevestiging.
6. Vraagt zo nodig een nieuwe GPS-locatie na beweging/stilstand aan.
7. Plant circa iedere **12 uur** een onafhankelijk periodiek rapport.
8. Luistert als **Class A** na uplinks voor optionele downlinks naar het TFT-scherm.

De huidige firmware gebruikt `USB_TESTMODUS=true`. De bewegingssensor wordt iedere **250 ms** bemonsterd; na **30 seconden** stilstand kan een volgende bewegingsperiode opnieuw een alarm opleveren. De firmware is hiermee geschikt voor USB-proeven, **niet** bewezen voor langdurige werking op een accu.

### TFT-bediening

Het scherm heeft **vier pagina's**: (1) tracker/GPS/TTN-overzicht, (2) coördinaten, (3) netwerk en verzendaanvragen, (4) batterij/sensor. Het scherm is standaard donker. Met **BOOT/PRG** toon je het scherm ongeveer **30 seconden**; nogmaals drukken wisselt naar de volgende pagina. De pagina's wisselen ook automatisch.

Via het dashboard kan een medewerker een TTN-downlink plannen:

| Actie | FPort | Hex-payload | Base64 voor TTN REST |
| --- | --- | --- | --- |
| Scherm 30 seconden aan | **3** | `D1 01` | `0QE=` |
| Scherm uit | **3** | `D1 00` | `0QA=` |

Een succesvolle API-respons bevestigt alleen dat het commando **in de TTN-wachtrij staat**, niet dat de tracker het al heeft uitgevoerd. Class A ontvangt het verzoek pas tijdens de ontvangstvensters na een **volgende uplink**. Zonder beweging kan dat, bij de geplande 12-uursrapportage, lang duren.

### TTN-sleutels voor firmware

De firmware verwacht **lokaal** het bestand `keys.h` **naast de geopende `RM_GPS_TTN_Display.ino`**. Dit geheimenbestand staat **niet** op GitHub. Maak het op je eigen computer met deze structuur; neem de echte waarden over uit de TTN-console (zonder ze te delen):

~~~cpp
#pragma once
const char *TTN_DEV_EUI  = "16_HEX_TEKENS_UIT_TTN";
const char *TTN_JOIN_EUI = "16_HEX_TEKENS_UIT_TTN";
const char *TTN_APP_KEY  = "32_HEX_TEKENS_UIT_TTN";
~~~

De drie waarden zijn:

- `TTN_DEV_EUI` — 16 hextekens.
- `TTN_JOIN_EUI` — 16 hextekens.
- `TTN_APP_KEY` — 32 hextekens.

Dit zijn **OTAA-apparaatgegevens**, **niet** de API-key voor Cloudflare-downlinks. `keys.h` blijft uitgesloten van Git. De **oude** firmwaremappen en de eerdere sleutelsjabloon/herstelhelper zijn tijdens een repo-opruiming verwijderd; die staan dus niet meer in deze branch. Een eventuele oude `RM_GPS_TTN/keys.h` op je **eigen computer** wordt niet automatisch ingeladen.

Als je bestaande, geldige oude `keys.h` lokaal nog hebt, kun je deze veilig alleen naar de huidige sketchmap kopiëren als het doelbestand ontbreekt:

~~~powershell
cd Hardware\sketch_nov10a\RM_GPS_TTN_Display
if (!(Test-Path .\keys.h) -and (Test-Path ..\RM_GPS_TTN\keys.h)) {
  Copy-Item ..\RM_GPS_TTN\keys.h .\keys.h
}
~~~

Controleer het formaat zonder sleutels te tonen en **flash de huidige display-sketch opnieuw**. Alleen een bestand kopiëren verandert de reeds geüploade firmware niet.

**Hashen vervangt de OTAA AppKey niet.** Het apparaat heeft de oorspronkelijke sleutel nodig voor de join; een bestands-SHA-256 kan uitsluitend integriteit controleren. Als sleutels ooit in de Git-geschiedenis stonden, moet de AppKey in TTN worden **geroteerd**.

## TTN-protocol en payload

**Uplink:** EU868, **LoRaWAN OTAA**, **Class A**, **FPort 2**, **RM-GPS-v2 (18 bytes)**.

| Byte(s) | Type | Betekenis |
| --- | --- | --- |
| 0 | uint8 | Payloadversie: `2` |
| 1 | bitflags | Bit 0 GPS geldig, bit 1 beweging, bit 2 batterijmeting aanwezig |
| 2–5 | int32, big-endian | Latitude × 1.000.000 |
| 6–9 | int32, big-endian | Longitude × 1.000.000 |
| 10–13 | uint32, big-endian | GPS-Unix-tijd in **UTC**, `0` = onbekend |
| 14–15 | uint16, big-endian | Ruwe batterijspanning in **mV**, `0` = onbekend |
| 16 | uint8 | Aantal satellieten |
| 17 | uint8 | Reden: `1` periodiek/GPS-follow-up, `2` beweging, `3` opstart |

**Geen GPS-fix:** bijbehorende locatie wordt in de database als onbekend behandeld; het dashboard behoudt de vorige geldige GPS-positie in plaats van `(0,0)` te tonen.

De TTN-console kan optioneel het bestand [`Hardware/data/TTN_decoder_v2.js`](Hardware/data/TTN_decoder_v2.js) gebruiken als **Uplink Payload Formatter**. De Cloudflare Worker verwerkt echter direct de binaire `frm_payload` en heeft die formatter niet nodig. De decoder ondersteunt ook het oudere **v1-formaat (14 bytes)**.

**Tijdzones:** TTN en D1 bewaren ISO-8601-tijdstippen in **UTC**. De dashboards gebruiken `Europe/Amsterdam` voor de Nederlandse presentatie, inclusief zomer-/wintertijd. `2026-12-15T22:53:26Z` is dus **15 december 2026 om 23:53:26 in Nederland**, niet een uur verzendvertraging. Wijzig de opgeslagen UTC-tijden niet.

## Cloudflare en database

De online implementatie gebruikt:

- **Worker:** `rm-gps-tracker` in [`cloudflare/src/index.js`](cloudflare/src/index.js).
- **D1-binding:** `DB`, verbonden met de **bestaande** database `rm-gps-cloud`.
- **Statische assets:** `cloudflare/public/` via de `ASSETS`-binding.
- **Configuratie:** [`cloudflare/wrangler.toml`](cloudflare/wrangler.toml).
- **Datalaag:** [`cloudflare/src/cloud-db.js`](cloudflare/src/cloud-db.js).

### Datamodel

| Tabel | Functie |
| --- | --- |
| `events` | Ontvangen TTN-uplinks, GPS, batterij, type, frameteller en deduplicatie |
| `tracker_state` | Laatste contact, laatste geldige GPS-positie en actuele telemetrie |
| `projects` | Projecten, locatie, straal en status |
| `trackers` | Geregistreerde materialen en unieke DevEUI-koppeling |
| `project_assignments` | Historie van projecttoewijzingen |
| `tracker_history` | Geïmporteerde/aanvullende locatiehistorie |
| `tracker_movement_state` | Referentielocatie en mogelijke verplaatsing |
| `tracker_movement_alerts` | Bevestigde GPS-verplaatsingen |
| `users` | Medewerkers, rollen, Authenticator-koppelstatus |
| `auth_enrollments` | Eenmalige, gehashte activatiecodes |
| `otp_login_attempts` / `login_attempts` | Pogingen en blokkering |
| `audit_logs` | Administratieve acties |

**Migraties:** `cloudflare/migrations/0001_init.sql`, `0002_dashboard_full.sql` en `0003_tracker_alerts.sql`. Ze voegen tabellen/indexen toe zonder bestaande project- of trackerrecords te verwijderen. De bijgewerkte dashboardcode verwacht ook de bewegingstabellen uit **0003**.

De Worker bewaart per uplink een gededupliceerd event. Een SQL-trigger werkt `tracker_state` bij. Vertraagde/oude uplinks mogen de nieuwste trackerstatus niet overschrijven. De browser leest een samenvatting (geen volledige meerjarige historie); historie wordt per geselecteerde tracker opgevraagd.

### Relevante API-routes

| Methode | Route | Functie |
| --- | --- | --- |
| GET | `/api/health` | Workerconfiguratie/gezondheid (geen volledige database- of radiotest) |
| POST | `/api/ttn/uplink` | Beschermde TTN-webhook voor uplinks |
| POST | `/api/auth/start`, `/api/auth/verify` | Authenticator-login |
| POST | `/api/auth/logout` | Sessie beëindigen |
| GET | `/api/me` | Huidige ingelogde gebruiker |
| GET | `/api/trackers` | Actuele tracker- en projectsnapshot |
| GET | `/api/trackers/{DevEUI}/events` | Historie van één tracker |
| POST | `/api/trackers/{DevEUI}/screen` | TTN-schermcommando in wachtrij |
| POST | `/api/trackers`, `/api/projects` | Registratie/beheer (rolgebonden) |
| POST | `/api/trackers/{id}/assign` | Projecttoewijzing |
| GET/POST/PUT/DELETE | `/api/admin/users...` | Gebruikersbeheer (admin) |
| GET | `/api/admin/audit-logs` | Auditlog (admin) |
| GET | `/api/bootstrap/status` | Eenmalige initiële setup controleren |

De overige imports, updates en beheeracties staan in [de Worker-broncode](cloudflare/src/index.js). Behalve de expliciet openbare setup-/health-/auth-routes vereist de dashboard-API een geldige sessie en de passende rol.

## Installatie: online Cloudflare-omgeving

### Vereisten

- Git, **Node.js 22** en npm; voor schema-/Python-tests **Python 3.11**.
- Cloudflare-account met toegang tot de bestaande Worker en **D1-database**.
- TTN-applicatie, geregistreerde OTAA-Heltec en bereikbare LoRaWAN-gateway.
- Arduino IDE met Heltec-ESP32-boardondersteuning voor het flashen.
- Back-up van **alle bestaande D1-data**, lokale `*.db`-bestanden en lokale configuraties voordat je migreert of wisselt van branch.

**Bestaande omgeving:** maak **niet** opnieuw `rm-gps-cloud` aan, reset geen `users`-tabel en voer geen `DROP TABLE` uit. Gebruik de bestaande D1-binding/UUID in `wrangler.toml`. Sla bij al ingerichte omgevingen de eerste admin-setup over.

### 1. Project ophalen

~~~powershell
git clone https://github.com/alicia5730/Smart-World-Project-GPS-tracker.git
cd Smart-World-Project-GPS-tracker
git switch fix/gps-motion-ttn-pipeline
cd cloudflare
npm ci
~~~

Bij een bestaande checkout: bewaar lokale sleutels, databaseback-ups en niet-gecommitteerde configuratiebestanden voordat je `git pull --ff-only` uitvoert.

### 2. Bestaande Cloudflare-configuratie controleren

In [`cloudflare/wrangler.toml`](cloudflare/wrangler.toml) moeten de volgende waarden verwijzen naar **jouw bestaande omgeving**:

~~~toml
name = "rm-gps-tracker"

[vars]
TTN_APPLICATION_ID = "rm-gps"

[[d1_databases]]
binding = "DB"
database_name = "rm-gps-cloud"
database_id = "UUID_VAN_DE_BESTAANDE_DATABASE"
~~~

**Waarschuwing:** `TTN_APPLICATION_ID` is de **applicatienaam**, niet `rm-tracker-001` (device-ID). De werkelijke database-UUID staat al in de projectconfiguratie; vervang die niet met bovenstaande voorbeeldtekst.

### 3. Geheimen instellen

Via PowerShell vanuit de map `cloudflare/`; de CLI vraagt interactief om de waarde:

~~~powershell
npx.cmd wrangler secret put SESSION_SECRET --name rm-gps-tracker
npx.cmd wrangler secret put TTN_WEBHOOK_PASSWORD --name rm-gps-tracker
~~~

Gebruik twee verschillende, sterke, willekeurige geheimen. **Voer deze opdrachten alleen uit als de secrets nog niet correct aanwezig zijn**; anders kan een onbedoelde wijziging bestaande sessies of de webhook verbreken.

~~~powershell
npx.cmd wrangler secret list --name rm-gps-tracker
~~~

Optioneel voor schermcommando's (aparte **TTN-downlink-API-key**, met minimaal `Write downlink application traffic`):

~~~powershell
npx.cmd wrangler secret put TTN_DOWNLINK_API_KEY --name rm-gps-tracker
~~~

Eenmalige initiële setup op een **lege** gebruikersdatabase vereist daarnaast `BOOTSTRAP_TOKEN`. Verwijder deze secret na geslaagde initiële setup. **Niet opnieuw bootstrappen als gebruikers al bestaan.** Lees de procedure in [`cloudflare/README.md`](cloudflare/README.md), vooral voor het behouden van bestaande Authenticator-accounts.

### 4. Bestaande D1-migraties veilig toepassen

**Maak eerst een back-up en controleer de gekoppelde database.** Voer daarna uitsluitend nog openstaande officiële migraties uit:

~~~powershell
npx.cmd wrangler d1 migrations apply DB --remote
npx.cmd wrangler d1 execute DB --remote --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
~~~

De huidige schema's vereisen ook `tracker_movement_state` en `tracker_movement_alerts`. Migraties zijn **geen** vervanging voor back-ups. Bij een migratieconflict of niet-overeenkomend migratiejournaal: **stop en onderzoek**, niet resetten.

### 5. Worker publiceren en controleren

~~~powershell
npx.cmd wrangler deploy
~~~

Vervolgens:

~~~powershell
npx.cmd wrangler d1 execute DB --remote --command "SELECT received_at, device_id, event_type, gps_valid, latitude, longitude FROM events ORDER BY id DESC LIMIT 5"
~~~

Open de Worker-URL en log in. De oorspronkelijke gebruikers, projecten en trackers moeten behouden blijven.

### 6. TTN-webhook koppelen

In TTN: **Applications → rm-gps → Integrations → Webhooks → Add webhook → Custom webhook**.

| Veld | Waarde |
| --- | --- |
| Webhook-ID | `rm-gps-cloud` (voorbeeldnaam) |
| Formaat | **JSON** |
| Base URL | `https://rm-gps-tracker.rm-tracking.workers.dev` |
| Uplink message path | `/api/ttn/uplink` |
| Events | **Uplink message** |
| Request authentication | **Ingeschakeld** |
| Username | `ttn-ingest` |
| Password | Exact de bestaande `TTN_WEBHOOK_PASSWORD` |

Gebruik **HTTPS**. Deel de TTN-AppKey van het fysieke apparaat niet met de Worker. Controleer bij `Fail to send webhook` de HTTP-status en Worker-logs.

### 7. Schermtoggle testen

1. Maak een TTN **applicatie-API-key** met `Write downlink application traffic`.
2. Sla die op als Worker-secret `TTN_DOWNLINK_API_KEY`.
3. Open een geregistreerde tracker die minstens één TTN-uplink heeft verstuurd.
4. Klik op **Scherm 30 sec aan**; het dashboard moet melden dat TTN het verzoek in de wachtrij heeft geplaatst.
5. Controleer na de **volgende uplink** of de Heltec de downlink ontvangt. Test vervolgens **Scherm uit**.

**NB:** de firmware moet de actuele **display-sketch** draaien; een oudere firmwareversie herkent deze FPort-3-commando's mogelijk niet.

## Installatie: lokale ontwikkelomgeving

Deze route is **optioneel** en vervangt de Cloudflare-installatie niet.

### 1. Python TTN/MQTT-ontvanger

~~~powershell
cd Hardware\data
py -m pip install -r requirements.txt
py -u ttn_naar_excel.py
~~~

De ontvanger gebruikt `config.json` (onder meer `eu1.cloud.thethings.network:8883` en de TTN-applicatie), leest `TTN_API_KEY` uit de omgeving of vraagt de sleutel veilig interactief, ontvangt `v3/<app>@ttn/devices/+/up` en schrijft in `gps_tracking.db`. JSON-snapshots en Excelbestanden dienen als dashboard-/exportcompatibiliteit, niet als bron van waarheid.

### 2. Node.js-dashboard

Open **een tweede terminal** vanuit de repository-root:

~~~powershell
cd dashboard-demo
npm ci
npm start
~~~

Standaardadres: **http://127.0.0.1:8080**.

De Node-server leest standaard **`../Hardware/data/gps_tracking.db`**, net als de Python-ontvanger. Overschrijf `RM_GPS_DB_PATH` alleen als beide processen bewust naar **dezelfde** lokale database verwijzen. Voor het aanmaken van een nieuw lokaal beheerdersaccount: raadpleeg `dashboard-demo/add-admin.js`; maak niet zonder noodzaak extra adminaccounts in bestaande installaties.

De lokale API geeft een SSE-signaal bij nieuwe snapshots. Browser- en dashboardverwerking kunnen vertragen door het netwerk of een gestopte ontvanger, maar wijzigen geen TTN-uplinks op de cloudbackend.

## Beveiliging en gebruikersrechten

**Rollen in de online applicatie:**

| Rol | Mag |
| --- | --- |
| `admin` | Gebruikers beheren, auditlogs lezen, projecten/trackers beheren en schermcommando's plannen |
| `user` | Beheeracties voor projecten/trackers, projecttoewijzingen en schermcommando's |
| `viewer` | Beveiligde gegevens bekijken, geen wijzigende acties |

Inloggen verloopt via een Nederlands telefoonnummer en een eenmalig geactiveerde **Authenticator/TOTP**-koppeling. Sessies zijn ondertekend en worden via `HttpOnly`-cookies beheerd. Het aantal foutieve inlogpogingen wordt beperkt. De `BOOTSTRAP_TOKEN` is uitsluitend bestemd voor de **allereerste** installatie.

**Veiligheidsregels:**

- Commit **nooit** `keys.h`, TTN-AppKeys, MQTT/API-tokens, `.dev.vars`, sessiegeheimen, TOTP-sleutels, of databases met persoonsgegevens.
- `.gitignore` voorkomt nieuwe onbedoelde commits, maar **verwijdert geen oude geheimen uit de Git-geschiedenis**. Eerder gedeelde OTAA- en authenticatiegeheimen moeten worden geroteerd.
- De TTN-downlink-API-key hoort **alleen** in Worker-secrets; niet in browser-JavaScript.
- Gebruik voor D1-schemawijzigingen officiële migraties, back-ups en een afzonderlijke testomgeving. De GitHub-deployworkflow **past geen D1-migraties automatisch toe**.
- Verwerk locatiegegevens van personen/medewerkers alleen met passende AVG-grondslag, toegangsbeleid, bewaartermijn, informatieplicht en beveiliging.
- Voor productie zijn aanvullende maatregelen nodig rond rol-/klantscheiding, sleutelbeheer, D1-herstel, retentie, logging en incidentafhandeling.

## Testen en verificatie

### Geautomatiseerde tests

**Cloudflare (Node + SQLite-schema):**

~~~powershell
cd cloudflare
npm ci
npm test
python tests/test_schema.py
python tests/test_full_schema.py
~~~

**Hardware-/lokale pipeline (vanaf repository-root):**

~~~powershell
py -m pip install -r Hardware\data\requirements.txt
py -m unittest discover -s Hardware\tests -p "test_*.py" -v
node --test dashboard-demo/test-integration.js
~~~

GitHub Actions bevat:

- [GPS pipeline tests](.github/workflows/test-gps-pipeline.yml) — Python, Node.js, lokale API en USB-herkenning.
- [Cloudflare GPS Full Dashboard CI](.github/workflows/cloudflare-gps-check.yml) — payload, auth, schema en lokale Worker-E2E.
- [Deploy GPS dashboard to Cloudflare](.github/workflows/deploy-cloudflare.yml) — bestaande Worker/assets; vereist GitHub Actions-secrets `CLOUDFLARE_API_TOKEN` en `CLOUDFLARE_ACCOUNT_ID`. Zonder deze secrets **geen** automatische deployment; handmatig `wrangler deploy` blijft mogelijk.

**Huidige CI-status (december 2026):** de Cloudflare-pipeline is groen. De GPS-pipeline faalt op ontbrekende **oude** bestanden na de commits die `RM_GPS_TTN/`, `RM_Battery_Test/` en de keys-herstelhelper verwijderden; enkele statische contracttests verwachten die bestanden nog. Dit is een **test-/repositoryregressie**, niet op zichzelf bewijs dat de nieuwe Heltec-uplinks niet werken. Werk de tests afzonderlijk bij of herstel de bestanden bewust; draai de opschoning niet ongemerkt terug.

**Tests zijn geen vervanging voor radioproeven.** Een echte end-to-end-controle is:

1. Heltec Serial Monitor: `TTN JOIN GELUKT` / `joined`.
2. Een GPS- of bewegingsbericht wordt als FPort-2-uplink **door TTN ontvangen**.
3. Geen webhookfout; het event staat als nieuwe rij in D1 `events`.
4. Het dashboard toont de tracker, laatste TTN-contact en geldige GPS-locatie.
5. Voor schermbediening: TTN bevestigt wachtrij; de Heltec ontvangt de downlink bij een latere uplink.

Bewijs de lagen afzonderlijk: **MAC-aanvraag ≠ TTN-ontvangst ≠ succesvolle webhook ≠ zichtbare dashboardupdate**.

## Problemen oplossen

| Symptoom | Waarschijnlijke oorzaak / controle |
| --- | --- |
| `TTN UIT: lokale keys.h ontbreekt...` | Display-sketch zoekt `keys.h` in **eigen** map; controleer de lokale sleutels, flash de firmware opnieuw en kies `LoRaWAN DevEUI: CUSTOM` |
| `joining...` maar `TTN_JOIN=NEE` | Join-request en Join-accept in TTN bekijken; gateway-downlink, RX-vensters, EU868 en antenne controleren |
| `TTN_JOIN=JA`, maar geen nieuwe TTN-uplink | `TX_REQUESTS` is alleen MAC-acceptatie; kijk bij TTN Live Data naar werkelijk ontvangen FPort-2-berichten |
| `Fail to send webhook` | HTTP-status, exact pad `/api/ttn/uplink`, `ttn-ingest`, wachtwoord, app-ID en Worker-logs controleren |
| `/api/trackers` geeft HTTP 500 | Controleer Worker-logs en of migratie `0003_tracker_alerts.sql` op de **bestaande** D1 is toegepast |
| Nieuwe TTN-data maar niet in D1 | Controleer webhookaflevering en `events`; verander de fysieke OTAA-sleutels niet zomaar |
| Locatie een uur achter | UTC versus Nederlandse tijd: `Z` = UTC; UI gebruikt `Europe/Amsterdam` |
| Dashboard toont oude GPS-positie | Nieuwste uplink kan **geen GPS-fix** hebben; de vorige geldige locatie wordt bewust bewaard |
| `TTN downlink API-key is nog niet ingesteld` | Stel `TTN_DOWNLINK_API_KEY` in als Cloudflare Worker-secret |
| Schermknop ingepland, scherm blijft donker | Wacht op **volgende uplink**; controleer downlink in TTN, firmwareversie en hardwarebacklight |
| Batterijmeting geeft een afwijkende waarde | ADC is ongekalibreerd; controleer echte accu, voeding en multimeter |
| Lokale trackerdata wordt niet ververst | Staat Python MQTT-ontvanger aan? Lezen Python en Node dezelfde `gps_tracking.db`? |

Voor actuele foutmeldingen: bekijk de **Worker-logs** (`npx.cmd wrangler tail rm-gps-tracker`), de **TTN Live Data** en de **D1-events**. Log of deel geen geheimen.

## Projectstructuur

~~~text
Smart-World-Project-GPS-tracker/
├── .github/workflows/             # CI, tests en optionele Cloudflare-deployment
├── Hardware/
│   ├── sketch_nov10a/
│   │   └── RM_GPS_TTN_Display/     # Actuele Heltec GPS/TTN/TFT-firmware
│   ├── data/
│   │   ├── TTN_decoder_v2.js      # Optionele TTN payloadformatter
│   │   ├── rm_payload.py          # Python payloaddecoder
│   │   ├── ttn_naar_excel.py      # Lokale MQTT→SQLite-ontvanger
│   │   ├── config.json            # Lokale niet-geheime ontvangerconfiguratie
│   │   └── requirements.txt       # Python-afhankelijkheden
│   ├── tests/                      # Firmwarecontracten en Python-pipelinetests
│   └── README_GPS_V2.md           # Technische hardware-/migratiehandleiding
├── cloudflare/
│   ├── migrations/                 # 0001, 0002 en 0003 D1-schema's
│   ├── src/                        # Worker, auth, payloads, database, downlinks
│   ├── public/                     # Online RM-dashboard
│   ├── scripts/                    # Lokale E2E en gecontroleerde migratie
│   ├── tests/                      # Tests en schema's
│   ├── wrangler.toml               # Worker-/D1-configuratie
│   └── README.md                   # Volledige cloudinstallatie
├── dashboard-demo/                # Lokale Node.js-dashboardvariant
├── docs/                          # Opdrachtgevereisen en gap-analyse
├── libraries/                     # Meegeleverde firmwarebibliotheken van derden
├── .gitignore                      # Lokale geheimen en databases uitsluiten
└── README.md                       # Dit document
~~~

## Beperkingen en vervolgstappen

**Voor een realistische productie-uitrol zijn minimaal de volgende werkzaamheden nodig:**

1. **Batterij en energie:** ADC ijken, opstarten op accuvoeding testen, stroomverbruik in diepe slaap meten, LIS2DW12-interrupt/wake implementeren, temperatuur en levensduur testen.
2. **Radio en dekking:** onder verschillende omstandigheden EU868-dekking, gatewaycapaciteit, ontvangstvertragingen, storingen en de werkelijke uplinkaflevering meten.
3. **Schaalbaarheid:** meerdere duizenden trackers vereisen capaciteitstests, retentie, paginering, monitoring en een netwerkcontract/SLA. Bij 3.000–4.000 trackers en twee geplande berichten per dag gaat het al om **6.000–8.000 geplande uplinks per dag**, exclusief bewegings- en vervolgberichten.
4. **Schermdownlink:** een fysieke end-to-endcontrole van **aan/uit** met de actuele firmware, juiste TTN REST-rechten en Class A-timing.
5. **Beveiliging:** historische secrets roteren, back-up/restore oefenen, gebruikersrechten en AVG-verplichtingen vastleggen, eventueel project-/organisatie-isolatie toevoegen.
6. **Beheer en deployment:** GitHub Actions Cloudflare-secrets correct configureren; productie- en testomgevingen scheiden, schemawijzigingen beheerst uitrollen.
7. **Hardwareproduct:** behuizing, IP-bescherming, montage, diefstalbestendigheid, certificering, onderhoud en de installatieprocedure bepalen.

Dit project is een **bewijs van werking voor de gekozen prototypeopzet**, geen claim van gegarandeerde landelijke dekking, realtime GPS, lange batterijduur of een bewezen uitrol naar 4.000 apparaten.

## Aanvullende documentatie

- [Cloudflare: volledige installatie, Authenticator-migratie, D1 en TTN](cloudflare/README.md)
- [Firmware: Heltec-display, schermbediening, join en GPS](Hardware/sketch_nov10a/RM_GPS_TTN_Display/README.md)
- [Hardware, lokale SQLite-pipeline en bestaande data veiligstellen](Hardware/README_GPS_V2.md)
- [Opdrachtgevereisen, acceptatiecriteria en gap-analyse](docs/OPDRACHTGEVER_GPS_EISEN_EN_GAP_ANALYSE.md)
- [TTN RM-GPS-v2 decoder](Hardware/data/TTN_decoder_v2.js)
- [Cloudflare D1-migraties](cloudflare/migrations/)
- [CI-workflows](.github/workflows/)

### Licentie en bijdragen

Er staat momenteel **geen projectbrede `LICENSE` in de repository-root**. Daardoor is er hier geen expliciete algemene hergebruiklicentie opgegeven. Bepaal de licentie- en overdrachtsafspraken met de projecteigenaar vóór verdere publicatie of distributie. De bibliotheken onder `libraries/` kunnen **eigen licenties** en auteursrechtvermeldingen hebben; respecteer die bij gebruik.

Wijzigingen bij voorkeur via een aparte branch en pull request, met tests en een duidelijke beschrijving van eventuele impact op firmware, TTN-payload, D1-schema en bestaande gebruikers- en trackergegevens.


## Trackers bewerken en aan projecten koppelen (featurebranch)

In de kaart/tabel kies je een geregistreerd materiaal. In de detailkaart staat **Tracker bewerken**. Een medewerker of beheerder kan daarna het materiaal-ID, de DevEUI, de materiaalnaam, het type, de bordcode, het project en vrije opmerkingen aanpassen. De knop **Bewerken** is ook beschikbaar vanuit **Project beheren** bij gekoppelde materialen.

- Project wijzigen of ontkoppelen: nieuwe koppeling wordt toegevoegd aan `project_assignments`, vorige actieve koppeling wordt afgesloten.
- Materiaal-ID wijzigen: verwijzingen in `tracker_history` en `project_assignments` worden in dezelfde databasebewerking mee aangepast. Locatie-/batterijmetingen worden **niet** handmatig overschreven.
- DevEUI wijzigen: doet alleen de administratieve koppeling omzetten. **Bestaande TTN-berichten blijven bij de oorspronkelijke DevEUI** en de nieuwe DevEUI moet overeenkomen met de echte LoRaWAN-tracker.
- De Excel-compatibele CSV-export bevat ook bordcode en opmerkingen. Oudere Excel-imports zonder `notes` wissen bestaande opmerkingen niet.
- Alleen `admin` of `user` mogen wijzigen; een `viewer` kan alles blijven bekijken maar niets wijzigen. Wijzigingen worden gelogd als `TRACKER_UPDATED`.

### Verplichte database-upgrade voor Cloudflare

**Vóór deze gewijzigde Worker-code uitrollen**, pas `0004_tracker_notes.sql` op de **bestaande** D1-database toe. Maak vooraf een databaseback-up. Dit is een aanvullende `ALTER TABLE`; er worden geen trackers, projecten, events of GPS-historie verwijderd.

```bash
cd cloudflare
npx wrangler d1 migrations apply DB --remote
npx wrangler d1 execute DB --remote --command "PRAGMA table_info(trackers)"
npm test
npx wrangler deploy
```

Controleer bij `PRAGMA table_info(trackers)` dat de kolom `notes` bestaat. De bestaande automatische deployworkflow draait bewust **geen** D1-migraties, dus de productie-upgrade wordt niet automatisch uitgevoerd door een merge. Test daarom eerst de wijziging in een niet-productieomgeving. **Deze featurebranch deployt niet automatisch naar productie.**

Voor de lokale `dashboard-demo/` wordt de ontbrekende `notes`-kolom automatisch toegevoegd bij opstarten (geen DROP, bestaande database blijft intact). Regressietests draaien met `npm test --prefix cloudflare`, `python cloudflare/tests/test_full_schema.py` en `node --test dashboard-demo/test-integration.js`.
