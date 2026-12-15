# GPS A/B controle (14 december versus TFT-versie 15 december)

De oude sketch `RM_GPS_TTN/RM_GPS_TTN.ino` van 14 december gebruikt
dezelfde GPS-pinnen en UART-configuratie als de nieuwe TFT-versie:
GPIO3 HIGH = GPS aan, RX 33, TX 34, 115200 baud, TinyGPS++ gps.encode().
De nieuwe sketch voegt een TFT-scherm toe en initialiseert dat voorheen
voordat Serial1 werd opgestart. De volgorde is hersteld naar die van de oude
sketch: de GPS-UART start nu direct na het activeren van GPIO3.

De Heltec-bibliotheek `HT_st7735::st7735_init()` zet GPIO3 óók HIGH;
de TFT schakelt de GPS dus niet bewust UIT. Of TFT/SPI-activiteit de GPS
stoort is vooralsnog een hypothese.

**A/B hardwaretest (zelfde plek en dezelfde GPS-antenne)**:
1. Maak een back-up van je lokale sketch en keys.h; deel keys.h niet.
2. Upload de sketch met `GPS_DIAG_TFT_OFF = false` (normaal TFT AAN).
   Test buiten met vrij zicht 10–15 minuten of langer na koude start.
3. Noteer uit Serial Monitor 115200: GPS FIX, satellieten, en
   `CHECKSUM_OK`, `CHECKSUM_FOUT`, `FIX_ZINNEN` per 15 seconden.
4. Verander alléén `GPS_DIAG_TFT_OFF = true`. Upload opnieuw. TFT toont
   nu niets; GPS GPIO3 HIGH, UART, LIS en TTN blijven actief.
   Test op dezelfde plek met dezelfde antenne, even lang.
5. Zet vervolgens de vlag terug op `false`.
6. Als geldige NMEA-checksums blijven toenemen maar satellieten/fix ontbreken,
   onderzoek GPS-antenne, skyview en hardwarevoeding. Als checksums ontbreken,
   onderzoek GNSS-UART en baudrate. Als GPS alleen zonder TFT wel een fix
   krijgt, onderzoek voeding/RF-interferentie/schermredraw verder.

Dit is een gecontroleerde diagnose, geen bewezen hardwarefix.
