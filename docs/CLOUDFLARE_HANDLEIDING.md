# Cloudflare — online pilot beheren

De bestaande Worker is rm-gps-tracker, de bestaande D1-database rm-gps-cloud, binding DB. De applicatie-ID is rm-gps. Bewaar de bestaande UUID in [wrangler.toml](../cloudflare/wrangler.toml). Maak geen nieuwe database voor een normale update.

## Installatie en update (Windows PowerShell)
Node.js 22, Git, toegang tot het juiste Cloudflare-account en een back-up van de bestaande database zijn nodig.
```powershell
git switch main
git pull --ff-only origin main
cd cloudflare
npm.cmd ci
npm.cmd test
npx.cmd wrangler login
npx.cmd wrangler d1 list
npx.cmd wrangler secret list
```
Controleer de databasebinding vóór deployment. Bij een nieuwe inrichting of ontbrekende migraties: maak eerst een back-up, controleer de migratiestatus en pas uitsluitend de officiële openstaande migraties toe met `npx.cmd wrangler d1 migrations apply DB --remote`. Geen DROP, reset of tweede database.

## Geheimen
SESSION_SECRET (minimaal 32 tekens), TTN_WEBHOOK_PASSWORD (minimaal 24), eventueel TTN_DOWNLINK_API_KEY; stel alleen ontbrekende of bewust te roteren waarden in via `npx.cmd wrangler secret put NAAM`. Alleen bij een lege gebruikersdatabase BOOTSTRAP_TOKEN instellen, setup.html gebruiken en token daarna verwijderen. Bestaande gebruikers niet opnieuw bootstrappen. Zie [uitgebreide Cloudflare-instructies](../cloudflare/README.md).

## Publiceren
```powershell
npx.cmd wrangler deploy
```
Of gebruik GitHub Actions volgens de deploy-workflow. Controleer de Actions-uitkomst en de juiste Worker-URL. De workflow maakt geen database aan en past geen remote migraties toe.

## Verificatie
```powershell
npx.cmd wrangler d1 execute DB --remote --command "SELECT received_at,device_id,event_type,gps_valid FROM events ORDER BY id DESC LIMIT 5"
npx.cmd wrangler tail
```
Vergelijk een nieuwe TTN-uplink met de D1-regel, laatste contact en GPS-fix in het dashboard. Controleer login, export en trackerregistratie. Gebruik geen productiegeheimen in screenshots of logs.

## Onderhoud
Beheer toegang tot GitHub, TTN en Cloudflare via organisatieaccounts. Leg herstelprocedures, eigenaarschap en back-ups vast. Bij een foutieve deploy: kies een bekende werkende Worker-versie in Cloudflare; databaseherstel is een afzonderlijke handeling. Zie [beperkingen](BEKENDE_BEPERKINGEN.md).
