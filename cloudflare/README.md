# RM GPS Cloud — eerste Cloudflare Worker + D1 pilot

**Status:** code en tests gereed; **nog NIET gehost of gekoppeld aan een Cloudflare-account**.
Dit is een zelfstandige, beveiligde *pilot* naast het bestaande localhost-dashboard.
De huidige Node.js-SQLite-website, projecten, gebruikers en lokale SQLite worden **niet** gewijzigd of overschreven.

## Architectuur

Heltec Wireless Tracker V1.1 -> LoRaWAN gateway -> The Things Network (TTN)
-> **TTN JSON Webhook** -> **Cloudflare Worker** -> **Cloudflare D1**
-> **Online RM GPS-pilotdashboard**.

- Werkt wanneer je laptop uitstaat, zodra TTN de uplink daadwerkelijk ontvangt.
- `POST /api/ttn/uplink`: HTTP Basic Auth, uitsluitend een bekende TTN-application-ID, FPort 2, RM-GPS v1/v2 binary.
- `GET /api/trackers`: beveiligde, paginagewijze live-status (100 per pagina, maximaal 200 per verzoek).
- `GET /api/trackers/{DEV_EUI}/events`: laatste echte TTN-berichten.
- `GET /api/health`: alleen minimale service-health, geen gegevens.
- `login.html`: tijdelijke operatorlogin met een lang wachtwoord, 8-uurs HttpOnly cookie en login-pogingbeperking.
- D1-tabellen `events` (historie), `tracker_state` (laatste status), `login_attempts`.
- SQL-trigger: dubbele TTN-berichten tellen niet dubbel; een bericht zonder GPS-fix wist de laatste GPS-locatie nooit.
- Batterij staat als **volt** op het scherm; geen onbetrouwbaar percentage.
- De online kaart gebruikt Leaflet en OpenStreetMap-kaarttegels. GPS-locaties worden alleen via ingelogde API verstrekt; kaarttegelverzoeken onthullen wel het bekeken gebied aan de externe kaartprovider. Gebruik voor productie een contractueel geschikte tile-provider.

## Voorbereiding

1. Maak een gratis Cloudflare-account: https://dash.cloudflare.com/ .
2. Installeer op Windows **Node.js LTS** en Git als je die nog niet hebt.
3. Haal de GitHub-branch `fix/gps-motion-ttn-pipeline` op. In PowerShell, vanaf de repository-root:

   ```powershell
   git fetch origin
   git switch fix/gps-motion-ttn-pipeline
   git pull --ff-only origin fix/gps-motion-ttn-pipeline
   cd cloudflare
   npm install
   npx wrangler login
   ```

4. Maak een D1-database (de optie `--jurisdiction eu` is nuttig voor dataresidentie; controleer je eigen AVG-vereisten):

   ```powershell
   npx wrangler d1 create rm-gps-cloud --binding DB --update-config --jurisdiction eu
   ```

   Wrangler voegt een `[[d1_databases]]`-sectie toe aan `wrangler.toml` met de echte database-UUID. **Controleer dat de binding exact `DB` heet.** Als Wrangler de config niet automatisch wijzigt, neem dan het getoonde D1-configblok handmatig over.

5. Open `cloudflare/wrangler.toml` en vervang bij `[vars]` de tekst `REPLACE_WITH_TTN_APP_ID` door jouw **TTN Application ID** (niet de DevEUI, JoinEUI of AppKey).
6. Maak de tabellen in de *online* D1-database:

   ```powershell
   npm run db:remote
   ```

7. Deploy eerst de code naar Cloudflare:

   ```powershell
   npm run deploy
   ```

   Cloudflare geeft een adres terug in de vorm `https://rm-gps-tracker.<jouw-subdomein>.workers.dev`.
   Tot de secrets zijn ingesteld toont de Worker veilig HTTP 503; hij publiceert geen locatiegegevens.

8. Configureer **drie VERSCHILLENDE sterke geheimen**, elk interactief via je terminal:

   ```powershell
   npx wrangler secret put DASHBOARD_PASSWORD
   npx wrangler secret put SESSION_SECRET
   npx wrangler secret put TTN_WEBHOOK_PASSWORD
   ```

   - `DASHBOARD_PASSWORD`: zelfgekozen unieke lange passphrase (minimaal 16 tekens). Alleen voor de operatorpilot.
   - `SESSION_SECRET`: willekeurige waarde van minimaal 32 tekens. Je kunt op Windows een veilige willekeurige waarde maken met bijvoorbeeld
     `py -c "import secrets; print(secrets.token_urlsafe(48))"`.
   - `TTN_WEBHOOK_PASSWORD`: **andere** willekeurige waarde van minimaal 24 tekens; bewaar deze om in TTN in te stellen.
   - Gebruik **nooit** je TTN AppKey als webhookwachtwoord of dashboardwachtwoord.
   - Zet geheimen **nooit** in `wrangler.toml`, GitHub, screenshots, de chat of frontend-JavaScript.

