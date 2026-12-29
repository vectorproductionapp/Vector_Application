"""Defective Units: the Defective Part dropdown lists each BOQ item once."""

import os
import sys
import unittest

_BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

os.environ.setdefault("JWT_SECRET", "unit-test-secret-not-a-real-production-secret")

from tests import fakes  # noqa: E402

fakes.install()

import defective  # noqa: E402


class DefectPartOptionsTests(unittest.TestCase):
    def test_one_entry_per_item_code_sorted_by_description(self):
        rows = [
            {"code": "VP-002", "desc": "Transformer", "make": "ABB"},
            {"code": "vp-002", "desc": "Transformer 2kVA", "make": ""},  # same code, other phase
            {"code": "VP-001", "desc": "Cooling Fan", "make": "Delta"},
            {"code": "", "desc": "Cable Gland"},
            {"code": "", "desc": "  "},
            {},
        ]
        self.assertEqual(defective.distinct_part_items(rows), [
            {"code": "", "desc": "Cable Gland", "make": ""},
            {"code": "VP-001", "desc": "Cooling Fan", "make": "Delta"},
            {"code": "VP-002", "desc": "Transformer", "make": "ABB"},
        ])


if __name__ == "__main__":
    unittest.main()
