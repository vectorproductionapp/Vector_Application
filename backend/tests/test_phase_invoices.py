"""Invoice -> PO join shared by Testing Reports and Materials Rejected."""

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

import phase_invoices as pi  # noqa: E402

PO_LINES = [
    {"po": "PO-1", "code": "A", "supplier": "", "date": "2026-11-01", "make": "M1", "qty": 5},
    {"po": "PO-1", "code": "A", "supplier": "", "date": "2026-11-01", "make": "M1", "qty": 5},
    {"po": "PO-1", "code": "B", "supplier": "Acme", "date": "2026-11-01", "make": "M2", "qty": 3},
]
INVOICE_LINES = [
    {"invoice": "INV-1", "date": "2026-11-09", "po": "PO-1", "code": "A", "desc": "Part A", "qtyInv": 4, "qtyRecv": 4},
    {"invoice": "inv-1", "date": "", "po": "PO-1", "code": "A", "desc": "Part A", "qtyInv": 6, "qtyRecv": 5},
    {"invoice": "INV-2", "date": "2026-11-11", "po": "PO-404", "code": "Z", "desc": "Orphan", "qtyInv": 1, "qtyRecv": 1},
]


class InvoiceOptionsTests(unittest.TestCase):
    def setUp(self):
        for name, value in (("phase_po_lines", PO_LINES), ("phase_invoice_lines", INVOICE_LINES)):
            patcher = patch.object(pi, name, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_lines_of_one_invoice_are_merged_and_summed(self):
        inv = pi.invoice_options("m", "p")[0]
        self.assertEqual(inv["invoice"], "INV-1")
        self.assertEqual(inv["date"], "2026-11-09")
        self.assertEqual(len(inv["items"]), 1)
        item = inv["items"][0]
        self.assertEqual((item["qtyInv"], item["qtyRecv"], item["poQty"]), (10, 9, 10))

    def test_supplier_falls_back_to_the_po_header_then_unknown(self):
        options = {i["invoice"]: i for i in pi.invoice_options("m", "p")}
        self.assertEqual(options["INV-1"]["items"][0]["supplier"], "Acme")
        self.assertEqual(options["INV-1"]["pos"], [{"po": "PO-1", "date": "2026-11-01", "supplier": "Acme"}])
        self.assertEqual(options["INV-2"]["items"][0]["supplier"], pi.UNKNOWN_SUPPLIER)

    def test_find_invoice_item(self):
        inv, item = pi.find_invoice_item(pi.invoice_options("m", "p"), "inv-1", "a")
        self.assertEqual((inv["invoice"], item["code"]), ("INV-1", "A"))
        with self.assertRaisesRegex(ValueError, "not on this phase"):
            pi.find_invoice_item(pi.invoice_options("m", "p"), "INV-9", "A")
        with self.assertRaisesRegex(ValueError, "not on invoice"):
            pi.find_invoice_item(pi.invoice_options("m", "p"), "INV-1", "Q")


if __name__ == "__main__":
    unittest.main()