9. Open je `workers.dev`-adres. De login staat op `/login.html`. Log in met `DASHBOARD_PASSWORD`. De tabel blijft leeg totdat een TTN-uplink echt aankomt.

## TTN-webhook instellen

In **The Things Stack Console -> Applications -> jouw applicatie -> Integrations -> Webhooks -> Add webhook -> Custom webhook**:

| TTN-veld | Waarde |
|---|---|
| Webhook ID | `rm-gps-cloud` |
| Webhook format | JSON |
| Base URL | `https://rm-gps-tracker.<jouw-subdomein>.workers.dev` |
| Enabled event types | **Uplink message** aan; overige uit |
| Uplink message path | `/api/ttn/uplink` |
| Request authentication | **Aan** |
| Username | `ttn-ingest` |
| Password | Exact dezelfde waarde als `TTN_WEBHOOK_PASSWORD` in Cloudflare |

**Let op:** als TTN alleen een enkele 'Base URL' zonder afzonderlijk uplinkpad aanbiedt, gebruik dan direct de volledige URL `https://...workers.dev/api/ttn/uplink` en laat het extra uplinkpad leeg. De Worker accepteert beide slash-varianten.

Je hoeft in TTN **geen Payload Formatter** te installeren; de Worker decodeert de 14-byte (v1) en 18-byte (v2) payload zelf. De verwerking is ingesteld op FPort 2. TTN krijgt alleen bruikbare data als de Heltec echt `joined` is en een uplink heeft verstuurd. `joined` op de Heltec bewijst op zichzelf nog geen ontvangst.

**Belangrijke beveiligingsactie:** in een eerdere seriële log en openbare Git-geschiedenis is een TTN AppKey zichtbaar geworden. Roteer de AppKey in TTN, update de lokale, niet-gecommitte `keys.h`, en upload de firmware opnieuw. Deel de nieuwe sleutel niet.

## Testen

Na het koppelen van TTN en Cloudflare:

1. Start de Heltec met de juiste LoRa-antenne; wacht op `joined` in de Serial Monitor.
2. Beweeg de tracker en kijk of `TTN VERZENDAANVRAAG` verschijnt.
3. Controleer in **TTN Live Data** dat er echt een **uplink** aankomt.
4. Open je Cloudflare dashboard na login: de tracker verschijnt in de tabel. Zonder GPS-fix verschijnt hij **niet op de kaart**; de bewegingsmelding wordt wel opgeslagen.
5. Sluit je laptop volledig af: nieuwe ontvangen TTN-webhooks worden nog steeds in Cloudflare D1 opgeslagen. Log later vanaf een andere computer in om de records te zien.
6. Problemen? `npx wrangler tail rm-gps-tracker` toont Worker-fouten, zonder dat de code TTN-geheimen print.

**Lokaal testen:** kopieer `.dev.vars.example` naar `.dev.vars`, vul drie *testgeheimen* in, geef in `wrangler.toml` een geldige TTN Application ID op, en gebruik:

```powershell
npm run db:local
npm run dev
npm test
```

Tests onafhankelijk van Wrangler:

```powershell
npm test
py tests/test_schema.py
```

## Capaciteit en volgende stap

4.000 trackers x 2 uplinks per dag = **8.000 TTN-webhooks per dag**; de Worker gebruikt voor iedere geldige webhook typisch één insert, plus de SQLite-trigger voor live-status. De website leest maximaal 100 trackers per pagina en haalt iedere 20 seconden nieuwe status op. Dat is een eerste schaalbare basis, **geen prestatiegarantie** of productiecapaciteitstest voor 4.000 apparaten.

Voor productie moeten de volgende aspecten nog worden toegevoegd: aparte gebruikers en organisaties met rechten per tracker, SSO/MFA, migratie van de bestaande projecten en materiaalregistraties uit lokale SQLite, bewaartermijnen/archivering (bv. R2), AVG/privacy-informatie, back-up/herstel, audit logging, monitoring, LoRaWAN-dekking en limieten, en load tests.

**Belangrijk:** het huidige Node.js-dashboard (`dashboard-demo/`) gebruikt eigen SQLite-authenticatie en projecten; de Cloudflare-pilot is een **nieuwe, minimale frontend**, niet een volledige 1-op-1 migratie. Bij overstap: eerst verifiëren welke huidige gegevens moeten worden overgenomen en backups maken.

Documentatie: https://developers.cloudflare.com/workers/static-assets/ · https://developers.cloudflare.com/d1/get-started/ · https://www.thethingsindustries.com/docs/integrations/webhooks/creating-webhooks/
