# RM Verkeerstechniek — opdrachtgeverwensen en resterend werk

Bronnen: `Opinion-van-de-opdrachtgever.txt` (Désiré van Goudswaard)
en `bevindingen_resultaat.docx` (studentenonderzoek).
Deze checklist onderscheidt **geteste functionaliteit** van onderdelen die
nog NIET met echte hardware of een betaald netwerk zijn gevalideerd.

## Functionele eisen en status

| Eis opdrachtgever | Stand in GPS-prototype | Benodigde vervolgstap |
|---|---|---|
| Ieder bord, hek, baken eigen tracker | Unieke TTN DevEUI en materiaalregistratie in D1 | 3.000–4.000 fysieke apparaten, behuizing en registratieproces |
| Locatie zelfstandig zonder medewerker/app | GPS via Heltec -> TTN -> Cloudflare webhook -> D1 | Dekkingsproeven op bouwplaatsen/bermen/slootgebieden |
| Minimaal 1 locatie per dag | **2 geplande berichten per 24 uur**, op 12u-interval sinds eerste MAC-aanvaarde TX, plus beweging | Werkelijke aflevering 24–48u meten, ook na herstart en onder radio-duty-cycle |
| Verplaatsing herkennen | LIS2DW12; eerste beweging + aparte GPS-follow-up na stilstand | LIS interrupt-wake en anti-flatter/diefstalcondities op batterij |
| Kaart: materiaal, project, laatste GPS, laatst bijgewerkt | Dashboard kent materiaal/DevEUI/project en laatst geldige locatie | Ook testgevallen project Zeewolde/bord in Haarlem oefenen |
| Battery status en vroegtijdige waarschuwing | **Ruwe accuspanning in ieder v2-bericht**, gemedianiseerd en in dashboard/CSV getoond; lage ruwe waarde als *controle-indicatie* | **Nog niet betrouwbaar**: echte 1S-batterij aansluiten, multimeterijking en metingen bij lege/volle accu; dan geijkte drempels/percentage/waarschuwing |
| Tracker lang stil / geen bereik | **30u zonder TTN-contact** = offline, met geofence-informatie | Pingtijd, SLA en onderscheid lege batterij/bereik/diefstal onderzoeken |
| Zoeken/filteren/exporteren | Kaart, filters en Excel-vriendelijke CSV met ruwe spanning, status, project, locatie, tijd | Import/export op echte data en 4.000 trackers testen |
| Prototype zonder smartphone | TTN LoRaWAN EU868 OTAA | Lokale gatewaydekking, antenneplaatsing en beschikbaarheid meten |

## Twee rapporten per dag: wat de code wel en niet doet

`REPORT_12H = 12 * 60 * 60 * 1000` en `lastPeriodicAt` in
`Hardware/sketch_nov10a/RM_GPS_TTN_Display/RM_GPS_TTN_Display.ino`.
Het *eerste MAC-aanvaarde* uplinkverzoek start de 12u-klok. Periodieke
rapporten werken volgens een aparte monotone tijdplanning: bewegings- en
GPS-follow-upberichten verzetten die planning niet.

Dat zijn **circa twee geplande berichten per dag**, niet gegarandeerd
twee ontvangen berichten, en niet klokvast om 08:00/20:00. De planning
start opnieuw na een reboot; geen RTC-/flashpersistentie. Als radio of
GPS faalt kan de aflevering later plaatsvinden of een GPS-fix ontbreken.

`USB_TESTMODUS=true`: dit is een *USB-gevoede demonstratie* met
continu actieve GPS, TFT en accelerometersampling. `false` geeft
NIET vanzelf bewegingsinterrupten in diepe slaap. Zo'n ombouw heeft
aparte firmware/hardwarevalidatie nodig voordat batterijlevensduur kan
worden beloofd.

## Capaciteit en kosten: uitgangspunten

