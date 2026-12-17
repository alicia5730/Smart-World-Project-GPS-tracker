# RM GPS Cloud — EXACT dashboard-demo migrated to Cloudflare Workers + D1

**Branch:** `fix/gps-motion-ttn-pipeline`. The original `dashboard-demo/` and Heltec binary protocol are not modified.

## What the full cloud version adds

- Exact original HTML/CSS/JavaScript/images and all traffic-material SVGs from `dashboard-demo/`.
- Original phone-number and Authy/Google/Microsoft Authenticator (RFC 6238, SHA1, six digits) login.
- Admin, employee (`user`) and viewer roles; user management, QR reset, audit log.
- Original projects/geofences, materials + DevEUI registration, project assignments, Excel JSON import and CSV/Excel export.
- TTN encrypted upstream JSON webhook with HTTP Basic auth, validated TTN Application ID, RM-GPS v2 FPort 2 payload.
- Same D1 database for telemetry, projects, users, materials, assignment history. Duplicate TTN uplinks ignored.
- Latest valid GPS position remains when motion uplink lacks GPS fix. Last battery voltage is raw, not fabricated percentage.
- Original dashboard polls Cloudflare every **20 s**, and selected tracker history is loaded separately (up to 100 GPS readings), avoiding full history scans for 4,000 trackers.
- Browser-local Web Serial tracker detection still requires Chrome/Edge permission and a local USB connection; cloud hosting cannot scan a remote laptop's USB by itself.

## IMPORTANT: Original Cloudflare prototype still used a standalone operator-password page

**New behavior**: `/` and `/index.html` serve the original RM dashboard with phone + 6-digit Authenticator. Old `/login.html` redirects to `/`. `DASHBOARD_PASSWORD` is no longer an authentication bypass. Do **not** disable 2FA.

## Step A: Update your working branch without losing local configuration

Before `git pull`, make a backup of locally configured `cloudflare/wrangler.toml`, `Hardware/data/gps_tracking.db*`, and local Arduino `keys.h`. The database is LOCAL and never committed.

Windows CMD from repository root:

```cmd
 git switch fix/gps-motion-ttn-pipeline
 git pull --ff-only origin fix/gps-motion-ttn-pipeline
 cd cloudflare
 npm.cmd install
```

In `wrangler.toml`, keep your personal values and ensure the D1 block points to the existing `rm-gps-cloud` (do **not** create a second database):

```toml
[vars]
TTN_APPLICATION_ID = "ACTUAL_APPLICATION_ID_FROM_TTN"

[[d1_databases]]
binding = "DB"
database_name = "rm-gps-cloud"
database_id = "YOUR_EXISTING_DATABASE_UUID_FROM_WRANGLER_D1_LIST"
```

Warning: `rm-tracker-001` might be the *device ID* rather than the TTN Application ID. They are different.

## Step B: Create original dashboard tables in your EXISTING D1

```cmd
npx.cmd wrangler d1 migrations apply DB --remote
npx.cmd wrangler d1 execute DB --remote --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
```

`0001_init.sql` already exists; new migration `0002_dashboard_full.sql` adds the original projects, materials, users and audit tables. **No DROP / DELETE**.

## Step C: Secrets

For the full original dashboard only the following secrets are REQUIRED:

```cmd
npx.cmd wrangler secret put SESSION_SECRET
npx.cmd wrangler secret put TTN_WEBHOOK_PASSWORD
```

They must be different long random values (>=32 and >=24 characters). You may leave the old `DASHBOARD_PASSWORD` secret but it is no longer used for login. The TTN webhook user is exactly `ttn-ingest`.

For INITIAL admin onboarding OR migration of the existing Authy accounts, ALSO create:

```cmd
npx.cmd wrangler secret put BOOTSTRAP_TOKEN
```

Give it a third strong random value, >=32 characters. This token is **single-use**: all `/api/bootstrap/*` writes are blocked as soon as the first user exists.

## Step D: Preserve existing admin + employee Authy accounts (recommended)

**If you already use local `dashboard-demo/` with Authy/TOTP and wish to keep the very same Authenticator codes**, migrate the existing local SQLite *before* creating a new admin online.

From `cloudflare/`, CMD:

```cmd
set RM_BOOTSTRAP_TOKEN=PASTE_THE_SAME_BOOTSTRAP_TOKEN_LOCALLY
node scripts/migrate-local-to-cloud.mjs https://YOUR_WORKER.workers.dev ..\Hardware\data\gps_tracking.db
set RM_BOOTSTRAP_TOKEN=
```

