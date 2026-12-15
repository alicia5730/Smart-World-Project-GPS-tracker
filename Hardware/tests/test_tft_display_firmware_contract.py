"""Static contract for independent Heltec screen firmware (NOT hardware compilation)."""
import unittest
from pathlib import Path

DIR = Path(__file__).resolve().parents[1] / "sketch_nov10a" / "RM_GPS_TTN_Display"

class TFTContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.src = (DIR / "RM_GPS_TTN_Display.ino").read_text(encoding="utf-8")

    def test_self_contained_sketch_and_display_pages(self):
        for line in ['#include "HT_st7735.h"', 'SCREEN_PAGES = 4',
                     'void drawOverview()', 'display.st7735_init()',
                     'ST7735_CYAN', 'RM_HELTEC_READY fw=v2']:
            self.assertIn(line, self.src)
        self.assertIn('#if __has_include("keys.h")', self.src)
        self.assertTrue((DIR / "rm_payload_v2.h").is_file())
        self.assertTrue((DIR / "keys.example.h").is_file())

    def test_backend_contract_and_no_false_delivery(self):
        self.assertIn("LoRaWAN.send()", self.src)
        self.assertIn('appPort = 2', self.src)
        self.assertIn("rmEncodeV2(", self.src)
        self.assertIn("TTN RX: ONBEKEND", self.src)
        self.assertIn("DB: CHECK ONTVANGER", self.src)
        self.assertIn("requestImmediateSend(movementPending ? 2 : 1)", self.src)
        self.assertNotIn("const char *TTN_APP_KEY = \"012345", self.src)

    def test_join_radio_is_prioritized_and_motion_is_buffered(self):
        # The TTN console's join-accept is not proof the board received it.
        self.assertIn("TTN WACHT OP JOIN-ACCEPT BIJ HELTEC", self.src)
        self.assertIn("TTN JOIN %s; beweging wacht=%s", self.src)
        self.assertIn("SCREEN_JOIN_REFRESH_MS = 10000UL", self.src)
        self.assertIn("BEWEGING: vastgelegd; TTN bericht zodra join", self.src)
        main = self.src.split("void loop() {", 1)[1]
        self.assertLess(main.index("Mcu.timerhandler();"),
                        main.index("pollGps();"))
        self.assertLess(main.index("Radio.IrqProcess();"),
                        main.index("drawOverview();"))
        self.assertIn("if(joined() && (movementPending || followupReady))", self.src)
        self.assertIn("static const uint32_t MOTION_REARM_IDLE = 30000UL;", self.src)

    def test_tft_only_after_join_and_rx_safety(self):
        self.assertIn("static const bool TFT_START_AFTER_JOIN = true;", self.src)
        self.assertIn("TFT_POST_JOIN_DELAY_MS = 15000UL", self.src)
        self.assertIn("void startTftOnce()", self.src)
        self.assertIn("tftJoinedAt = joinedNow ? millis() : 0;", self.src)
        self.assertIn("deviceState==DEVICE_STATE_SLEEP && hasSentAny", self.src)
        self.assertIn("if(!GPS_DIAG_TFT_OFF && tftInitialized &&", self.src)
        self.assertIn("uint32_t(millis()-lastSendAt)>=RADIO_BUSY_GAP", self.src)
        self.assertIn("TFT PAS NA JOIN geinitialiseerd", self.src)

    def test_dec14_gps_uart_order_and_tft_ab_switch(self):
        self.assertIn("static const bool GPS_DIAG_TFT_OFF = false;", self.src)
        self.assertLess(self.src.index("Serial1.begin(115200,SERIAL_8N1,GPS_RX,GPS_TX);"),
                        self.src.index("display.st7735_init();"))
        self.assertIn("if(!GPS_DIAG_TFT_OFF && tftInitialized &&", self.src)
        self.assertIn("digitalWrite(GPS_POWER,HIGH);", self.src)
        self.assertNotIn("digitalWrite(GPS_POWER,LOW);", self.src)
        self.assertIn("CHECKSUM_OK=%lu CHECKSUM_FOUT=%lu", self.src)

if __name__ == "__main__":
    unittest.main()

    def test_gps_checksum_diagnostics_available(self):
        """NMEA bytes alone do not prove valid GPS data; checksum counters diagnose UART."""
        self.assertIn("gps.passedChecksum()", self.src)
        self.assertIn("gps.failedChecksum()", self.src)
        self.assertIn("gps.sentencesWithFix()", self.src)
