"""Raw Materials Testing Reports: form validation against the phase's POs."""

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

import rm_testing  # noqa: E402

INVOICE_OPTIONS = [{
    "invoice": "INV-1",
    "date": "2026-11-10",
    "pos": [{"po": "PO-101", "date": "2026-11-02", "supplier": "Sri Electricals"}],
    "items": [{"code": "ITM-074", "desc": "LED strip", "make": "Osram", "po": "PO-101",
               "poDate": "2026-11-02", "supplier": "Sri Electricals", "poQty": 40,
               "qtyInv": 40, "qtyRecv": 38}],
}]

FILE = {"name": "report.pdf", "type": "application/pdf",
        "url": "https://firebasestorage.googleapis.com/v0/b/x/o/rm-test-reports%2Fa.pdf?alt=media&token=t",
        "path": "rm-test-reports/a.pdf"}

VALID = {
    "modelId": "m1", "phaseId": "p1", "modelName": "VE-PC-G1", "phaseName": "Phase 4",
    "invoice": "inv-1", "supplier": "Typed Supplier", "code": "itm-074",
    "testDate": "2026-12-01", "result": "Pass", "remarks": "", "attachments": [FILE],
    # Sent by a tampered browser: must be replaced by the PO's own values.
    "desc": "WRONG", "qty": 999, "poDate": "1999-01-01", "po": "PO-999",
}


class CleanPayloadTests(unittest.TestCase):
    def setUp(self):
        patcher = patch.object(rm_testing, "invoice_options", return_value=INVOICE_OPTIONS)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_po_details_come_from_the_invoice_not_the_browser(self):
        record = rm_testing._clean_payload(dict(VALID))
        self.assertEqual(record["invoice"], "INV-1")
        self.assertEqual(record["invoiceDate"], "2026-11-10")
        self.assertEqual(record["qtyRecv"], 38)
        self.assertEqual(record["po"], "PO-101")
        self.assertEqual(record["code"], "ITM-074")
        self.assertEqual(record["poDate"], "2026-11-02")
        self.assertEqual(record["desc"], "LED strip")
        self.assertEqual(record["qty"], 40)
        self.assertEqual(record["make"], "Osram")

    def test_supplier_can_be_typed_in(self):
        self.assertEqual(rm_testing._clean_payload(dict(VALID))["supplier"], "Typed Supplier")

    def test_required_fields(self):
        cases = {"invoice": "Invoice No", "supplier": "Supplier Name", "code": "Item Code",
                 "testDate": "Test Date", "result": "Pass or Fail"}
        for field, message in cases.items():
            with self.subTest(field=field):
                with self.assertRaisesRegex(ValueError, message):
                    rm_testing._clean_payload({**VALID, field: ""})

    def test_report_file_required(self):
        with self.assertRaisesRegex(ValueError, "Upload the testing report"):
            rm_testing._clean_payload({**VALID, "attachments": []})

    def test_invoice_must_be_on_the_phase(self):
        with self.assertRaisesRegex(ValueError, "not on this phase"):
            rm_testing._clean_payload({**VALID, "invoice": "INV-999"})

    def test_item_must_be_on_the_invoice(self):
        with self.assertRaisesRegex(ValueError, "not on invoice"):
            rm_testing._clean_payload({**VALID, "code": "ITM-000"})

    def test_bad_result_rejected(self):
        with self.assertRaisesRegex(ValueError, "Pass or Fail"):
            rm_testing._clean_payload({**VALID, "result": "Maybe"})


class OwnFilesTests(unittest.TestCase):
    def test_only_files_in_this_features_folder_are_deletable(self):
        entries = [FILE, {"name": "po.pdf", "path": "po-attachments/b.pdf"}, {"name": "x"}]
        self.assertEqual(rm_testing._own_files(entries), [FILE])


if __name__ == "__main__":
    unittest.main()
