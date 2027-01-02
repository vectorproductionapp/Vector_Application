"""Emails to suppliers: material rejections and supplier ratings.

Raw-material testing reports are kept internal and never mailed.

The Alerts page decides whether they go out at all (one switch per kind, plus
optional CC addresses for an internal copy). The supplier's address is found
automatically: the PO line's supplier email (PO Details > Supplier Details),
else the supplier's saved contact. The forms show that address, may correct it,
and may untick "send email" for one record.

A mail problem never undoes the save: the result is returned and kept on the
record (mailStatus / mailTo / mailSentAt / mailError).
"""

import base64
import re
from datetime import datetime, timezone

from flask import Blueprint, jsonify, request
from google.cloud.firestore_v1.base_query import FieldFilter

from auth_utils import roles_required
from daily_report import BRAND_RED, EMAIL_PATTERN, _esc, email_logo_src
from firebase_config import bucket, db
from mailer import send_html_email

supplier_mail_bp = Blueprint("supplier_mail", __name__)

SETTINGS_REF = db.collection("system_settings").document("supplier_mail_alert")
DEFAULT_SETTINGS = {"rejection_enabled": False, "rating_enabled": False, "cc": []}
ALERT_ROLES = ("admin", "coadmin")
FORM_ROLES = ("admin", "coadmin", "production_incharge")
MAX_CC = 10

# Files attached to a supplier email (larger sets are named, not attached).
MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024
_DATA_URL = re.compile(r"^data:([\w.+-]+/[\w.+-]+);base64,(.+)$", re.DOTALL)

KINDS = {
    "rejection": "rejection_enabled",
    "rating": "rating_enabled",
}


def _text(value):
    return "" if value is None else str(value).strip()


# ---------------------------------------------------------------------------
# Settings (Alerts page)
# ---------------------------------------------------------------------------

def load_settings():
    snapshot = SETTINGS_REF.get()
    stored = (snapshot.to_dict() or {}) if snapshot.exists else {}
    return {
        "rejection_enabled": bool(stored.get("rejection_enabled", False)),
        "rating_enabled": bool(stored.get("rating_enabled", False)),
        "cc": [c for c in stored.get("cc") or [] if isinstance(c, str)],
    }


def clean_settings(data):
    cc = []
    for raw in data.get("cc") or []:
        address = _text(raw).lower()
        if not address:
            continue
        if not EMAIL_PATTERN.match(address):
            raise ValueError(f"{address} is not a valid email address")
        if address not in cc:
            cc.append(address)
    if len(cc) > MAX_CC:
        raise ValueError(f"At most {MAX_CC} CC addresses")
    return {
        "rejection_enabled": bool(data.get("rejection_enabled")),
        "rating_enabled": bool(data.get("rating_enabled")),
        "cc": cc,
    }


