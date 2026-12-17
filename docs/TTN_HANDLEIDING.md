# The Things Network — configuratie en beheer

## Applicatie en tracker
Gebruik de bestaande EU-regio-applicatie rm-gps in [The Things Stack Console](https://eu1.cloud.thethings.network/console/). Maak alleen bij een nieuwe omgeving een applicatie aan. Registreer een end device met een uniek device-ID, DevEUI, JoinEUI en AppKey, OTAA, EU868 en Class A; kies de LoRaWAN MAC/PHY-versie die bij de gebruikte Heltec-boardbibliotheek past. Verander bestaande actieve apparaatinstellingen niet zonder reden.

Bewaar de echte waarden lokaal in keys.h naast RM_GPS_TTN_Display.ino (zie [hardware](HARDWARE_HANDLEIDING.md)). De AppKey is 32 hextekens; DevEUI/JoinEUI zijn elk 16. Roteer eerder blootgestelde sleutels. Flash pas na het controleren van de configuratie.

## Payload formatter
Open Payload formatters → Uplink en kies JavaScript. Gebruik [TTN_decoder_v2.js](../Hardware/data/TTN_decoder_v2.js). FPort 2: v2 18 bytes, v1 14 bytes. Cloudflare valideert en decodeert zelf frm_payload; de formatter is vooral voor leesbaarheid in TTN. De velden gps_valid, latitude, longitude, gps_time, motion, event_type, battery_v en satellieten beschrijven de uplink. Gebruik geen oude locatie uit TTN-metadata als nieuwe GPS-fix.

## Cloudflare-webhook
In Applications → rm-gps → Integrations → Webhooks, kies Custom webhook:
| Veld | Waarde |
|---|---|
| Webhook ID | rm-gps-cloud |
| Format | JSON |
| Base URL | https://rm-gps-tracker.rm-tracking.workers.dev |
| Uplink message path | /api/ttn/uplink |
| Events | Uplink message |
| Request authentication | Basic |
| Username | ttn-ingest |
| Password | Exact de bestaande Worker-secret TTN_WEBHOOK_PASSWORD |

De AppKey is geen webhookwachtwoord. Gebruik geen extra slash/spatie in de route. Controleer bij een bestaande omgeving eerst de huidige webhook, maak geen dubbele koppeling.

## Controleren
Open Live data bij het device. Zoek achtereenvolgens join en een Forward uplink data message. Controleer FPort 2, ontvangsttijd, GPS-fix en decoded payload. Een join-accept alleen bewijst geen geslaagde uplink. Controleer vervolgens D1 zoals beschreven in [Cloudflare](CLOUDFLARE_HANDLEIDING.md).
Bij 401: Basic auth; 422: applicatie-ID/payload; 503: Workerconfiguratie; geen uplink: radio/antenne/join onderzoeken.
TTN Class A-schermdownlinks gebruiken FPort 3 (D1 01 aan, D1 00 uit); een wachtrijbevestiging is geen ontvangstbevestiging. Maak voor deze functie desgewenst een aparte beperkte API-key met schrijfrechten voor downlink application traffic.

## Lokaal alternatief
MQTT over TLS (8883) via Hardware/data/ttn_naar_excel.py. Gebruik een aparte TTN API-key met benodigde leesrechten; deel deze niet. De lokale ontvanger moet draaien. De Cloudflare-webhook werkt onafhankelijk.
