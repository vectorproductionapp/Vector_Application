"""Calibration: validity status, form validation and duplicate serials."""

import os
import sys
import unittest
from datetime import date
from unittest.mock import patch

_BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

os.environ.setdefault("JWT_SECRET", "unit-test-secret-not-a-real-production-secret")

from tests import fakes  # noqa: E402

fakes.install()

import calibration as cal  # noqa: E402

TODAY = date(2026, 12, 28)
REPORT = {"name": "cal.pdf", "type": "application/pdf",
          "url": "https://firebasestorage.googleapis.com/v0/b/x/o/calibration-reports%2Fa.pdf?alt=media&token=t",
          "path": "calibration-reports/a.pdf"}


class StatusTests(unittest.TestCase):
    def test_expired_expiring_valid(self):
        self.assertEqual(cal.calibration_status("2026-12-27", TODAY), ("Expired", -1))
        self.assertEqual(cal.calibration_status("2026-12-28", TODAY), ("Expiring Soon", 0))
        self.assertEqual(cal.calibration_status("2027-01-27", TODAY), ("Expiring Soon", 30))
        self.assertEqual(cal.calibration_status("2027-01-28", TODAY), ("Valid", 31))

    def test_missing_date_counts_as_expired(self):
        self.assertEqual(cal.calibration_status("", TODAY), ("Expired", None))


class ValidationTests(unittest.TestCase):
    DETAILS = {"deviceName": "Multimeter", "make": "Fluke", "model": "87V", "serialNo": "FL-001"}

    def test_details_required(self):
        for field, label in cal.REQUIRED_DETAILS.items():
            with self.subTest(field=field):
                with self.assertRaisesRegex(ValueError, label):
                    cal._clean_details({**self.DETAILS, field: " "})

    def test_calibration_needs_dates_in_order_and_a_report(self):
        good = {"validFrom": "2026-12-01", "validTo": "2027-11-30", "attachments": [REPORT]}
        self.assertEqual(cal._clean_calibration(good)["validTo"], "2027-11-30")
        with self.assertRaisesRegex(ValueError, "cannot be before"):
            cal._clean_calibration({**good, "validTo": "2026-11-30"})
        with self.assertRaisesRegex(ValueError, "calibration report"):
            cal._clean_calibration({**good, "attachments": []})
        with self.assertRaisesRegex(ValueError, "Validity From is required"):
            cal._clean_calibration({**good, "validFrom": ""})

    def test_duplicate_serial_rejected(self):
        class Doc:
            id = "d1"

            def to_dict(self):
                return {"serialNo": "fl-001"}

        class Devices:
            def stream(self):
                return [Doc()]

        with patch.object(cal, "devices_collection", Devices()):
            with self.assertRaisesRegex(ValueError, "already exists"):
                cal._check_unique_serial("FL-001")
            cal._check_unique_serial("FL-001", exclude_id="d1")  # editing itself is fine

    def test_only_this_features_files_are_deletable(self):
        self.assertEqual(cal._own_files([REPORT, {"path": "po-attachments/x.pdf"}]), [REPORT])


if __name__ == "__main__":
    unittest.main()
