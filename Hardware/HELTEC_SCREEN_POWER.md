# Heltec-scherm en batterijbesparing (Wireless Tracker V1.1)

Deze wijziging bouwt voort op het bestaande GPS/LoRaWAN-prototype. De bestaande `Serial.println`-teksten en 14-byte GPS-v1 payload zijn **behouden**.

## Bediening op het dashboard

1. Open een tracker via de kaart of tabel.
2. Bij **Heltec scherm & batterijbesparing** kies je **Toon op Heltec (30 sec)** of **Scherm uit**.
3. De server zet een **2-byte TTN Class A downlink** in de wachtrij op FPort **3**: `D1 01` (30 s scherm tonen) of `D1 00` (uit).
4. Het dashboard bevestigt alleen **TTN heeft de aanvraag in de wachtrij gezet**; het is geen bevestiging van uitvoering door het apparaat.
5. De Heltec ontvangt de opdracht **pas na de volgende uplink**. Bij 2 uur zendinterval kan dat bijna 2 uur duren; bij een daginterval maximaal ongeveer 24 uur, mits netwerkdekking. Bij ontbrekend netwerk kan de wachttijd veel langer zijn.

Per tracker wordt de **TTN device ID** automatisch geregistreerd uit `end_device_ids.device_id` bij een uplink. Zonder die ID blijft de knop uitgeschakeld. Bij verschillende TTN-applicaties moet de installatie worden uitgebreid met een applicatiekoppeling per tracker.

## Serverconfiguratie (niet committen)

Zet op de server de volgende omgevingsvariabelen:

- `TTN_APP_ID`: The Things Stack application ID.
- `TTN_API_KEY`: API-key met recht om downlinks te plannen (**niet** in JavaScript/browser zetten).
- `TTN_API_BASE`: optioneel, standaard `https://eu1.cloud.thethings.network`.

De server gebruikt de officiële Application Server-endpoint `POST /api/v3/as/applications/{application_id}/devices/{device_id}/down/push`. Andere queue-berichten worden niet gewist.

**Beveiliging:** Schermcommando's vereisen een ingelogde gebruiker met schrijfrechten. De bestaande LoRaWAN-webhook accepteert vooralsnog requests zonder specifieke TTN webhook-secret; dit moet voor productie worden beveiligd. Gebruik een afzonderlijke API-key met minimale rechten en beperk de bereikbaarheid van de webhook.

## Energiebesparing

- Het 160×80 TFT-scherm is standaard donker.
- Er worden geen GPS-gegevens, debugteksten of statusregels verwijderd: als het scherm aanstaat worden naam, GPS-status, coördinaten en TTN-modus getoond.
- Na het tonen valt de backlight automatisch na **30 seconden** uit; vóór LoRaWAN-slaap wordt uitschakeling afgedwongen.
- Op V1.1 is **GPIO21** uitsluitend de TFT-backlight. **GPIO3/Vext** voedt zowel TFT als GNSS, dus nooit GPIO3 uitzetten als het scherm alleen donker moet worden.
- Na een GPS-verzending kan het prototype GNSS/Vext uitschakelen tot de volgende geplande locatiebepaling. Inschakeling en opnieuw GPS-fix zoeken kosten wel tijd en energie. Dit is hardware-afhankelijk en moet op V1.1 worden gemeten.
- Geen extra uplink bij het klikken op een schermknop: dat spaart radioverkeer. Schermcommando's zijn een **2-byte downlink**, de originele GPS-uplink blijft **14 bytes**.

## Testplan (fysieke Heltec vereist)

1. Flash firmware met juiste board-package, beide antennes aangesloten.
2. Test dat GPS-fix en 14-byte uplinks nog correct werken bij een donker TFT-scherm.
3. Zet `D1 01` via TTN FPort 3 klaar, wacht op een **reguliere** uplink en controleer dat tekst leesbaar is en het scherm na 30 s weer donker wordt.
4. Test `D1 00`, opnieuw op ontvangst na een uplink.
5. Test GPS-voedingscyclus tussen twee uplinks én het opnieuw vinden van GPS-fix.
6. Meet stroomsterkte in slaapstand en tijdens GPS-fix/TTN RX/TX en TFT weergave; claim geen batterijpercentages of levensduur zonder zulke metingen.

**Beperking:** Firmwarecompile en fysieke stroommetingen zijn in GitHub niet uitgevoerd. Dit is prototypecode voor exact **Heltec Wireless Tracker V1.1**; voor V2 of andere pinout eerst de displaycontroller/pinnen controleren.
