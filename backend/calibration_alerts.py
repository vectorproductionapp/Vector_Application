"""Calibration renewal reminders for the internal team.

Who
    Every co-admin and production incharge (from `users`), plus the admins
    ticked on the Alerts page, plus any other addresses typed there (e.g. an
    external calibration lab or a shared inbox). One email a day lists
    everything due.

When (per device, from its current Valid To date)
    One month before    one "renewal due in a month" notice (calendar month:
                        Valid To 15 Mar -> notice on 15 Feb). Remembered on the
                        device as `monthReminderFor = validTo`, so it goes once.
    Last 10 days        a reminder every day, and on after the expiry date,
                        until the device is renewed.
    Renewing moves Valid To, so the daily reminders stop and the next
    one-month notice is for the new date.

The run is the scheduled report run (report_runs.py, report "calibration"),
so it is sent at most once a day at the configured time.
"""

import calendar
import os
import re
from datetime import date, datetime, timezone

from flask import Blueprint, jsonify, request

from auth_utils import roles_required
from calibration import IST, devices_collection
from daily_report import BRAND_RED, _esc, email_logo_src
from firebase_config import db, users_collection
from mailer import send_html_email

calibration_alerts_bp = Blueprint("calibration_alerts", __name__)

SETTINGS_REF = db.collection("system_settings").document("calibration_alert")
STATE_REF = db.collection("system_settings").document("calibration_alert_state")
ALL_DAYS = [0, 1, 2, 3, 4, 5, 6]  # Monday = 0, as date.weekday()
DEFAULT_SETTINGS = {"enabled": False, "send_time": "09:00", "send_days": ALL_DAYS, "admin_emails": [], "extra_emails": []}
MAX_EXTRA_EMAILS = 20
ALERT_ROLES = ("admin", "coadmin")
TEAM_ROLES = ("coadmin", "production_incharge")
DAILY_FROM_DAYS = 10

_TIME = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
_EMAIL = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")


def _text(value):
    return "" if value is None else str(value).strip()


# ---------------------------------------------------------------------------
# Which devices are due
# ---------------------------------------------------------------------------

def one_month_before(day):
    """Same day of the previous month (31 Mar -> 28/29 Feb)."""
    year, month = (day.year, day.month - 1) if day.month > 1 else (day.year - 1, 12)
    return date(year, month, min(day.day, calendar.monthrange(year, month)[1]))


def reminders_for(devices, today):
    """(month_notices, daily) for `devices` (dicts with id, validTo, ...) on `today`.

    daily: Valid To within DAILY_FROM_DAYS days, or already past.
    month: past the one-month-before date, outside the daily window, and not
           yet noticed for this Valid To.
    """
    month, daily = [], []
    for device in devices:
        try:
            valid_to = date.fromisoformat(_text(device.get("validTo"))[:10])
        except ValueError:
            continue
        days_left = (valid_to - today).days
        item = {**device, "daysLeft": days_left}
        if days_left <= DAILY_FROM_DAYS:
            daily.append(item)
        elif today >= one_month_before(valid_to) and _text(device.get("monthReminderFor")) != valid_to.isoformat():
            month.append(item)
    daily.sort(key=lambda d: d["daysLeft"])
    month.sort(key=lambda d: d["daysLeft"])
    return month, daily


def _all_devices():
    return [{"id": doc.id, **(doc.to_dict() or {})} for doc in devices_collection.stream()]


# ---------------------------------------------------------------------------
# Settings and recipients
# ---------------------------------------------------------------------------

def _days(raw):
    """Valid weekday numbers (0 Monday … 6 Sunday), sorted, no repeats."""
    days = set()
    for value in raw if isinstance(raw, list) else []:
        try:
            day = int(value)
        except (TypeError, ValueError):
            continue
        if 0 <= day <= 6:
            days.add(day)
    return sorted(days)


def is_send_day(day, settings):
    return day.weekday() in (settings.get("send_days") or ALL_DAYS)


def load_settings():
    snapshot = SETTINGS_REF.get()
    stored = (snapshot.to_dict() or {}) if snapshot.exists else {}
    send_time = _text(stored.get("send_time")) or DEFAULT_SETTINGS["send_time"]
    return {
        "enabled": bool(stored.get("enabled", False)),
        "send_time": send_time if _TIME.match(send_time) else DEFAULT_SETTINGS["send_time"],
        "send_days": _days(stored.get("send_days", ALL_DAYS)) or list(ALL_DAYS),
        "admin_emails": [e for e in stored.get("admin_emails") or [] if isinstance(e, str)],
        "extra_emails": [e for e in stored.get("extra_emails") or [] if isinstance(e, str)],
    }


def _users():
    return [doc.to_dict() or {} for doc in users_collection.stream()]


def admin_choices(users=None):
    users = _users() if users is None else users
    rows = [
        {"name": _text(u.get("name")), "email": _text(u.get("email")).lower()}
        for u in users if u.get("role") == "admin" and _text(u.get("email"))
    ]
    return sorted(rows, key=lambda r: (r["name"] or r["email"]).casefold())


