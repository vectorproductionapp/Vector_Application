"""Activity log: what gets recorded, how it reads, and that secrets never do."""

import os
import sys
import unittest
from datetime import datetime, timezone

_BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

os.environ.setdefault("JWT_SECRET", "unit-test-secret-not-a-real-production-secret")

from tests import fakes  # noqa: E402

fakes.install()

from flask import Flask, jsonify, request  # noqa: E402

import activity_log as al  # noqa: E402

NOW = datetime(2026, 12, 29, 6, 30, tzinfo=timezone.utc)
ADMIN = {"email": "Boss@Vector.in", "name": "Boss", "role": "admin"}


class EntryTests(unittest.TestCase):
    def setUp(self):
        self.app = Flask(__name__)

    def entry(self, method, path, body=None, response=None, status=200, user=ADMIN, headers=None):
        with self.app.test_request_context(path, method=method, json=body,
                                           headers={"X-Forwarded-For": "10.1.2.3, 10.0.0.1", **(headers or {})}):
            if user:
                request.user = user
            resp = jsonify(response or {"success": True})
            resp.status_code = status
            return al.build_entry(resp, now=NOW)

    def test_create_with_label_and_record_id(self):
        e = self.entry("POST", "/po-details", {"poNumber": "4521", "supplier": "Acme", "attachments": [{"x": 1}]},
                       {"success": True, "id": "abc123xyz"}, status=201)
        self.assertEqual((e["action"], e["module"], e["recordId"]), ("create", "PO Details", "abc123xyz"))
        self.assertEqual(e["summary"], "Created PO Details · PO 4521")
        self.assertEqual(e["details"], {"poNumber": "4521", "supplier": "Acme"})
        self.assertEqual(e["actor"], {"email": "boss@vector.in", "name": "Boss", "role": "admin"})
        self.assertNotIn("ip", e)
        self.assertNotIn("userAgent", e)
        self.assertEqual(e["expireAt"].year, 2027)

    def test_actions_and_modules_from_paths(self):
        cases = [
            ("PUT", "/calibration/dev12345", "update", "Calibration"),
            ("POST", "/calibration/dev12345/renew", "renew", "Calibration"),
            ("DELETE", "/models/m1/phases/p1/boq/b1", "delete", "BOQ"),
            ("POST", "/models/m1/phases", "create", "Phases"),
            ("PUT", "/models/m1", "update", "Models"),
            ("PATCH", "/admin/users/u1/account", "update", "User Management"),
            ("POST", "/documents/zip", "export", "Documents Center"),
        ]
        for method, path, action, module in cases:
            e = self.entry(method, path)
            self.assertEqual((e["action"], e["module"]), (action, module), path)
        self.assertEqual(self.entry("DELETE", "/calibration/dev12345")["recordId"], "dev12345")

    def test_form_data_saves_are_described(self):
        with self.app.test_request_context("/defects/d1234567", method="PUT",
                                           data={"serial": "SN-9", "model": "VE-PC-6", "keepAttachments": "[]"}):
            request.user = ADMIN
            e = al.build_entry(jsonify({"success": True}), now=NOW)
        self.assertEqual(e["summary"], "Updated Defective Units · S.No SN-9")
        self.assertEqual(e["details"]["serial"], "SN-9")

    def test_bulk_delete_counts(self):
        e = self.entry("POST", "/supplier-ratings/bulk-delete", {"ids": ["a", "b", "c"]})
        self.assertEqual((e["action"], e["summary"]), ("bulk_delete", "Deleted 3 Supplier Rating records"))

    def test_logins_never_store_the_password(self):
        ok = self.entry("POST", "/login", {"email": "Ravi@Vector.in", "password": "hunter2"},
                        {"success": True, "name": "Ravi", "role": "coadmin", "token": "jwt"}, user=None)
        self.assertEqual((ok["action"], ok["actor"]["email"], ok["actor"]["role"]), ("login", "ravi@vector.in", "coadmin"))
        bad = self.entry("POST", "/admin/login", {"email": "x@y.in", "password": "nope"}, status=401, user=None)
        self.assertEqual(bad["action"], "login_failed")
        for e in (ok, bad):
            self.assertNotIn("hunter2", str(e))
            self.assertNotIn("nope", str(e))
            self.assertEqual(e["details"], {})

    def test_sign_in_steps_name_the_person(self):
        import two_step_login as tsl
        challenge = tsl.issue_challenge("u1", "ravi@vector.in", "password")
        bad_code = self.entry("POST", "/auth/mfa/verify", {"code": "000000"}, status=401, user=None,
                              headers={"Authorization": f"Bearer {challenge}"})
        self.assertEqual((bad_code["action"], bad_code["actor"]["email"]), ("login_failed", "ravi@vector.in"))
        self.assertNotIn("000000", str(bad_code))
        good = self.entry("POST", "/auth/mfa/verify", {"code": "123456"},
                          {"success": True, "name": "Ravi", "role": "user", "email": "ravi@vector.in", "token": "t"},
                          user=None, headers={"Authorization": f"Bearer {challenge}"})
        self.assertEqual((good["actor"]["email"], good["actor"]["name"]), ("ravi@vector.in", "Ravi"))
        forged = self.entry("POST", "/auth/mfa/verify", {"code": "1"}, status=401, user=None,
                            headers={"Authorization": "Bearer not-a-real-token"})
        self.assertIsNone(forged)  # nobody to name: not stored at all

    def test_first_admin_setup_names_the_person(self):
        e = self.entry("POST", "/signup", {"name": "Boss", "email": "Boss@Vector.in", "password": "secret-1"},
                       status=201, user=None)
        self.assertEqual(e["actor"], {"email": "boss@vector.in", "name": "Boss", "role": "admin"})
        self.assertNotIn("secret-1", str(e))

    def test_secret_fields_are_dropped(self):
        e = self.entry("POST", "/admin/create-user",
                       {"email": "n@v.in", "password": "p", "newPassword": "q", "apiToken": "t", "name": "N"})
        self.assertEqual(e["details"], {"email": "n@v.in", "name": "N"})

    def test_what_is_skipped(self):
        self.assertIsNone(self.entry("GET", "/po-details"))
        self.assertIsNone(self.entry("POST", "/auth/mfa/setup", user=None))
        self.assertIsNone(self.entry("POST", "/po-details", status=400))
        self.assertIsNone(self.entry("POST", "/po-details/attachments/upload"))
        self.assertIsNone(self.entry("POST", "/realtime/token"))
        self.assertIsNone(self.entry("POST", "/internal/reports/run"))
        self.assertEqual(self.entry("DELETE", "/calibration/x1234567", status=403)["action"], "denied")

    def test_supplier_mail_outcome_is_kept(self):
        e = self.entry("POST", "/rejected-materials", {"supplier": "Acme"},
                       {"success": True, "record": {"id": "r1abcdef", "mailStatus": "sent"}}, status=201)
        self.assertEqual((e["details"]["supplierMail"], e["recordId"]), ("sent", "r1abcdef"))


