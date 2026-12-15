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

if __name__ == "__main__":
    unittest.main()

    def test_gps_checksum_diagnostics_available(self):
        """NMEA bytes alone do not prove valid GPS data; checksum counters diagnose UART."""
        self.assertIn("gps.passedChecksum()", self.src)
        self.assertIn("gps.failedChecksum()", self.src)
        self.assertIn("gps.sentencesWithFix()", self.src)