def team_members(users=None):
    users = _users() if users is None else users
    rows = [
        {"name": _text(u.get("name")), "email": _text(u.get("email")).lower(), "role": u.get("role")}
        for u in users if u.get("role") in TEAM_ROLES and _text(u.get("email"))
    ]
    return sorted(rows, key=lambda r: (r["role"], (r["name"] or r["email"]).casefold()))


def recipients(settings, users=None):
    """Co-admins and production incharges, the ticked admins (still admins) and the other emails."""
    users = _users() if users is None else users
    admins = {a["email"] for a in admin_choices(users)}
    chosen = [e for e in settings.get("admin_emails") or [] if e in admins]
    extra = [e for e in settings.get("extra_emails") or [] if _EMAIL.match(e)]
    return list(dict.fromkeys([m["email"] for m in team_members(users)] + chosen + extra))


def clean_settings(data, users=None):
    send_time = _text(data.get("send_time")) or DEFAULT_SETTINGS["send_time"]
    if not _TIME.match(send_time):
        raise ValueError("Send time must be HH:MM")
    admins = {a["email"] for a in admin_choices(users)}
    chosen = []
    for raw in data.get("admin_emails") or []:
        email = _text(raw).lower()
        if not email:
            continue
        if not _EMAIL.match(email) or email not in admins:
            raise ValueError(f"{email} is not an admin user")
        if email not in chosen:
            chosen.append(email)
    extra = []
    for raw in data.get("extra_emails") or []:
        email = _text(raw).lower()
        if not email:
            continue
        if not _EMAIL.match(email):
            raise ValueError(f"{email} is not a valid email address")
        if email not in extra:
            extra.append(email)
    if len(extra) > MAX_EXTRA_EMAILS:
        raise ValueError(f"At most {MAX_EXTRA_EMAILS} other emails")
    send_days = _days(data.get("send_days", ALL_DAYS))
    if not send_days:
        raise ValueError("Pick at least one day of the week")
    return {"enabled": bool(data.get("enabled")), "send_time": send_time, "send_days": send_days,
            "admin_emails": chosen, "extra_emails": extra}


# ---------------------------------------------------------------------------
# The email
# ---------------------------------------------------------------------------

def _when(days_left):
    if days_left < 0:
        return f"Expired {-days_left} day{'' if days_left == -1 else 's'} ago"
    if days_left == 0:
        return "Expires today"
    return f"{days_left} day{'' if days_left == 1 else 's'} left"


def _fmt(day_text):
    try:
        return date.fromisoformat(_text(day_text)[:10]).strftime("%d-%m-%Y")
    except ValueError:
        return _text(day_text) or "-"


def _table(devices, colour):
    head = "".join(
        f'<th align="left" style="padding:8px 10px;background:#faf8f3;border:1px solid #e6e3dc;font-size:12px;">{h}</th>'
        for h in ("Device", "Make / Model", "S.No", "Valid To", "Status")
    )
    body = "".join(
        "<tr>"
        f'<td style="padding:8px 10px;border:1px solid #e6e3dc;font-weight:700;">{_esc(d.get("deviceName"))}</td>'
        f'<td style="padding:8px 10px;border:1px solid #e6e3dc;">{_esc(" ".join(filter(None, [_text(d.get("make")), _text(d.get("model"))])) or "-")}</td>'
        f'<td style="padding:8px 10px;border:1px solid #e6e3dc;">{_esc(d.get("serialNo"))}</td>'
        f'<td style="padding:8px 10px;border:1px solid #e6e3dc;">{_esc(_fmt(d.get("validTo")))}</td>'
        f'<td style="padding:8px 10px;border:1px solid #e6e3dc;color:{colour};font-weight:700;">{_esc(_when(d["daysLeft"]))}</td>'
        "</tr>"
        for d in devices
    )
    return (
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" '
        f'style="border-collapse:collapse;font-size:13px;color:#1f1f1f;"><tr>{head}</tr>{body}</table>'
    )