class ReadTests(unittest.TestCase):
    def entry(self, **over):
        base = al.serialize("id1", {
            "at": NOW, "actor": {"email": "ravi@vector.in", "name": "Ravi", "role": "coadmin"},
            "action": "create", "module": "Invoices", "summary": "Created Invoices · Invoice INV-9",
            "details": {"invoiceNumber": "INV-9"},
        })
        base.update(over)
        return base

    def test_filters(self):
        e = self.entry()
        self.assertTrue(al.matches(e, actor="ravi@vector.in", module="Invoices", action="create", text="inv-9"))
        self.assertFalse(al.matches(e, actor="boss@vector.in"))
        self.assertFalse(al.matches(e, module="Calibration"))
        self.assertFalse(al.matches(e, text="nothing"))
        self.assertTrue(al.matches(self.entry(action="bulk_delete"), action="delete"))

    def test_today_stats(self):
        entries = [self.entry(), self.entry(action="delete"), self.entry(action="login"),
                   self.entry(action="login_failed", actor={"email": "x@y.in", "name": "", "role": ""})]
        entries += [self.entry(action="update"), self.entry(action="email")]
        stats = al.today_stats(entries)
        self.assertEqual(stats, {"total": 6, "created": 1, "updated": 1, "deletes": 1, "logins": 1,
                                 "failedLogins": 1, "other": 1, "activeUsers": 1})
        parts = ("created", "updated", "deletes", "logins", "failedLogins", "other")
        self.assertEqual(sum(stats[k] for k in parts), stats["total"])

    def test_day_start_is_ist_midnight(self):
        self.assertEqual(al._day_start("2026-12-29"), datetime(2026, 12, 28, 18, 30, tzinfo=timezone.utc))


if __name__ == "__main__":
    unittest.main()
