# Installatiehandleiding

## Online
Volg [hardware](HARDWARE_HANDLEIDING.md), [TTN](TTN_HANDLEIDING.md) en [Cloudflare](CLOUDFLARE_HANDLEIDING.md). Bij bestaande infrastructuur alleen de benodigde update uitvoeren; geen nieuwe database of beheerder aanmaken.

## Lokaal (Windows PowerShell)
Installeer Git, Node.js 22 en Python 3.11. Stop bestaande processen en maak een veilige back-up van lokale database/configuratie.
```powershell
git clone https://github.com/alicia5730/Smart-World-Project-GPS-tracker.git
cd Smart-World-Project-GPS-tracker
git switch main
cd dashboard-demo
npm.cmd ci
npm.cmd start
```
Open http://127.0.0.1:8080. Gebruik een bestaand lokaal account; bij een nieuwe lokale installatie volg de adminprocedure in de hoofd-README. Geen productie-2FA-bypass.
Voor echte nieuwe lokale TTN-data: open een tweede terminal vanuit de repository-root:
```powershell
cd Hardware/data
py -m pip install -r requirements.txt
py -u ttn_naar_excel.py
```
Configureer de juiste TTN-applicatie en lokale MQTT API-key volgens de Python-instructies. Sluit de terminal niet zolang ontvangst nodig is. De online Worker blijft onafhankelijk.

## Testen
```powershell
cd cloudflare
npm.cmd ci
npm.cmd test
node --check public/export-center.js
```
Zie [acceptatiechecklist](TESTRESULTATEN.md) voor fysieke en browserproeven. GitHub Actions vervangt geen fysieke test.
