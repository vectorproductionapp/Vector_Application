"""Standby Stocks: form validation, status, and which serials may be lent out."""

import os
import sys
import unittest
from unittest.mock import patch

_BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

os.environ.setdefault("JWT_SECRET", "unit-test-secret-not-a-real-production-secret")

from tests import fakes  # noqa: E402

fakes.install()

import standby  # noqa: E402

IN_STOCK = [
    {"id": "a1", "modelId": "m1", "model": "VE-PC-G1", "phaseId": "p4", "phase": "Phase 4",
     "serial": "2611CHA360", "stockStatus": "In Stock"},
    {"id": "a2", "modelId": "m1", "model": "VE-PC-G1", "phaseId": "p4", "phase": "Phase 4",
     "serial": "2611CHA361", "stockStatus": "In Stock"},
    {"id": "a3", "modelId": "m1", "model": "VE-PC-G1", "phaseId": "p3", "phase": "Phase 3",
     "serial": "2611CHA100", "stockStatus": "In Stock"},
]

VALID = {
    "customer": "Acme Ltd",
    "location": "Chennai",
    "modelId": "m1",
    "phaseId": "p4",
    "serial": "2611CHA360",
    "deliveryDate": "2026-12-01",
    "expectedReturnDate": "2026-12-20",
    "actualReturnDate": "",
}


class StatusTests(unittest.TestCase):
    def test_returned_when_actual_date_set(self):
        self.assertEqual(standby._status({"actualReturnDate": "2026-12-10", "expectedReturnDate": "2026-12-01"}, "2026-12-28"), "Returned")

    def test_overdue_after_expected_date(self):
        self.assertEqual(standby._status({"expectedReturnDate": "2026-12-20"}, "2026-12-21"), "Overdue")

    def test_on_standby_until_expected_date(self):
        self.assertEqual(standby._status({"expectedReturnDate": "2026-12-20"}, "2026-12-20"), "On Standby")


class PayloadTests(unittest.TestCase):
    def setUp(self):
        patcher = patch.object(standby, "_available_units", return_value=(IN_STOCK, ""))
        self.available = patcher.start()
        self.addCleanup(patcher.stop)

    def test_valid_payload_fills_model_from_unit(self):
        record = standby._clean_payload(dict(VALID))
        self.assertEqual(record["model"], "VE-PC-G1")
        self.assertEqual(record["category"], "power_conditioner")
        self.assertEqual(record["actualReturnDate"], "")

    def test_required_fields(self):
        for field, message in (("customer", "Customer Name"), ("location", "Location"),
                               ("serial", "Serial Number"), ("deliveryDate", "Date of Delivery"),
                               ("expectedReturnDate", "Expected Date of Return")):
            with self.subTest(field=field):
                with self.assertRaisesRegex(ValueError, message):
                    standby._clean_payload({**VALID, field: ""})

    def test_expected_before_delivery_rejected(self):
        with self.assertRaisesRegex(ValueError, "cannot be before"):
            standby._clean_payload({**VALID, "expectedReturnDate": "2026-11-30"})

    def test_actual_before_delivery_rejected(self):
        with self.assertRaisesRegex(ValueError, "cannot be before"):
            standby._clean_payload({**VALID, "actualReturnDate": "2026-11-30"})

    def test_bad_date_rejected(self):
        with self.assertRaisesRegex(ValueError, "valid date"):
            standby._clean_payload({**VALID, "deliveryDate": "2026-13-01"})

    def test_unavailable_serial_rejected(self):
        with self.assertRaisesRegex(ValueError, "not available"):
            standby._clean_payload({**VALID, "serial": "NOT-IN-STOCK"})

    def test_edit_keeps_own_serial_even_if_not_in_stock_list(self):
        self.available.return_value = ([], "2611CHA999")
        record = standby._clean_payload({**VALID, "serial": "2611CHA999", "model": "VE-PC-G1"}, exclude_id="rec1")
        self.assertEqual(record["serial"], "2611CHA999")

    def test_multiple_serials_make_one_record_each(self):
        data = {**VALID, "serial": "", "serials": ["2611CHA360", "2611cha361"]}
        records = standby._clean_payloads(data)
        self.assertEqual([r["serial"] for r in records], ["2611CHA360", "2611CHA361"])
        self.assertTrue(all(r["customer"] == "Acme Ltd" and r["deliveryDate"] == "2026-12-01" for r in records))

    def test_duplicate_serial_rejected(self):
        with self.assertRaisesRegex(ValueError, "more than once"):
            standby._clean_payloads({**VALID, "serials": ["2611CHA360", "2611cha360"]})

    def test_any_unavailable_serial_rejects_the_whole_save(self):
        with self.assertRaisesRegex(ValueError, "NOT-IN-STOCK"):
            standby._clean_payloads({**VALID, "serials": ["2611CHA360", "NOT-IN-STOCK"]})

    def test_edit_takes_exactly_one_serial(self):
        with self.assertRaisesRegex(ValueError, "exactly one"):
            standby._clean_payloads({**VALID, "serials": ["2611CHA360", "2611CHA361"]}, exclude_id="rec1")

    def test_empty_serial_list_rejected(self):
        with self.assertRaisesRegex(ValueError, "Serial Number is required"):
            standby._clean_payloads({**VALID, "serial": "", "serials": []})

    def test_model_and_phase_are_stored(self):
        record = standby._clean_payload(dict(VALID))
        self.assertEqual((record["modelId"], record["phaseId"], record["phase"]), ("m1", "p4", "Phase 4"))

    def test_model_and_phase_required(self):
        for field, message in (("modelId", "Model is required"), ("phaseId", "Phase is required")):
            with self.subTest(field=field):
                with self.assertRaisesRegex(ValueError, message):
                    standby._clean_payload({**VALID, field: ""})

    def test_serial_from_another_phase_rejected(self):
        with self.assertRaisesRegex(ValueError, "not from the selected Model and Phase: 2611CHA100"):
            standby._clean_payloads({**VALID, "serials": ["2611CHA360", "2611CHA100"]})

    def test_unknown_category_rejected(self):
        with self.assertRaisesRegex(ValueError, "category"):
            standby._clean_payload({**VALID, "category": "something_else"})


if __name__ == "__main__":
    unittest.main()
