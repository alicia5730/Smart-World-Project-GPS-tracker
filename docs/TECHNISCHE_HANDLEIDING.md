# Technische handleiding

## Architectuur
```mermaid
flowchart LR
 H[Heltec + LIS2DW12] -->|LoRaWAN EU868| T[TTN]
 T -->|HTTPS webhook| W[Cloudflare Worker]
 W --> D[(D1)]
 D --> W
 W -->|Beveiligde API| U[Dashboard]
 T -->|MQTT TLS| P[Python ontvanger]
 P --> S[(Lokale SQLite)]
 S --> N[Node dashboard-demo]
```
Cloudflare is leidend voor de online pilot; lokale SQLite synchroniseert niet automatisch. Zie [README](../README.md) voor payloadformaat, tabellen en API-routes.

## Broncode
- Hardware/sketch_nov10a/RM_GPS_TTN_Display: firmware en binaire encoder.
- Hardware/data: Python MQTT-ontvanger, TTN formatter en decoder.
- cloudflare/src: authenticatie, ingest, D1, export en downlinks.
- cloudflare/public: kaart, live-data, tracker-usb en Excel-exportcentrum.
- dashboard-demo: lokale Node-server en overeenkomstige frontend.

Uplinks worden gevalideerd en gededupliceerd. Zonder GPS-fix wordt de laatst geldige locatie niet vervangen. De browser leest de snapshot en geselecteerde historie. Export haalt een nieuwe snapshot op en vraagt historie gepagineerd op via POST /api/export/events; maximaal 100 trackers per API-aanvraag. De export maakt geen wijzigingen in de database. ExcelJS wordt via een vastgepinde CDN-versie geladen; internet is hiervoor nodig.

## Beheer
Gebruik rolgebonden accounts, HTTPS, ondertekende sessies en TOTP. Deel geen AppKey, API-token of TOTP-secret. De oude openbare Git-geschiedenis bevatte geheimen; rotatie moet worden bevestigd. Maak back-ups vóór migraties, geef toegang alleen aan bevoegden en leg locatiegegevensretentie vast.

Zie [installatie](INSTALLATIEHANDLEIDING.md), [TTN](TTN_HANDLEIDING.md), [Cloudflare](CLOUDFLARE_HANDLEIDING.md) en [testplan](TESTRESULTATEN.md).