This sends projects, materials, project assignments, historical events and existing user TOTP secrets over **HTTPS** to the Worker. It never writes an export file or logs secrets and does **not** remove local records. The user import is LAST to close the bootstrap endpoint. Inspect counts before running. Stop immediately if a validation error appears; do not retry by creating a new admin over imported users. Token is only accepted before any users exist.

If you do **not** have an existing database or valid admin, instead visit `/setup.html`, enter your BOOTSTRAP_TOKEN, own telephone number and name, scan the one-time Authenticator QR and keep the activation code. After setup, log in on `/` using your phone, activation code and 6-digit Authenticator code. This creates a *new* Authy enrollment rather than importing a local one.

Once an admin can log in, immediately REMOVE the bootstrap token:

```cmd
npx.cmd wrangler secret delete BOOTSTRAP_TOKEN
```

**Employee invitation**: admin creates users in the original Admin tab. Cloudflare returns an **activation code valid for 24 hours**. Admin shares it privately. On first login the employee enters the code to see their QR, scans it and logs in. Simply knowing a phone number can NEVER reveal its TOTP secret. Resetting QR invalidates the old TOTP and generates a new activation code.

## Step E: Deploy

```cmd
npx.cmd wrangler deploy
```

After deploy, check your exact public URL from Wrangler, e.g. `https://rm-gps-tracker.rm-tracking.workers.dev/`.

## Step F: TTN integration

The Things Stack Console -> Applications -> your actual application -> Integrations -> Webhooks -> Add webhook -> Custom webhook:

| Field | Value |
|---|---|
| Webhook ID | `rm-gps-cloud` |
| Format | JSON |
| Base URL | `https://YOUR_WORKER.workers.dev` |
| Uplink message path | `/api/ttn/uplink` |
| Enable | Uplink message (other messages off) |
| Request authentication | Enabled |
| Username | `ttn-ingest` |
| Password | Exact `TTN_WEBHOOK_PASSWORD` from Cloudflare |

**Do NOT send TTN AppKey to Cloudflare.** Device AppKey is needed only for Heltec OTAA activation. Rotate the key that was exposed in older serial/Git logs. The Worker decodes `frm_payload` bytes locally; no TTN payload formatter required.

## Step G: Proof (real TTN vs synthetic test)

1. In TTN Live Data verify a fresh **Forward uplink data message**, not just join-accept.
2. In your Heltec Serial Monitor confirm `joined` then `TTN VERZENDAANVRAAG`.
3. Check D1 remotely:

```cmd
npx.cmd wrangler d1 execute DB --remote --command "SELECT COUNT(*) AS aantal FROM events"
npx.cmd wrangler d1 execute DB --remote --command "SELECT device_id,received_at,event_type,battery_v,gps_valid FROM events ORDER BY id DESC LIMIT 5"
```

4. The original dashboard lists all registered materials and actual TTN DevEUIs, including motion events without fix; only valid GPS coordinates appear on map. Check project assignment/geofence.
5. Close the dashboard/browser/computer; the TTN HTTP webhook still writes to D1 when TTN receives the radio packet.

**Synthetic local test** (does NOT prove live Heltec/TTN radio reception): GitHub CI starts a local Worker, imports D1 schema, registers a test admin with QR/TOTP, sends a fake TTN v2 JSON webhook, tests idempotence, project registration, viewer-role permissions, retained GPS after no-fix motion.

## Production and handover notes

Cloudflare D1/Workers and TTN are independent of localhost. The application is still a pilot; before 3,000-4,000 trackers in production add: project/company isolation, SSO or phishing-resistant MFA, encryption-at-application-layer for TOTP secrets, load testing, SQL pagination, data retention and R2 archives, offline telemetry/retry monitoring, D1 backup/restore, EU GDPR/employee privacy governance, approved OSM/PDOK map and geocoding service quotas, and full LoRaWAN airtime/gateway capacity planning. Public TTN Community network has its own airtime limitations.

The existing localhost database is not erased, and the original Node app can remain running in parallel if desired.

## TTN Live Data: "Verwacht 14 bytes RM-GPS-v1" (old decoder)

**Actual TTN uplinks have already been received on FPort 2 with v2 18-byte frames.**
If TTN Live Data reports `Verwacht 14 bytes RM-GPS-v1`, the device or application
still uses an **old v1-only Uplink Payload Formatter**. This does **not** mean
radio uplinks failed. The Things Stack still forwards binary `frm_payload`
when a formatter errors; the Cloudflare Worker decodes `frm_payload` directly
without relying on TTN `decoded_payload`.

