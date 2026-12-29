"""Calibration renewal reminders: who, when, and the once-a-day scheduled run."""

import os
import sys
import unittest
from datetime import date, datetime
from unittest.mock import patch

_BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

os.environ.setdefault("JWT_SECRET", "unit-test-secret-not-a-real-production-secret")

from tests import fakes  # noqa: E402

fakes.install()

import calibration_alerts as ca  # noqa: E402
import report_runs  # noqa: E402
from tests.test_report_runs import FakeSession, MemoryRunStore  # noqa: E402

report_runs.log.setLevel("WARNING")

TODAY = date(2026, 12, 29)
USERS = [
    {"name": "Asha", "email": "Asha@vector.in", "role": "coadmin"},
    {"name": "Ravi", "email": "ravi@vector.in", "role": "production_incharge"},
    {"name": "Boss", "email": "boss@vector.in", "role": "admin"},
    {"name": "Other admin", "email": "other@vector.in", "role": "admin"},
    {"name": "Op", "email": "op@vector.in", "role": "user"},
]


def device(dev_id, valid_to, **extra):
    return {"id": dev_id, "deviceName": dev_id, "serialNo": dev_id.upper(), "validTo": valid_to, **extra}


class WhenTests(unittest.TestCase):
    def test_one_month_before_keeps_the_day_or_clamps(self):
        self.assertEqual(ca.one_month_before(date(2027, 3, 15)), date(2027, 2, 15))
        self.assertEqual(ca.one_month_before(date(2027, 3, 31)), date(2027, 2, 28))
        self.assertEqual(ca.one_month_before(date(2027, 1, 10)), date(2026, 12, 10))

    def test_month_notice_on_the_day_one_month_before(self):
        month, daily = ca.reminders_for([device("a", "2027-01-29"), device("b", "2027-01-30")], TODAY)
        self.assertEqual([d["id"] for d in month], ["a"])  # b's month-before date is tomorrow
        self.assertEqual(daily, [])

    def test_month_notice_goes_once_per_valid_to(self):
        noticed = device("a", "2027-01-29", monthReminderFor="2027-01-29")
        self.assertEqual(ca.reminders_for([noticed], TODAY), ([], []))
        # Renewed to a new date: a new cycle (noticed flag was for the old date).
        renewed = device("a", "2027-01-20", monthReminderFor="2026-01-20")
        self.assertEqual([d["id"] for d in ca.reminders_for([renewed], TODAY)[0]], ["a"])

    def test_missed_month_day_is_still_noticed(self):
        # The month-before date passed while the server was off: notice anyway.
        self.assertEqual([d["id"] for d in ca.reminders_for([device("a", "2027-01-20")], TODAY)[0]], ["a"])

    def test_daily_in_last_10_days_and_after_expiry_until_renewed(self):
        devices = [device("in10", "2027-01-08"), device("in11", "2027-01-09"), device("today", "2026-12-29"),
                   device("late", "2026-12-01"), device("valid", "2027-06-01")]
        month, daily = ca.reminders_for(devices, TODAY)
        self.assertEqual([d["id"] for d in daily], ["late", "today", "in10"])
        self.assertEqual([d["id"] for d in month], ["in11"])

    def test_email_lists_both_groups(self):
        month, daily = ca.reminders_for([device("late", "2026-12-27"), device("soon", "2027-01-29")], TODAY)
        subject, html, text = ca.build_email(month, daily, TODAY)
        self.assertEqual(subject, "Calibration renewal reminder - 2 devices (1 expired)")
        self.assertIn("Expired 2 days ago", html)
        self.assertIn("Renewal due in one month", text)