def build_email(month, daily, today):
    count = len(month) + len(daily)
    overdue = sum(1 for d in daily if d["daysLeft"] < 0)
    subject = f"Calibration renewal reminder - {count} device{'' if count == 1 else 's'}"
    if overdue:
        subject += f" ({overdue} expired)"
    app_url = os.getenv("APP_FRONTEND_URL", "https://production.vector-power.com").rstrip("/")

    sections, lines = [], []
    if daily:
        sections.append(
            '<div style="font-size:16px;font-weight:700;color:#1f1f1f;margin:4px 0 8px;">Renew now - within 10 days or expired</div>'
            '<p style="margin:0 0 10px;color:#6b6b6b;font-size:13px;">This reminder repeats every day until the device is renewed.</p>'
            + _table(daily, BRAND_RED)
        )
        lines += ["Renew now - within 10 days or expired:"] + [
            f"  {d.get('deviceName')} (S.No {d.get('serialNo')}) - valid to {_fmt(d.get('validTo'))} - {_when(d['daysLeft'])}" for d in daily
        ] + [""]
    if month:
        sections.append(
            '<div style="font-size:16px;font-weight:700;color:#1f1f1f;margin:18px 0 8px;">Renewal due in one month</div>'
            '<p style="margin:0 0 10px;color:#6b6b6b;font-size:13px;">Plan the calibration now. Daily reminders start 10 days before expiry.</p>'
            + _table(month, "#b45309")
        )
        lines += ["Renewal due in one month:"] + [
            f"  {d.get('deviceName')} (S.No {d.get('serialNo')}) - valid to {_fmt(d.get('validTo'))} - {_when(d['daysLeft'])}" for d in month
        ] + [""]

    html = f"""<!doctype html>
<html><body style="margin:0;padding:0;background:#f5f4f1;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f4f1;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="680" cellpadding="0" cellspacing="0" style="max-width:680px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;">
  <tr><td style="padding:20px 24px;border-bottom:3px solid {BRAND_RED};font-family:Arial,Helvetica,sans-serif;">
    <img src="{_esc(email_logo_src())}" alt="Vector" width="60" height="64" style="display:block;width:60px;height:64px;margin-bottom:10px;border:0;">
    <div style="font-size:20px;font-weight:700;color:#1f1f1f;">Calibration renewal reminder</div>
    <div style="font-size:13px;color:#6b6b6b;margin-top:4px;">{_esc(today.strftime('%d %b %Y'))}</div>
  </td></tr>
  <tr><td style="padding:18px 24px 6px;font-family:Arial,Helvetica,sans-serif;">{''.join(sections)}</td></tr>
  <tr><td align="center" style="padding:22px 24px 24px;font-family:Arial,Helvetica,sans-serif;">
    <a href="{_esc(app_url)}/calibration"
       style="display:inline-block;background:{BRAND_RED};color:#ffffff;text-decoration:none;font-size:15px;font-weight:700;padding:13px 30px;border-radius:8px;">
      Open Calibration
    </a>
    <p style="margin:10px 0 0;font-size:13px;line-height:1.6;color:#6b6b6b;">
      Upload the new report with Renew to stop these reminders. This is a system-generated email from Vector Production.
    </p>
  </td></tr>
</table>
</td></tr></table>
</body></html>"""
    text = "\n".join([f"Calibration renewal reminder - {today.strftime('%d %b %Y')}", ""] + lines + [
        f"Open Calibration: {app_url}/calibration",
        "Upload the new report with Renew to stop these reminders.",
    ])
    return subject, html, text


def mark_month_noticed(devices):
    """Remember the one-month notice per device and Valid To, so it is sent once."""
    if not devices:
        return
    batch = db.batch()
    for d in devices:
        batch.update(devices_collection.document(d["id"]), {"monthReminderFor": _text(d.get("validTo"))[:10]})
    batch.commit()


# ---------------------------------------------------------------------------
# Alerts page API
# ---------------------------------------------------------------------------

def _iso(value):
    return value.isoformat() if hasattr(value, "isoformat") else value


def _payload(settings):
    users = _users()
    month, daily = reminders_for(_all_devices(), datetime.now(IST).date())
    state = STATE_REF.get()
    state = (state.to_dict() or {}) if state.exists else {}
    return {
        "settings": settings,
        "admins": admin_choices(users),
        "team": team_members(users),
        "recipients": recipients(settings, users),
        "dueToday": {"month": len(month), "daily": len(daily)},
        "status": {
            "lastSentAt": _iso(state.get("last_sent_at")),
            "lastStatus": state.get("last_status", ""),
            "lastError": state.get("last_error", ""),
        },
    }


@calibration_alerts_bp.route("/alerts/calibration/settings", methods=["GET"])
@roles_required(*ALERT_ROLES)
def get_settings():
    try:
        return jsonify({"success": True, **_payload(load_settings())}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to load calibration reminder settings: {exc}"}), 500


@calibration_alerts_bp.route("/alerts/calibration/settings", methods=["PUT"])
@roles_required(*ALERT_ROLES)
def save_settings():
    try:
        settings = clean_settings(request.get_json(silent=True) or {})
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc)}), 400
    try:
        SETTINGS_REF.set({
            **settings,
            "updatedAt": datetime.now(timezone.utc),
            "updatedBy": (getattr(request, "user", None) or {}).get("email", ""),
        }, merge=True)
        return jsonify({"success": True, "message": "Calibration reminder settings saved", **_payload(settings)}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to save calibration reminder settings: {exc}"}), 500


@calibration_alerts_bp.route("/alerts/calibration/send-test", methods=["POST"])
@roles_required(*ALERT_ROLES)
def send_test():
    """Today's reminder to the signed-in user only. Does not count as a send."""
    to = _text((getattr(request, "user", None) or {}).get("email")).lower()
    if not _EMAIL.match(to):
        return jsonify({"success": False, "message": "Your account has no email address"}), 400
    try:
        today = datetime.now(IST).date()
        month, daily = reminders_for(_all_devices(), today)
        if not month and not daily:
            return jsonify({"success": False, "message": "No device needs a reminder today, so there is nothing to send."}), 400
        subject, html, text = build_email(month, daily, today)
        send_html_email([to], f"[Test] {subject}", html, text)
        return jsonify({"success": True, "message": f"Test email sent to {to}"}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Could not send the email: {exc}"}), 502
