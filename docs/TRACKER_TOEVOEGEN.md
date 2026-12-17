# Tracker toevoegen aan het dashboard

## Voorbereiding
Een Heltec moet eerst als OTAA-device in TTN geregistreerd zijn. Zie [TTN](TTN_HANDLEIDING.md) en [hardware](HARDWARE_HANDLEIDING.md). De DevEUI is de unieke 16-hextekens-identiteit; de materiaal-ID is een afzonderlijke bedrijfsidentiteit. Gebruik nooit de AppKey als DevEUI.

## Route A — via TTN (aanbevolen)
1. Zet de tracker aan met passende antennes. Wacht op een succesvolle join en een echte uplink in TTN Live data.
2. Log als medewerker/beheerder in op het dashboard. Klik **Materiaal/tracker toevoegen**.
3. Klik **Bekijk ontvangen DevEUI's**. Bij een ongekoppeld apparaat kies je **Selecteer tracker**; de DevEUI wordt ingevuld.
4. Kies materiaaltype, eventueel bordcode, uniek materiaalnummer (bijv. RM-MAT-0002) en project.
5. Klik **Materiaal registreren**. Controleer de tabel, laatste TTN-contact en GPS-fix. Zonder geldige fix is er nog geen kaartpositie.

## Route B — via USB
1. Gebruik Chrome/Edge op HTTPS of localhost. Sluit de Heltec via een USB-datakabel aan en sluit Arduino Serial Monitor/Plotter.
2. Open **Materiaal/tracker toevoegen** en klik **USB-Heltec zoeken**. Kies de correcte COM-poort en geef toestemming.
3. De firmware antwoordt op RM_IDENTIFY met RM_HELTEC_READY fw=v2. Bij automatische herkenning opent de knop **Tracker toevoegen** het registratieformulier. De firmware geeft geen DevEUI of OTAA-geheimen via deze handshake; kopieer de DevEUI uit TTN of het lokale configuratiebestand.
4. Vul de overige velden in en registreer. USB-detectie bewijst alleen dat RM-firmware reageert, niet dat TTN of D1 berichten ontvangt.

## Route C — handmatig
Vul dezelfde DevEUI rechtstreeks in het formulier in. Een reeds gekoppelde DevEUI of materiaal-ID mag niet dubbel worden geregistreerd. Gebruik bij projectwijziging de bestaande projectbeheerfunctie.

## Foutzoeken
- Knop niet zichtbaar: controleer rol (viewer heeft geen schrijfrechten).
- COM-poort bezet: sluit andere seriële programma's/tabbladen en probeer opnieuw.
- Herkenning maar geen formulier: vernieuw met Ctrl+F5 en controleer de versie; open het formulier zo nodig via de gewone knop.
- TTN gevonden maar geen GPS: wacht buiten op een fix; controleer GPS-antenne.
- Online en lokaal zijn aparte databases; registratie in de ene verschijnt niet vanzelf in de andere.
