# Testresultaten en acceptatiechecklist

Status: prototype; geen productiecertificering. Geen fictieve geslaagde tests. Echte GPS-uplinks zijn tijdens de pilot in TTN en D1 waargenomen (zie hoofd-README). De eerdere testuitvoer van 17 december meldde 33/34 geslaagde Worker-tests; de lage-spanningslogica is daarna aangepast. Nieuwe volledige testresultaten moeten via Actions worden bevestigd.

## Automatisch
- [GPS pipeline](https://github.com/alicia5730/Smart-World-Project-GPS-tracker/actions/workflows/test-gps-pipeline.yml): Python, lokale Node API, USB-simulatie.
- [Cloudflare CI](https://github.com/alicia5730/Smart-World-Project-GPS-tracker/actions/workflows/cloudflare-gps-check.yml): payload, TOTP, SQL, Worker E2E.
- Statische firmwaretests zijn geen compilatie of flashproef.
- Oudere tests verwezen naar verwijderde bestanden; controleer de actuele Actions-uitkomst.

## Acceptatie (nog aftekenen)
| Proef | Verwacht resultaat | Status |
|---|---|---|
| USB herkenning en klik | Registratieformulier opent, invoer blijft behouden | Hertest nodig |
| TTN-selectie | DevEUI wordt ingevuld | Hertest nodig |
| OTAA en beweging | Nieuwe echte uplink in TTN en D1 | Opnieuw demonstreren |
| GPS zonder fix | Vorige geldige locatie blijft behouden | Hertest |
| GPS-historie | Nieuwe fix verschijnt bij open detail | Hertest |
| Accu zonder USB | Betrouwbare start en uplink | Nog te meten |
| 12-uursrapportage | Onafhankelijke periodieke uplinks | Langdurige test |
| Excel beide filters | Tracker blijft, lege deellijsten verklaard | Hertest |
| Excel grafieken | Cijfers komen overeen met selectie | Hertest |
| Rollen/TOTP | Viewer kan niet registreren; medewerker wel | Hertest |
| Class A TFT | Wachtrij en fysieke ontvangst afzonderlijk verifiëren | Hertest |
| Schaal 3000–4000 | Capaciteit, airtime, kosten en performance | Niet gevalideerd |

Leg bij elke proef datum, tester, omgeving, bewijs en afwijking vast. Voeg geanonimiseerde screenshots toe; geen wachtwoorden, sleutels of persoonsgegevens.