To display decoded locations and movement **inside TTN**:
1. TTN Console → Applications → device `rm-tracker-001` → Payload formatters
   → **Uplink**. If the device inherits the application formatter, update
   Applications → Payload formatters → Uplink instead.
2. Select **JavaScript**, replace the existing v1 decoder with the **entire**
   contents of [`Hardware/data/TTN_decoder_v2.js`](../Hardware/data/TTN_decoder_v2.js),
   and **Save changes**. This version supports v1/14-byte and v2/18-byte FPort 2
   and uses JavaScript syntax supported by TTN (ES5.1).
3. Wait for a **new** uplink (the old Live Data errors will not retroactively change),
   and check `decoded_payload.payload_version=RM-GPS-v2`, `event_type=beweging`,
   `gps_valid=true`, and coordinates.
4. Check Cloudflare D1 independently:

```cmd
npx.cmd wrangler d1 execute DB --remote --command "SELECT id,device_id,received_at,event_type,gps_valid,latitude,longitude FROM events ORDER BY id DESC LIMIT 5"
```

If new TTN uplinks are seen but D1 stays empty, inspect TTN webhook delivery
and TTN Application ID/Basic Auth; do not change Heltec radio keys.

## RM-opdrachtgever: twee rapporten per dag en batterijstatus

- USB-prototype: twee geplande uplinks per 24 uur (~12h na de eerste MAC-aanvaarde TX);
  bewegingen en GPS-follow-ups resetten de 12u-klok niet.
- Ieder **bestaand 18-byte FPort 2 RM-GPS-v2-bericht** bevat reeds batterijspanning,
  satellieten en reden (periodiek/beweging/opstart). Er is geen D1-migratie nodig.
- Firmware dempt ADC-uitschieters door de mediaan van vijf metingen. De waarden
  zijn **niet gekalibreerd**: het dashboard toont volts en expliciete status
  `Spanning gemeten (ongekalibreerd)`, `Lage spanningsmeting — controleren` of
  `Onbekend`. Geen verzonnen 100%, 365 dagen restduur of definitieve waarschuwing
  voor lege accu. Controleer de echte accu eerst met een multimeter.
- Na 30 uur zonder TTN-contact volgt een offline-waarschuwing (twee gemiste
  twaalfuurs-rapporten plus zes uur marge). Geofence-afwijking wordt daarbij vermeld.
- Excel-CSV heeft een extra kolom `Batterijstatus (indicatief)`.
- Dit levert geen exacte kloktijden 08:00/20:00 of schema over reboot heen.
  `USB_TESTMODUS=true` blijft continu GPS, TFT en LIS draaien; zonder
  low-power-wake en gemeten stroomverbruik is de batterijlevensduur onbekend.
- Gratis TTN Community is geschikt voor prototype, niet als vanzelfsprekend
  bedrijfsnetwerk voor 3.000–4.000 trackers. Check kosten, dekking en airtime.

## Opdrachtgever: batterij en twee updates per dag (15 december 2026)

**Gebaseerd op `Opinion-van-de-opdrachtgever.txt` en het eerdere onderzoeksverslag.**

- **Automatisch twee geplande berichten per 24 uur:** firmware `REPORT_12H`;
  een eigen interval van 12 uur vanaf de eerste door LoRaMAC geaccepteerde
  uplink na inschakelen. Bewegingen verschuiven die planning niet. Dit is
  **niet** een klokvast tijdstip zoals 08:00/20:00; herstarten herstart
  het interval. EU868/TTN ontvangst is niet gegarandeerd.
- **Extra bericht bij beweging:** LIS2DW12; na stilstand kan een verse
  GPS-fix als aparte follow-up komen, mits LoRaWAN dit toelaat.
- **Batterij bij ieder bericht:** 18-byte FPort 2 RM-GPS-v2 bevat batterij
  in millivolt op bytes 14–15; Worker verwerkt `battery_v` en toont de
  ruwe spanning in kaart, detailweergave en Excel-vriendelijke CSV-export.
- **Indicatieve waarschuwing:** het dashboard markeert een ontvangen ruwe
  meting onder 3,45 V als `low_battery` met uitleg dat de ADC ongekalibreerd is.
  Dit is geen gekalibreerd percentage, betrouwbaar laadalarm of voorspelling
  van batterijduur. Herhaald meten en vergelijken met multimeter is nodig.
