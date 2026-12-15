"""Static firmware contract + actual payload decoder regression checks.

These checks do not compile/flash a Heltec; verify the USB response on hardware.
"""
import base64
import struct
import sys
import unittest
from pathlib import Path

HARDWARE = Path(__file__).resolve().parents[1]
FIRMWARE = HARDWARE / "sketch_nov10a" / "RM_GPS_TTN" / "RM_GPS_TTN.ino"
sys.path.insert(0, str(HARDWARE / "data"))
from rm_payload import decode_raw_rm_payload


class FirmwareContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.firmware = FIRMWARE.read_text(encoding="utf-8")

    def test_usb_announce_precedes_ttn_validation(self):
        setup = self.firmware.split("void setup() {", 1)[1].split(
            "// USB/Web Serial identiteitsverificatie", 1)[0]
        self.assertLess(setup.index('Serial.println("RM_HELTEC_READY fw=v2");'),
                        setup.index("readKey(TTN_DEV_EUI"))
        self.assertEqual(setup.count("while(true) { pollUsbDiscovery(); delay(10); }"), 2)
        self.assertIn('strcmp(cmd, "RM_IDENTIFY")', self.firmware)
        self.assertIn('Serial.println("RM_HELTEC_READY fw=v2");', self.firmware)

    def test_followup_does_not_claim_motion(self):
        self.assertIn("requestImmediateSend(movementPending ? 2 : 1);",
                      self.firmware)
        self.assertNotIn("requestImmediateSend(2);", self.firmware)
        # TTN reason=1 + motion=false must decode as a location update,
        # without an extra movement alarm.
        frame = struct.pack(">BBiiIHBB", 2, 1, 52_375_420, 5_249_810,
                            1797229200, 0, 7, 1)
        decoded = decode_raw_rm_payload(base64.b64encode(frame).decode(), 2)
        self.assertTrue(decoded["gps_valid"])
        self.assertFalse(decoded["motion"])
        self.assertEqual(decoded["event_type"], "periodiek")


if __name__ == "__main__":
    unittest.main()
