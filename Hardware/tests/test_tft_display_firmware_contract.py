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

    def test_legacy_otaa_keys_can_be_reused_without_github_secrets(self):
        helper = (DIR / "herstel-ttn-keys.ps1").read_text(encoding="utf-8")
        self.assertIn('RM_LOCAL_KEYS_PRESENT 1', self.src)
        self.assertIn('RM_LOCAL_KEYS_PRESENT 0', self.src)
        self.assertIn("RM_GPS_TTN" + chr(92) + "keys.h", helper)
        self.assertIn("if (-not (Test-Path -LiteralPath $target -PathType Leaf))", helper)
        self.assertIn("Copy-Item -LiteralPath $old -Destination $target", helper)
        self.assertIn("Get-Content -LiteralPath $target -Raw", helper)
        self.assertIn("waarde verborgen", helper)
        self.assertTrue((DIR / "keys.example.h").is_file())
        ignore = (DIR.parents[2] / ".gitignore").read_text(encoding="utf-8")
        self.assertIn("RM_GPS_TTN_Display/keys.h", ignore)

    def test_backend_contract_and_no_false_delivery(self):
        self.assertIn("LoRaWAN.sendIfReady()", self.src)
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
        self.assertRegex(self.src, r"if\s*\(\s*joined\(\)\s*&&\s*\(\s*movementPending\s*\|\|\s*periodicDue\s*\|\|\s*followupReady\s*\)\s*\)")
        self.assertIn("static const uint32_t MOTION_REARM_IDLE = 30000UL;", self.src)

    def test_mac_busy_cannot_drop_motion_or_falsely_count_tx(self):
        # SendFrame returns false when LoRaMac accepted the request; this is
        # only queue acceptance, not proof of TTN or D1 delivery.
        lib_dir = Path(__file__).resolve().parents[2] / "libraries" / "Heltec_ESP32_Dev-Boards" / "src"
        header = (lib_dir / "LoRaWan_APP.h").read_text(encoding="utf-8")
        library = (lib_dir / "LoRaWan_APP.cpp").read_text(encoding="utf-8")
        self.assertIn("bool sendIfReady();", header)
        self.assertIn("bool LoRaWanClass::sendIfReady()", library)
        self.assertIn("if (!nextTx) return false;", library)
        self.assertIn("return !rejected;", library)
        send_case = self.src.split("case DEVICE_STATE_SEND:", 1)[1]
        self.assertLess(send_case.index("if (!LoRaWAN.sendIfReady())"),
                        send_case.index("++txRequestCount;"))
        self.assertLess(send_case.index("if (!LoRaWAN.sendIfReady())"),
                        send_case.index("movementPending = false;"))
        self.assertIn("TTN MAC BEZET/WEIGERT", self.src)
        self.assertIn("MAC_RETRY_GAP_MS = 3000UL", self.src)
        self.assertIn("DIAGNOSE BEWEGING -> MAC-AANVAARD", self.src)

    def test_two_daily_reports_independent_of_motion(self):
        # Contract: independent 12h clock must survive motion and follow-ups.
        self.assertIn("REPORT_12H = 12UL * 60UL * 60UL * 1000UL;", self.src)
        self.assertIn("now - lastPeriodicAt) >= REPORT_12H", self.src)
        self.assertIn("if (firstAccepted || (reason == 1 && periodicDue))", self.src)
        self.assertIn("LoRaWAN.cycle(untilDue);", self.src)
        self.assertNotIn("LoRaWAN.cycle(REPORT_12H);", self.src)
        self.assertIn("bool periodicDue = false, immediateSendRequested = false;", self.src)
        self.assertIn("samples[2]", self.src)
        self.assertIn('displayLine(2, "PERCENT: ONBEKEND");', self.src)
        self.assertNotIn("cachedBatteryPercent", self.src)

    def test_tft_only_after_join_and_rx_safety(self):
        self.assertIn("static const bool TFT_START_AFTER_JOIN = true;", self.src)
        self.assertIn("TFT_POST_JOIN_DELAY_MS = 15000UL", self.src)
        self.assertIn("void startTftOnce()", self.src)
        self.assertIn("tftJoinedAt = joinedNow ? millis() : 0;", self.src)
        self.assertIn("screenRequested && radioSafe && screenInitAllowed", self.src)
        self.assertIn("screenVisible && radioSafe", self.src)
        self.assertIn("uint32_t(millis() - lastSendAt) >= RADIO_BUSY_GAP", self.src)
        self.assertIn("TFT PAS NA JOIN geinitialiseerd", self.src)

    def test_screen_dark_by_default_and_ttn_downlink(self):
        for contract in (
            "SCREEN_BACKLIGHT_PIN = 21", "SCREEN_ON_MS = 30000UL",
            "SCREEN_DOWNLINK_PORT = 3", 'message->Buffer[0] != 0xD1',
            "message->Buffer[1] > 1", "pendingScreenCommand",
            "screenBacklight(false)", "pollDisplayButton();",
            "screenRequested && radioSafe && screenInitAllowed",
        ):
            self.assertIn(contract, self.src)
        for page in ("RM TRACKER / 1-4", "GPS / LOCATIE 2-4",
                     "TTN / ONLINE 3-4", "BAT / SENSOR 4-4"):
            self.assertIn(page, self.src)

    def test_dec14_gps_uart_order_and_tft_ab_switch(self):
        self.assertIn("static const bool GPS_DIAG_TFT_OFF = false;", self.src)
        self.assertLess(self.src.index("Serial1.begin(115200,SERIAL_8N1,GPS_RX,GPS_TX);"),
                        self.src.index("display.st7735_init();"))
        self.assertIn("screenVisible && radioSafe", self.src)
        self.assertRegex(self.src, r"digitalWrite\(\s*GPS_POWER\s*,\s*HIGH\s*\);")
        self.assertNotRegex(self.src, r"digitalWrite\(\s*GPS_POWER\s*,\s*LOW\s*\);")
        self.assertIn("CHECKSUM_OK=%lu CHECKSUM_FOUT=%lu", self.src)

    def test_gps_checksum_diagnostics_available(self):
        """NMEA bytes alone do not prove valid GPS data; checksum counters diagnose UART."""
        self.assertIn("gps.passedChecksum()", self.src)
        self.assertIn("gps.failedChecksum()", self.src)
        self.assertIn("gps.sentencesWithFix()", self.src)


if __name__ == "__main__":
    unittest.main()