- **Geen contact:** dashboard markeert trackers zonder TTN-contact na 30 uur
  als offline (twee gemiste 12-uursrapporten en 6 uur marge).
- **Locatie, materiaal, project en export:** via geregistreerde DevEUI,
  projecten/geofence, de laatste geldige GPS-coördinaten en CSV-export.

**Nog te onderzoeken / niet bewezen voor productie (3.000–4.000 trackers):**
kalibratie van batterijmeting en waarschuwingen; werkelijke ontlading,
GPS-/LoRa-verbruik en batterijduur; LIS2DW12 INT1-wake-up en diepe slaap
(de USB-testmodus houdt GPS/TFT actief); batterijvoeding zonder USB;
landelijke LoRaWAN-dekking, gecontracteerd zakelijk netwerk, gatewaycapaciteit,
airtime/fair-use, migratieprocedure en totale aanschaf-/abonnement-/onderhoudskosten.
Het gratis TTN Community-netwerk is alleen bedoeld voor het prototype.

## Live trackerverbinding en verplaatsingsmeldingen

Na migratie `0003_tracker_alerts.sql` zijn er drie **TTN-verbindingsstatussen**:
*Actief* = laatste echte TTN-contact maximaal 30 uur geleden;
*Inactief* = laatst ontvangen TTN-contact ouder dan 30 uur;
*Onbekend* = er is nooit een TTN-uplink in D1 gezien. Handmatig geïmporteerde
Excel-timestamps tellen NIET als bewijs van TTN-contact.

Projectzonewaarschuwingen zijn afzonderlijk van die verbindingsstatus. Een
tracker buiten een cirkelvormige projectgeofence (met 10 meter veiligheidsmarge)
krijgt een zichtbaar alarmsignaal op het dashboard, ook als het apparaat nu
inactief is. Het blijft een **laatst bekende** locatie, geen live tracking.

Kleine verplaatsing: een wijziging van **10 meter of meer**, gemeten vanaf
een bevestigde referentielocatie, verschijnt na **twee opeenvolgende
consistent aangekomen GPS-fixes** (minstens 5 satellieten voor RM-GPS-v2).
Zonder tweede fix is het alleen een kandidaat. Gewone GPS-ruis kan nog altijd
vals alarm geven, vooral dicht bij gebouwen. Deze meldingen worden in D1
opgeslagen en tot zeven dagen als recente melding beschikbaar gesteld. De
dashboardfeed toont recente verplaatsingen en actuele zoneoverschrijdingen.

Migratie vóór deployment uitvoeren op de **bestaande** database:

```cmd
cd cloudflare
npx.cmd wrangler d1 migrations apply DB --remote
npx.cmd wrangler deploy
```

Verander niet de OTAA-sleutels of webhook. De huidige firmware stuurt al
nieuwe GPS-fixes bij beweging en 2 geplande berichten per 24 uur; geen
nieuwe Arduino-upload is nodig voor deze dashboardfuncties.

## Per-tracker Heltec-schermschakelaar

Het originele live-dashboard heeft onder elk tracker-detail twee compacte acties:
**Scherm 30 sec aan** / **Scherm uit**. Bestaande tracker health, geofence,
bewegingsalerts, D1-gebruikers en TTN-uplinks zijn ongewijzigd.

Stel **alleen in Cloudflare Workers secrets** een TTN API-key in met
`Write downlink application traffic` voor applicatie `TTN_APPLICATION_ID`:

```bash
cd cloudflare
npx wrangler secret put TTN_DOWNLINK_API_KEY
```

Standaard TTN API-host: `https://eu1.cloud.thethings.network`.
Voor een andere TTN regio/tenant mag `TTN_API_BASE` worden ingesteld als
server-side Worker-variabele, bijv. `https://nam1.cloud.thethings.network`.
Nooit een API-key in Git of frontendcode plaatsen.

De tracker wordt gekoppeld via de **bestaande** `tracker_state.device_id` uit
geauthenticeerde TTN-uplinks; geen extra D1-migratie. Alleen ingelogde
medewerkers/beheerders kunnen downlinks plannen. De TTN *queue push* op
FPort 3 gebruikt `D1 01` (30 s aan) of `D1 00` (uit).
TTN bevestigt alleen **in wachtrij**, geen uitvoering; Class A luistert
na een volgende uplink. Het apparaat moet de bijgewerkte
`RM_GPS_TTN_Display.ino` draaien, anders reageren schermknoppen niet.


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
