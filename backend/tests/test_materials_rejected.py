"""Materials Rejected: supplier -> invoice -> PO chain and form validation."""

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

import materials_rejected as mr  # noqa: E402
import phase_invoices  # noqa: E402

PO_LINES = [
    {"modelId": "m1", "phaseId": "p1", "po": "PO-101", "code": "ITM-074", "supplier": "Sri Electricals",
     "date": "2026-11-02", "desc": "LED strip", "make": "Osram", "qty": 40},
    {"modelId": "m1", "phaseId": "p1", "po": "PO-102", "code": "ITM-080", "supplier": "Kumar Metals",
     "date": "2026-11-05", "desc": "Enclosure", "make": "KM", "qty": 10},
]
INVOICE_LINES = [
    {"modelId": "m1", "phaseId": "p1", "invoice": "INV-1", "date": "2026-11-10", "po": "PO-101",
     "code": "ITM-074", "desc": "LED strip", "qtyInv": 40, "qtyRecv": 38},
    {"modelId": "m1", "phaseId": "p1", "invoice": "INV-2", "date": "2026-11-12", "po": "PO-102",
     "code": "ITM-080", "desc": "Enclosure", "qtyInv": 10, "qtyRecv": 10},
    # Another model's invoice on a same-id phase must be ignored.
    {"modelId": "m2", "phaseId": "p1", "invoice": "INV-9", "po": "PO-101", "code": "ITM-074", "qtyInv": 5, "qtyRecv": 5},
]


VALID = {
    "modelId": "m1", "phaseId": "p1", "modelName": "VE-PC-G1", "phaseName": "Phase 4",
    "supplier": "sri electricals", "invoice": "inv-1", "code": "itm-074",
    "rejectedQty": 3, "rejectionDate": "2026-11-15", "reason": "Failed incoming inspection",
    # Sent by a tampered browser: must be replaced with Invoice / PO values.
    "po": "PO-101", "poDate": "1999-01-01", "desc": "WRONG",
}


class RejectionTests(unittest.TestCase):
    def setUp(self):
        patcher = patch.object(phase_invoices, "phase_po_lines", return_value=PO_LINES)
        patcher.start()
        self.addCleanup(patcher.stop)
        # phase_invoice_lines already drops other models' lines; mimic that.
        lines = [row for row in INVOICE_LINES if row["modelId"] == "m1"]
        patcher = patch.object(phase_invoices, "phase_invoice_lines", return_value=lines)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_options_group_invoices_by_po_supplier(self):
        options = mr._rejection_options("m1", "p1")
        self.assertEqual([s["name"] for s in options], ["Kumar Metals", "Sri Electricals"])
        sri = options[1]
        self.assertEqual([i["invoice"] for i in sri["invoices"]], ["INV-1"])
        inv = sri["invoices"][0]
        self.assertEqual(inv["pos"], [{"po": "PO-101", "date": "2026-11-02"}])
        self.assertEqual(inv["items"][0]["qtyRecv"], 38)
        self.assertEqual(inv["items"][0]["make"], "Osram")

    def test_valid_payload_takes_details_from_invoice_and_po(self):
        record = mr._clean_payload(dict(VALID))
        self.assertEqual(record["supplier"], "Sri Electricals")
        self.assertEqual(record["invoice"], "INV-1")
        self.assertEqual(record["invoiceDate"], "2026-11-10")
        self.assertEqual(record["po"], "PO-101")
        self.assertEqual(record["poDate"], "2026-11-02")
        self.assertEqual(record["desc"], "LED strip")
        self.assertEqual(record["rejectedQty"], 3)

    def test_reason_is_mandatory(self):
        for blank in ("", "   "):
            with self.subTest(reason=repr(blank)):
                with self.assertRaisesRegex(ValueError, "Reason for Rejection is required"):
                    mr._clean_payload({**VALID, "reason": blank})

    def test_required_fields(self):
        cases = {"supplier": "Supplier Name", "invoice": "Invoice No", "code": "Item Code",
                 "rejectionDate": "Rejection Date", "rejectedQty": "number"}
        for field, message in cases.items():
            with self.subTest(field=field):
                with self.assertRaisesRegex(ValueError, message):
                    mr._clean_payload({**VALID, field: ""})

    def test_invoice_must_belong_to_the_supplier(self):
        with self.assertRaisesRegex(ValueError, "is not from"):
            mr._clean_payload({**VALID, "invoice": "INV-2"})

    def test_rejected_qty_limits(self):
        with self.assertRaisesRegex(ValueError, "more than 0"):
            mr._clean_payload({**VALID, "rejectedQty": 0})
        with self.assertRaisesRegex(ValueError, "38 received"):
            mr._clean_payload({**VALID, "rejectedQty": 39})

    def test_other_models_invoices_are_ignored(self):
        with self.assertRaisesRegex(ValueError, "is not from"):
            mr._clean_payload({**VALID, "invoice": "INV-9"})


class OwnFilesTests(unittest.TestCase):
    def test_only_this_features_files_are_deletable(self):
        mine = {"path": "rejected-materials/a.jpg"}
        self.assertEqual(mr._own_files([mine, {"path": "rm-test-reports/b.pdf"}]), [mine])


if __name__ == "__main__":
    unittest.main()