Bij 3.000–4.000 apparaten en twee **geplande** berichten/dag gaat het
om **6.000–8.000 uplinks per dag**, *exclusief* beweging, GPS-follow-ups
en opstartberichten. Een radiosysteem moet bovendien de berichten
betrouwbaar opvangen bij geografische spreiding en piekbelasting.
TTN Community is geschikt voor pilots, maar geen aangenomen
productienetwerk of SLA voor deze aantallen.

Het eerdere onderzoeksdocument noemt als **voorlopige scenario's, niet
als actuele/officieel bevestigde offertes**:

- Zelfgebouwde tracker bij massaproductie: €17–€28 per stuk exclusief btw,
  zonder volledige validatie, installatie en onderhoud.
- Uitbestede productie: €25–€45 per tracker, mogelijke eenmalige NRE-
  en certificeringskosten daarbovenop.
- Een *destijds vermeld* KPN-rekenvoorbeeld van €1,33/verbinding/maand:
  voor 3.000 active verbindingen ~€3.990/maand, voor 4.000 ~€5.320/maand.
  Het onderzochte standaardproduct ondersteunt volgens het verslag
  maximaal 1.000 apparaten: **vraag bij 3.000–4.000 een bedrijfsvoorstel
  en verifieer actuele prijzen, limieten en netwerk-/API-compatibiliteit**.

## Praktisch migratiepad naar bedrijfsnetwerk

1. **Hardware/energie:** draai het prototype met een echte beveiligde batterij;
   controleer VBAT tegen een multimeter, diep-slaapverbruik, GPS-fixduur,
   antennes, LIS2DW12 INT1-wake, water- en vandalismeschade, bevestiging
   per bord/hek/baken en werkelijke batterijlevensduur.
2. **Radiodekking:** meet gatewaybereik op representatieve projectlocaties,
   incl. materiaal in sloot/berm, gevels, vrachtwagens en buitengebieden;
   evalueer private gateways en commerciële LoRaWAN-dekking.
3. **Netwerkselectie:** vergelijk betaalde providers op apparaatlimiet,
   EU868-regioplan, uplinklimiet/airtime, gatewayarchitectuur, SLA,
   beveiliging, volumeprijzen en migratie van OTAA-apparaatidentiteiten.
4. **Technische overgang:** behoud de RM-GPS-v2 datavelden als intern
   formaat; programmeer waar nodig nieuwe OTAA JoinEUI/AppKey of
   registratie op het commerciële netwerk. Voor TTN-compatibele Things
   Stack blijft de Cloudflare `/api/ttn/uplink` JSON-ingest bruikbaar
   na aanpassen van app-ID en webhookauth. **Een andere provider heeft
   mogelijk een andere webhook/MQTT/API en vereist een aparte adapter.**
   Nooit AppKeys in broncode of seriële log publiceren.
5. **Dienst/productie:** stresstest DB (3k–4k), monitor ontbrekende
   uplinks, gescheiden klanten/projects, rollen en exportrechten,
   retentie/back-ups en AVG/privacy. Budgetteer vervanging, bevestiging,
   SIM/netwerk waar van toepassing, cloudhosting, beheer en support.

## Acceptatiecriteria voor volgende demonstratie

- Echte TTN-uplink FPort 2: `RM-GPS-v2` met `latitude/longitude`,
  `event_type` én `battery_v`; ontvangst zichtbaar in D1 `events`.
- Na beweging: eerste melding plus nieuwe GPS-locatie na stilstand.
- Bij continu actief prototype: in 24h twee periodieke uplinks,
  onafhankelijk van tussenliggende beweging.
- In het RM-dashboard: dezelfde tracker bij het juiste materiaal/project,
  met exacte tijd van laatste TTN-contact, ruwe batterij-indicatie,
  offline-badge en Excel-CSV-export.
- **Niet als voltooid verklaren**: betrouwbare laag-batterijwaarschuwing,
  bewezen langlevende accu, volledige diefstaltracking zonder dekking,
  commerciële netwerkoverstap of prijs/SLA voor 4.000 trackers.
