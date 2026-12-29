"""Supplier emails: the Alerts switches, address lookup fallback and send outcomes."""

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

import supplier_mail as sm  # noqa: E402

RECORD = {
    "supplier": "Sri Electricals", "po": "PO-101", "poDate": "2026-11-02", "invoice": "INV-9",
    "invoiceDate": "2026-11-20", "code": "VP-001", "desc": "Cooling Fan", "make": "Delta",
    "qtyRecv": 10, "rejectedQty": 2, "rejectionDate": "2026-12-29", "reason": "Bent blades",
    "attachments": [],
}
ON = {"rejection_enabled": True, "rating_enabled": False, "cc": ["qa@vector.in"]}


class SettingsTests(unittest.TestCase):
    def test_clean_settings(self):
        cleaned = sm.clean_settings({"rejection_enabled": 1, "cc": [" QA@Vector.in ", "qa@vector.in", ""]})
        self.assertEqual(cleaned, {"rejection_enabled": True, "rating_enabled": False, "cc": ["qa@vector.in"]})

    def test_bad_cc_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "not a valid email"):
            sm.clean_settings({"cc": ["qa@"]})

    def test_form_tick_box(self):
        self.assertTrue(sm.wants_mail({}))
        self.assertFalse(sm.wants_mail({"notifySupplier": False}))


class NotifyTests(unittest.TestCase):
    def setUp(self):
        for name, value in (("_attachments", ([], [])),):
            patcher = patch.object(sm, name, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_switched_off_in_alerts(self):
        with patch.object(sm, "load_settings", return_value={**ON, "rejection_enabled": False}), \
                patch.object(sm, "send_html_email") as send:
            result = sm.notify_supplier("rejection", RECORD, "sales@sri.in")
        self.assertEqual(result["mailStatus"], "disabled")
        send.assert_not_called()

    def test_unticked_in_the_form(self):
        with patch.object(sm, "send_html_email") as send:
            self.assertEqual(sm.notify_supplier("rejection", RECORD, send=False)["mailStatus"], "not_requested")
        send.assert_not_called()

    def test_sends_to_found_address_with_cc(self):
        with patch.object(sm, "load_settings", return_value=ON), \
                patch.object(sm, "find_supplier_email", return_value=("sales@sri.in", "po")), \
                patch.object(sm, "send_html_email") as send:
            result = sm.notify_supplier("rejection", RECORD)
        self.assertEqual((result["mailStatus"], result["mailTo"]), ("sent", "sales@sri.in"))
        recipients, subject = send.call_args[0][0], send.call_args[0][1]
        self.assertEqual(recipients, ["sales@sri.in", "qa@vector.in"])
        self.assertIn("Cooling Fan", subject)

    def test_form_address_wins(self):
        with patch.object(sm, "load_settings", return_value=ON), \
                patch.object(sm, "find_supplier_email") as lookup, \
                patch.object(sm, "send_html_email"):
            result = sm.notify_supplier("rejection", RECORD, "Other@Sri.in")
        self.assertEqual(result["mailTo"], "other@sri.in")
        lookup.assert_not_called()

    def test_no_address(self):
        with patch.object(sm, "load_settings", return_value=ON), \
                patch.object(sm, "find_supplier_email", return_value=("", "")), \
                patch.object(sm, "send_html_email") as send:
            self.assertEqual(sm.notify_supplier("rejection", RECORD)["mailStatus"], "no_email")
        send.assert_not_called()

    def test_send_failure_is_reported_not_raised(self):
        with patch.object(sm, "load_settings", return_value=ON), \
                patch.object(sm, "send_html_email", side_effect=RuntimeError("SMTP down")):
            result = sm.notify_supplier("rejection", RECORD, "sales@sri.in")
        self.assertEqual(result["mailStatus"], "failed")
        self.assertIn("SMTP down", sm.mail_message(result))

    def test_rating_has_its_own_switch(self):
        with patch.object(sm, "load_settings", return_value=ON), patch.object(sm, "send_html_email") as send:
            self.assertEqual(sm.notify_supplier("rating", RECORD, "sales@sri.in")["mailStatus"], "disabled")
        send.assert_not_called()

    def test_rating_email(self):
        subject, html, text = sm.build_rating_email({"supplier": "Sri Electricals", "po": "PO-101", "rating": 4, "remarks": "On time"})
        self.assertEqual(subject, "Supplier rating for PO PO-101 - 4/5")
        self.assertIn("★★★★☆", html)
        self.assertIn("Rating: 4 / 5 - Very good", text)

    def test_testing_reports_are_never_mailed(self):
        self.assertNotIn("failed_test", sm.KINDS)

    def test_email_escapes_record_text(self):
        _, html, text = sm.build_rejection_email({**RECORD, "reason": "<script>x</script>"})
        self.assertNotIn("<script>", html)
        self.assertIn("Bent blades", sm.build_rejection_email(RECORD)[2])

    def test_rejection_email_leaves_out_the_item_code(self):
        subject, html, text = sm.build_rejection_email(RECORD)
        for part in (subject, html, text):
            self.assertNotIn("VP-001", part)
            self.assertNotIn("Item Code", part)



class _Doc:
    def __init__(self, data):
        self._data = data

    def to_dict(self):
        return dict(self._data)


class _Query:
    def __init__(self, docs):
        self._docs = docs

    def limit(self, _n):
        return self

    def stream(self):
        return iter(self._docs)


class _Collection:
    """Answers where(field == value) from a list of dicts."""

    def __init__(self, rows):
        self._rows = rows

    def where(self, filter=None):
        field, value = filter.field_path, filter.value
        return _Query([_Doc(r) for r in self._rows if r.get(field) == value])


class _Db:
    def __init__(self, collections):
        self._collections = collections

    def collection(self, name):
        return _Collection(self._collections.get(name, []))


class LookupTests(unittest.TestCase):
    def lookup(self, collections, supplier, po=""):
        with patch.object(sm, "db", _Db(collections)):
            return sm.find_supplier_email(supplier, po)

    def test_this_pos_email_comes_first(self):
        found = self.lookup({
            "po_details": [{"po": "PO-1", "supplier": "Sri Electricals", "supplierEmail": "po@sri.in"}],
            "suppliers": [{"normalizedName": "sri electricals", "supplierEmail": "saved@sri.in"}],
        }, "Sri Electricals", "PO-1")
        self.assertEqual(found, ("po@sri.in", "po"))

    def test_supplier_only_uses_saved_contact(self):
        found = self.lookup({
            "suppliers": [{"normalizedName": "sri electricals", "supplierEmail": "saved@sri.in"}],
        }, "SRI Electricals")
        self.assertEqual(found, ("saved@sri.in", "supplier"))

    def test_falls_back_to_another_po_of_the_supplier(self):
        found = self.lookup({
            "po_details": [
                {"po": "PO-7", "supplier": "Sri Electricals", "supplierEmail": ""},
                {"po": "PO-8", "supplier": "Sri Electricals", "supplierEmail": "old@sri.in"},
            ],
            "suppliers": [{"normalizedName": "sri electricals"}],
        }, "Sri Electricals", "PO-9")
        self.assertEqual(found, ("old@sri.in", "supplier_po"))

    def test_nothing_found(self):
        self.assertEqual(self.lookup({}, "New Supplier"), ("", ""))


if __name__ == "__main__":
    unittest.main()
