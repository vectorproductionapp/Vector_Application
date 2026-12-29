"""PO supplier contact details: validation and the PO record."""

import os
import sys
import unittest

_BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

os.environ.setdefault("JWT_SECRET", "unit-test-secret-not-a-real-production-secret")

from tests import fakes  # noqa: E402

fakes.install()

import podetails  # noqa: E402
from supplier_contacts import clean_contact  # noqa: E402

LINE = {
    "phase": "Phase 1", "modelId": "m1", "phaseId": "p1", "po": "PO-1", "supplier": "Sri Electricals",
    "date": "2026-12-29", "code": "VP-001", "make": "ABB", "model": "X", "desc": "Fan",
    "qty": "2", "rate": "100", "gstRate": "18", "expectedDeliveryDate": "2027-01-10", "status": "Open",
}


class SupplierContactTests(unittest.TestCase):
    def test_contact_fields_are_cleaned(self):
        cleaned = clean_contact({
            "supplierContact": " Ravi ", "supplierEmail": "Sales@SriElec.in",
            "supplierPhone": "+91 98400-12345",
        })
        self.assertEqual(cleaned, {
            "supplierContact": "Ravi", "supplierEmail": "sales@srielec.in",
            "supplierPhone": "+91 98400-12345",
        })

    def test_all_contact_fields_are_optional(self):
        self.assertEqual(set(clean_contact({}).values()), {""})

    def test_bad_values_are_rejected(self):
        for field, value, message in (
            ("supplierEmail", "sales@", "Email"),
            ("supplierPhone", "12345", "7 to 15 digits"),
            ("supplierPhone", "call me", "7 to 15 digits"),
        ):
            with self.subTest(field=field, value=value):
                with self.assertRaisesRegex(ValueError, message):
                    clean_contact({field: value})

    def test_put_only_touches_sent_fields(self):
        self.assertEqual(clean_contact({"supplierPhone": "9840012345"}, only_present=True), {"supplierPhone": "9840012345"})

    def test_po_line_keeps_the_contact(self):
        record = podetails._validated_record({**LINE, "supplierEmail": "a@b.co", "supplierPhone": "9840012345"})
        self.assertEqual((record["supplierEmail"], record["supplierPhone"], record["supplierContact"]),
                         ("a@b.co", "9840012345", ""))


if __name__ == "__main__":
    unittest.main()
