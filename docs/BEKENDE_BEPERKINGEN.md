# Bekende beperkingen

- Prototype, geen bewezen productieoplossing voor 3000–4000 trackers.
- Batterijspanning en percentage zijn indicatief/ongekalibreerd. Geen gevalideerde gebruiksduur; USB-testmodus en batterij-only gedrag vragen nader onderzoek.
- LoRaWAN-ontvangst is afhankelijk van dekking, dutycycle en join; verzendaanvraag is geen afleverbevestiging.
- GPS is een momentopname, geen live continue route. Binnen gebouwen kunnen fixes ontbreken. Geofence-alarmen kunnen door meetruis of oude fixes ontstaan.
- Class A-schermcommando's wachten op de volgende uplink.
- USB-detectie bewijst firmware-identiteit, niet de DevEUI of TTN-connectiviteit.
- Lokale en online databases zijn gescheiden.
- Exporthistorie gebruikt huidige projecttoewijzing; onderhoud/afwijkingen zijn momentopnamen. Grafieken zijn afbeeldingen. Exportlimiet 100.000 historische regels; CDN vereist internet.
- Voor productie: sleutelrotatie verifiëren, toegangsbeheer en AVG-retentie regelen, back-up/restore testen, belastingtesten en monitoring uitvoeren, behuizing en batterijveiligheid beoordelen.