class WhoTests(unittest.TestCase):
    def test_team_plus_ticked_admins(self):
        settings = {"admin_emails": ["boss@vector.in", "gone@vector.in"]}
        self.assertEqual(ca.recipients(settings, USERS), ["asha@vector.in", "ravi@vector.in", "boss@vector.in"])

    def test_only_admins_can_be_ticked(self):
        with self.assertRaisesRegex(ValueError, "not an admin"):
            ca.clean_settings({"admin_emails": ["ravi@vector.in"]}, USERS)
        cleaned = ca.clean_settings({"enabled": 1, "send_time": "08:30", "admin_emails": ["BOSS@vector.in"]}, USERS)
        self.assertEqual(cleaned, {"enabled": True, "send_time": "08:30", "send_days": [0, 1, 2, 3, 4, 5, 6], "admin_emails": ["boss@vector.in"], "extra_emails": []})

    def test_send_days(self):
        self.assertEqual(ca.clean_settings({"send_days": [5, "0", 0, 9, "x"]}, USERS)["send_days"], [0, 5])
        with self.assertRaisesRegex(ValueError, "at least one day"):
            ca.clean_settings({"send_days": []}, USERS)
        from datetime import date
        self.assertFalse(ca.is_send_day(date(2026, 12, 27), {"send_days": [0, 1, 2, 3, 4, 5]}))  # Sunday
        self.assertTrue(ca.is_send_day(date(2026, 12, 28), {"send_days": [0, 1, 2, 3, 4, 5]}))  # Monday

    def test_other_emails(self):
        cleaned = ca.clean_settings({"extra_emails": [" Lab@CalibCo.com ", "lab@calibco.com", ""]}, USERS)
        self.assertEqual(cleaned["extra_emails"], ["lab@calibco.com"])
        with self.assertRaisesRegex(ValueError, "not a valid email"):
            ca.clean_settings({"extra_emails": ["lab@"]}, USERS)
        # Added after the team and ticked admins, never twice.
        settings = {"admin_emails": ["boss@vector.in"], "extra_emails": ["lab@calibco.com", "ravi@vector.in"]}
        self.assertEqual(ca.recipients(settings, USERS),
                         ["asha@vector.in", "ravi@vector.in", "boss@vector.in", "lab@calibco.com"])

    def test_bad_time(self):
        with self.assertRaisesRegex(ValueError, "HH:MM"):
            ca.clean_settings({"send_time": "9am"}, USERS)


class ScheduledRunTests(unittest.TestCase):
    SETTINGS = {"enabled": True, "send_time": "09:00", "admin_emails": []}

    def run_at(self, hhmm, devices, store=None, session=None):
        store = store or MemoryRunStore()
        session = session or FakeSession()
        hour, minute = map(int, hhmm.split(":"))
        now = datetime(2026, 12, 29, hour, minute, tzinfo=report_runs.IST)
        with patch.object(ca, "load_settings", return_value=self.SETTINGS), \
                patch.object(ca, "_all_devices", return_value=devices), \
                patch.object(ca, "_users", return_value=USERS), \
                patch.object(ca, "mark_month_noticed") as noticed, \
                patch.object(ca, "STATE_REF"):
            result, failed = report_runs.run_report("calibration", now, {}, store, session)
        return result, failed, store, session, noticed

    def test_not_before_send_time(self):
        result, *_ = self.run_at("08:59", [device("late", "2026-12-01")])
        self.assertEqual(result["skippedReason"], "not yet time")

    def test_sends_once_a_day_and_remembers_month_notices(self):
        devices = [device("late", "2026-12-01"), device("soon", "2027-01-29")]
        result, failed, store, session, noticed = self.run_at("09:00", devices)
        self.assertTrue(result["sent"])
        self.assertFalse(failed)
        self.assertEqual(len(session.sent), 1)
        self.assertEqual([d["id"] for d in noticed.call_args[0][0]], ["soon"])
        # The next minute's run does not send again.
        result, *_ = self.run_at("09:01", devices, store=store, session=session)
        self.assertEqual((result["sent"], result["skippedReason"]), (False, "already sent"))
        self.assertEqual(len(session.sent), 1)

    def test_quiet_day_sends_nothing_and_is_not_rechecked(self):
        result, failed, store, session, _ = self.run_at("09:00", [device("valid", "2027-06-01")])
        self.assertEqual((result["sent"], result["skippedReason"], session.sent), (False, "no device due", []))
        result, *_ = self.run_at("09:05", [device("valid", "2027-06-01")], store=store)
        self.assertEqual(result["skippedReason"], "already sent")

    def test_switched_off(self):
        self.SETTINGS = {**self.SETTINGS, "enabled": False}
        result, *_ = self.run_at("10:00", [device("late", "2026-12-01")])
        self.assertEqual(result["skippedReason"], "disabled")


if __name__ == "__main__":
    unittest.main()
