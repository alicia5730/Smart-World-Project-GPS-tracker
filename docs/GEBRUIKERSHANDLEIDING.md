# Gebruikershandleiding — RM GPS Tracking

Open [het online dashboard](https://rm-gps-tracker.rm-tracking.workers.dev/) in Chrome of Edge. Log in met het geautoriseerde telefoonnummer en de zescijferige Authenticator-code. Nieuwe medewerkers ontvangen een eenmalige activatiecode van de beheerder. Deel geen QR of TOTP-secret.

## Dagelijks gebruik
1. Kies een project, materiaaltype of status in de filters.
2. Selecteer een materiaal in de tabel of kaart. Bekijk laatste GPS-fix, laatste echte TTN-contact, batterij en GPS-spoor.
3. Actief betekent recent TTN-contact (maximaal 30 uur geleden), niet continue GPS-ontvangst. Onbekend betekent geen bewezen contact; inactief betekent langer dan 30 uur geen contact.
4. Afwijking betekent dat de laatst bekende positie buiten de ingestelde projectzone ligt. GPS-ruis en oude fixes zijn mogelijk. Controleer het tijdstip voordat je actie neemt.
5. Een bevestigde GPS-verplaatsing is een afzonderlijk signaal; beweging van de sensor alleen bewijst geen verplaatsing.

## Projecten en materialen
Medewerkers en beheerders kunnen via **Project aanmaken** een naam, locatie en straal invoeren. Via **Materiaal/tracker toevoegen** registreer je een uniek materiaal-ID, type, eventuele bordcode, DevEUI en project. Zie [trackerregistratie](TRACKER_TOEVOEGEN.md). Kijkers mogen lezen en exporteren, niet registreren.

## Excel exporteren
Klik rechtsboven op **Excel exporteren**. Kies rapportonderdelen, één of meerdere projecten/trackers (Ctrl bij Windows voor meerdere selecties) en een periode. Geen selectie betekent alle beschikbare items. Project- en trackerselecties worden gecombineerd.
De onderhouds- en afwijkingsfilters werken uitsluitend binnen hun eigen tabblad. Overzicht, trackers, materialen en overige gekozen rapporten behouden de geselecteerde trackers.
Kies eventueel overzicht/projecttotalen en grafieken. Download het .xlsx-bestand. De negen mogelijke tabbladen zijn Overzicht, Projecttotalen, Onderhoud, Afwijkingen, Materialen, Trackers, Systeemmeldingen, GPS-historie en Grafieken.
Historische TTN/GPS-regels worden geselecteerd op ontvangsttijd; actuele onderhouds-/afwijkingsstatus is een momentopname. Historie wordt aan de huidige projectkoppeling toegeschreven. Grafieken zijn afbeeldingen met bewerkbare broncijfers, geen native Excel-grafieken. Maximaal 100.000 historische regels per export; beperk zo nodig de periode. Een leeg resultaat geeft een melding. Onbekende waarden zijn geen nulmetingen.
Bewaar exports veilig: ze bevatten operationele locatiegegevens.

## Scherm bedienen
Bij een tracker met bekend TTN-device-ID kunnen bevoegde gebruikers een schermcommando aanvragen. In wachtrij betekent niet uitgevoerd: de Class A-tracker ontvangt het pas na een volgende uplink.

## Problemen
Controleer eerst laatste TTN-contact en GPS-fix. Bij een verouderde pagina: Ctrl+F5. Bij loginproblemen: controleer automatische tijd op je telefoon en vraag een beheerder om herstel; schakel productie-2FA niet uit.
