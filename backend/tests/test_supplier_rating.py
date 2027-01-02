"""Supplier Rating: supplier -> PO choices and form validation."""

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

import supplier_rating as sr  # noqa: E402

PO_LINES = [
    {"po": "PO-101", "supplier": "Sri Electricals", "date": "2026-11-02", "code": "A"},
    {"po": "PO-101", "supplier": "Sri Electricals", "date": "", "code": "B"},
    {"po": "PO-102", "supplier": "Kumar Metals", "date": "2026-11-05", "code": "C"},
    {"po": "PO-103", "supplier": "", "date": "2026-11-06", "code": "D"},
]

VALID = {"modelId": "m1", "phaseId": "p1", "supplier": "sri electricals", "po": "po-101", "rating": 4}


class _Doc:
    def __init__(self, doc_id, data):
        self.id = doc_id
        self._data = data

    def to_dict(self):
        return dict(self._data)


class SupplierRatingTests(unittest.TestCase):
    def setUp(self):
        patcher = patch.object(sr, "phase_po_lines", return_value=PO_LINES)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_options_list_each_suppliers_pos(self):
        options = sr.supplier_options("m1", "p1")
        self.assertEqual([s["name"] for s in options], ["Kumar Metals", "Sri Electricals"])
        self.assertEqual(options[1]["pos"], [{"po": "PO-101", "date": "2026-11-02"}])

    def test_valid_rating(self):
        record = sr._clean_payload(dict(VALID))
        self.assertEqual((record["supplier"], record["po"], record["poDate"], record["rating"]),
                         ("Sri Electricals", "PO-101", "2026-11-02", 4))

    def test_rating_must_be_1_to_5(self):
        for bad in (0, 6, "", None, "x"):
            with self.subTest(rating=bad):
                with self.assertRaisesRegex(ValueError, "Rating"):
                    sr._clean_payload({**VALID, "rating": bad})

    def test_po_must_belong_to_the_supplier(self):
        with self.assertRaisesRegex(ValueError, "not from Sri Electricals"):
            sr._clean_payload({**VALID, "po": "PO-102"})

    def test_po_is_rated_once(self):
        existing = [_Doc("r1", {"supplier": "Sri Electricals", "po": "PO-101"})]
        with self.assertRaisesRegex(ValueError, "already rated"):
            sr._clean_payload(dict(VALID), existing=existing)
        # Editing that same rating is fine.
        self.assertEqual(sr._clean_payload(dict(VALID), exclude_id="r1", existing=existing)["rating"], 4)


    def test_requested_pos_reads_the_list_or_the_single_po(self):
        self.assertEqual(sr._requested_pos({"pos": ["PO-101", "po-101", " ", "PO-104"]}), ["PO-101", "PO-104"])
        self.assertEqual(sr._requested_pos({"po": "PO-101"}), ["PO-101"])
        self.assertEqual(sr._requested_pos({}), [])


class WeeklyStockValueTests(unittest.TestCase):
    def test_remaining_qty_times_rate(self):
        import weekly_stock_report as w

        rows = w.with_stock_value([
            {"code": "ITM-1", "closing": 5, "rate": 2500},
            {"code": "ITM-2", "closing": -3, "rate": 10},
            {"code": "ITM-3", "closing": 7},
        ])
        self.assertEqual([r["closingValue"] for r in rows], [12500, 0, 0])


if __name__ == "__main__":
    unittest.main()