@supplier_mail_bp.route("/alerts/supplier-mail/settings", methods=["GET"])
@roles_required(*ALERT_ROLES)
def get_settings():
    try:
        return jsonify({"success": True, "settings": load_settings()}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to load supplier email settings: {exc}"}), 500


@supplier_mail_bp.route("/alerts/supplier-mail/settings", methods=["PUT"])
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
        return jsonify({"success": True, "message": "Supplier email settings saved", "settings": settings}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to save supplier email settings: {exc}"}), 500


# ---------------------------------------------------------------------------
# Supplier address lookup (forms)
# ---------------------------------------------------------------------------

def find_supplier_email(supplier, po=""):
    """(email, source): this PO's supplier email, else the supplier's saved
    contact, else the email on any other PO of the same supplier."""
    supplier_key = _text(supplier).casefold()
    po = _text(po)
    if po:
        for doc in db.collection("po_details").where(filter=FieldFilter("po", "==", po)).stream():
            data = doc.to_dict() or {}
            email = _text(data.get("supplierEmail"))
            if email and (not supplier_key or _text(data.get("supplier")).casefold() == supplier_key):
                return email, "po"
    if supplier_key:
        query = db.collection("suppliers").where(filter=FieldFilter("normalizedName", "==", supplier_key)).limit(1)
        for doc in query.stream():
            email = _text((doc.to_dict() or {}).get("supplierEmail"))
            if email:
                return email, "supplier"
        # Any PO saved under this exact supplier name.
        name = _text(supplier)
        for doc in db.collection("po_details").where(filter=FieldFilter("supplier", "==", name)).stream():
            email = _text((doc.to_dict() or {}).get("supplierEmail"))
            if email:
                return email, "supplier_po"
    return "", ""


@supplier_mail_bp.route("/supplier-email", methods=["GET"])
@roles_required(*FORM_ROLES)
def get_supplier_email():
    """The address a supplier email would go to, and whether such emails are on."""
    try:
        email, source = find_supplier_email(request.args.get("supplier"), request.args.get("po"))
        settings = load_settings()
        return jsonify({
            "success": True,
            "email": email,
            "source": source,
            "rejectionEnabled": settings["rejection_enabled"],
            "ratingEnabled": settings["rating_enabled"],
        }), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to look up the supplier email: {exc}"}), 500


# ---------------------------------------------------------------------------
# Sending
# ---------------------------------------------------------------------------

def _file_bytes(entry):
    data = _text(entry.get("data"))
    if data:
        match = _DATA_URL.match(data)
        return base64.b64decode(match.group(2)) if match else None
    path = _text(entry.get("path"))
    return bucket.blob(path).download_as_bytes() if path else None


def _attachments(entries):
    """(attached [(name, bytes, mime)], names left out)."""
    attached, skipped, total = [], [], 0
    for entry in entries or []:
        name = _text(entry.get("name")) or "attachment"
        try:
            content = _file_bytes(entry)
        except Exception:
            content = None
        if not content or total + len(content) > MAX_ATTACHMENT_BYTES:
            skipped.append(name)
            continue
        total += len(content)
        attached.append((name, content, _text(entry.get("type")) or "application/octet-stream"))
    return attached, skipped


def _rows_html(rows):
    cells = "".join(
        f'<tr><td style="padding:8px 12px;border:1px solid #e6e3dc;background:#faf8f3;font-weight:700;width:38%;">{_esc(label)}</td>'
        f'<td style="padding:8px 12px;border:1px solid #e6e3dc;">{_esc(value) if value not in (None, "") else "-"}</td></tr>'
        for label, value in rows
    )
    return f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px;color:#1f1f1f;">{cells}</table>'


def _email_html(title, intro, rows, note):
    return f"""<!doctype html>
<html><body style="margin:0;padding:0;background:#f5f4f1;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f4f1;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="640" cellpadding="0" cellspacing="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;">
  <tr><td style="padding:20px 24px;border-bottom:3px solid {BRAND_RED};font-family:Arial,Helvetica,sans-serif;">
    <img src="{_esc(email_logo_src())}" alt="Vector" width="60" height="64" style="display:block;width:60px;height:64px;margin-bottom:10px;border:0;">
    <div style="font-size:20px;font-weight:700;color:#1f1f1f;">{_esc(title)}</div>
  </td></tr>
  <tr><td style="padding:20px 24px 8px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#1f1f1f;">
    <p style="margin:0 0 14px;">{_esc(intro)}</p>
    {_rows_html(rows)}
    <p style="margin:16px 0 0;color:#6b6b6b;">{_esc(note)}</p>
  </td></tr>
  <tr><td style="padding:14px 24px 22px;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#6b6b6b;">
    This is a system-generated email from Vector Production. Please reply to this email or contact our purchase team.
  </td></tr>
</table>
</td></tr></table>
</body></html>"""


def build_rejection_email(record):
    subject = f"Material rejection - {record.get('desc') or 'material'} - Invoice {record.get('invoice')}"
    rows = [
        ("Supplier", record.get("supplier")),
        ("PO No / Date", f"{record.get('po') or '-'} / {record.get('poDate') or '-'}"),
        ("Invoice No / Date", f"{record.get('invoice') or '-'} / {record.get('invoiceDate') or '-'}"),
        ("Description", record.get("desc")),
        ("Make", record.get("make")),
        ("Qty Received", record.get("qtyRecv") or record.get("qtyInv")),
        ("Rejected Qty", record.get("rejectedQty")),
        ("Rejection Date", record.get("rejectionDate")),
        ("Reason for Rejection", record.get("reason")),
    ]
    intro = f"Dear {record.get('supplier') or 'Supplier'}, the following material supplied by you has been rejected at our incoming inspection."
    note = "Please arrange replacement or credit for the rejected quantity. Supporting photos / documents are attached where available."
    return subject, _email_html("Material Rejection Notice", intro, rows, note), _text_body(intro, rows, note)


# Same words as the stars in the Supplier Rating form.
RATING_WORDS = {1: "Poor", 2: "Fair", 3: "Good", 4: "Very good", 5: "Excellent"}


def build_rating_email(record):
    try:
        stars = max(0, min(5, int(round(float(record.get("rating") or 0)))))
    except (TypeError, ValueError):
        stars = 0
    score = f"{stars} / 5 - {RATING_WORDS.get(stars, '')}".rstrip(" -")
    several = "," in str(record.get("po") or "")
    subject = f"Supplier rating for PO{'s' if several else ''} {record.get('po')} - {stars}/5"
    rows = [
        ("Supplier", record.get("supplier")),
        ("PO No", record.get("po")),
        ("PO Date", record.get("poDate")),
        ("Rating", f"{'★' * stars}{'☆' * (5 - stars)}  {score}"),
        ("Remarks", record.get("remarks")),
    ]
    intro = (
        f"Dear {record.get('supplier') or 'Supplier'}, thank you for your supply against the POs below. Here is our rating of your performance on them."
        if several
        else f"Dear {record.get('supplier') or 'Supplier'}, thank you for your supply against the PO below. Here is our rating of your performance on it."
    )
    note = "We share this feedback to keep improving quality and delivery together."
    text_rows = [(label, score if label == "Rating" else value) for label, value in rows]
    return subject, _email_html("Supplier Performance Rating", intro, rows, note), _text_body(intro, text_rows, note)


def _text_body(intro, rows, note):
    lines = [intro, ""] + [f"{label}: {value if value not in (None, '') else '-'}" for label, value in rows]
    return "\n".join(lines + ["", note, "", "This is a system-generated email from Vector Production."])


BUILDERS = {"rejection": build_rejection_email, "rating": build_rating_email}


def wants_mail(data):
    """Was "send email to supplier" left ticked in the form (default yes)?"""
    value = data.get("notifySupplier", True)
    return value not in (False, "false", "0", 0, None)


def notify_supplier(kind, record, requested_email="", send=True):
    """Send the supplier email when the Alerts switch allows it.

    Returns {mailStatus, mailTo, mailSentAt, mailError} to store on the record.
    """
    result = {"mailStatus": "", "mailTo": "", "mailSentAt": None, "mailError": ""}
    if not send:
        result["mailStatus"] = "not_requested"
        return result
    try:
        settings = load_settings()
    except Exception as exc:
        return {**result, "mailStatus": "failed", "mailError": f"Settings unavailable: {exc}"}
    if not settings.get(KINDS[kind]):
        return {**result, "mailStatus": "disabled"}

    email = _text(requested_email).lower()
    if email and not EMAIL_PATTERN.match(email):
        return {**result, "mailStatus": "failed", "mailError": f"{email} is not a valid email address"}
    if not email:
        try:
            email, _ = find_supplier_email(record.get("supplier"), record.get("po"))
        except Exception:
            email = ""
    if not email:
        return {**result, "mailStatus": "no_email"}

    try:
        subject, html_body, text_body = BUILDERS[kind](record)
        attached, skipped = _attachments(record.get("attachments"))
        if skipped:
            text_body += "\n\nNot attached (too large or unavailable): " + ", ".join(skipped)
        recipients = [email] + [c for c in settings.get("cc") or [] if c != email]
        send_html_email(recipients, subject, html_body, text_body, attachments=attached)
        return {**result, "mailStatus": "sent", "mailTo": email, "mailSentAt": datetime.now(timezone.utc)}
    except Exception as exc:
        return {**result, "mailStatus": "failed", "mailTo": email, "mailError": str(exc)[:300]}


MAIL_MESSAGES = {
    "sent": "Email sent to {to}.",
    "disabled": "Supplier email is switched off in Alerts, so no email was sent.",
    "no_email": "No email address was found for this supplier, so no email was sent.",
    "failed": "The email could not be sent: {error}",
    "not_requested": "",
}


def mail_message(result):
    template = MAIL_MESSAGES.get(result.get("mailStatus") or "", "")
    return template.format(to=result.get("mailTo", ""), error=result.get("mailError", ""))
