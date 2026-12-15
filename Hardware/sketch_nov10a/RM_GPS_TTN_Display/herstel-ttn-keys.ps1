# Gebruik: powershell -ExecutionPolicy Bypass -File .\herstel-ttn-keys.ps1
# LEEST uitsluitend lokale bestanden. Laat NOOIT sleutelwaarden zien.
# Overschrijft een bestaande keys.h nooit.
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$target = Join-Path $here 'keys.h'
$old = Join-Path (Join-Path $here '..') 'RM_GPS_TTN\keys.h'
$template = Join-Path $here 'keys.example.h'
Write-Host 'TTN OTAA configuratiecontrole (zonder geheime waarden)'
Write-Host 'Nieuwe sketchmap:' $here

if (-not (Test-Path -LiteralPath $target -PathType Leaf)) {
    if (Test-Path -LiteralPath $old -PathType Leaf) {
        Copy-Item -LiteralPath $old -Destination $target -ErrorAction Stop
        Write-Host 'OK: bestaande keys.h uit de eerder werkende RM_GPS_TTN-sketch overgenomen.'
    }
    else {
        Write-Warning 'Geen keys.h in de oude of nieuwe sketchmap gevonden.'
        Write-Host 'Maak keys.h met het meegeleverde keys.example.h; haal OTAA-gegevens uit TTN.'
        Write-Host 'Voorbeeld:' $template
        exit 1
    }
}
else {
    Write-Host 'OK: keys.h bestaat al in de NIEUWE sketchmap; NIET overschreven.'
}

$source = Get-Content -LiteralPath $target -Raw
$checks = @(
    @{ Name = 'TTN_DEV_EUI'; Length = 16 },
    @{ Name = 'TTN_JOIN_EUI'; Length = 16 },
    @{ Name = 'TTN_APP_KEY'; Length = 32 }
)
$bad = $false
foreach ($check in $checks) {
    $pattern = '(?m)^\s*(?:(?:static|constexpr)\s+)?const\s+char\s*\*\s*' +
               [regex]::Escape($check.Name) + '\s*=\s*"([^"]*)"\s*;'
    $match = [regex]::Match($source, $pattern)
    if (-not $match.Success) {
        Write-Warning ($check.Name + ': definitie niet gevonden')
        $bad = $true
        continue
    }
    $value = $match.Groups[1].Value
    if ($value.Length -ne $check.Length -or $value -cnotmatch '^[0-9A-Fa-f]+$') {
        Write-Warning ($check.Name + ': lengte of hex-notatie ongeldig')
        $bad = $true
    } else {
        Write-Host ($check.Name + ': structuur OK (waarde verborgen)')
    }
}
if ($bad) {
    Write-Warning 'Sleutelformaat moet eerst worden gecorrigeerd. Er zijn geen waarden getoond.'
    exit 2
}
Write-Host 'Controle geslaagd: lokale waarden hebben de juiste HEX-vorm.'
Write-Host 'Let op: dit bevestigt NIET dat ze overeenkomen met TTN of dat er radio-ontvangst is.'
Write-Host 'Open RM_GPS_TTN_Display.ino, kies LoRaWAN DevEUI CUSTOM en upload deze sketch opnieuw.'
