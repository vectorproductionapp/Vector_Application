"""Activity log: who did what in the app, and when (admin-only Activity tab).

What is recorded
    Every successful create / update / delete (any POST, PUT, PATCH or DELETE
    that the app answers below 400), sign-ins (successful and failed),
    password changes and resets, attempts refused for lack of permission,
    and the scheduled report and reminder emails.

    One document per event in `activity_log`:
        at          when (UTC)
        actor       {email, name, role}; "System" for scheduled emails
        action      create, update, delete, bulk_delete, renew, login,
                    login_failed, password_change, password_reset, denied,
                    export, email
        module      the app area, e.g. "PO Details", "Calibration"
        summary     one readable line, e.g. "Created PO Details · PO 4521"
        recordId    the record changed, when known
        details     the submitted fields (scalars only, at most 25). Never
                    passwords, tokens or file contents.
        method, path, status   (for troubleshooting; not shown on the page)
        expireAt    one year later, for a Firestore TTL policy to delete old
                    entries (optional; see the note at the end of this file)

    Logging never fails a user's request: a write error is logged and
    swallowed.

Reading
    GET /activity          newest first, filtered by date range, user,
                           module, action and free text; ?page=&limit=
                           (10 a page by default) with the total count
    GET /activity/options  users, modules and actions for the filters
    GET /activity/stats    today's counts for the summary cards
    All admin only.
"""

import logging
import re
from datetime import date, datetime, time, timedelta, timezone

from flask import Blueprint, jsonify, request

from auth_utils import roles_required
from calibration import IST
from firebase_config import db, users_collection

log = logging.getLogger("vector.activity")

activity_bp = Blueprint("activity", __name__)
activity_collection = db.collection("activity_log")

RETENTION_DAYS = 365
MAX_DETAIL_FIELDS = 25
MAX_TEXT = 200
PAGE_DEFAULT = 10
PAGE_MAX = 100
# Filters other than the date run in Python; never read more than this many
# entries for one page.
SCAN_LIMIT = 5000

WRITE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}

# Requests that are not user activity: live-update tokens, the scheduler's
# minute tick (its sent emails are logged separately), and file uploads that
# only stage files for the save that follows.
SKIP_PREFIXES = ("/realtime", "/internal", "/health", "/auth/microsoft", "/login/check-email",
                 "/auth/mfa/setup")  # /auth/mfa/setup only fetches the QR code
SKIP_SUFFIXES = ("/attachments/upload",)

# Step 1 (password) and step 2 (authenticator code) of the sign-in.  A step 1
# that passes only asks for the code, so the sign-in is logged at step 2.
LOGIN_PATHS = ("/login", "/admin/login", "/auth/mfa/verify")

# Request path -> module.  First match wins; /models is split further below.
MODULES_BY_PREFIX = (
    ("/admin/login", "Sign-in"),
    ("/admin", "User Management"),
    ("/login", "Sign-in"),
    ("/auth", "Sign-in"),
    ("/signup", "Sign-in"),
    ("/account", "Account"),
    ("/forgot-password", "Account"),
    ("/po-details", "PO Details"),
    ("/invoices", "Invoices"),
    ("/assembly", "Daily Production"),
    ("/production-users", "Daily Production"),
    ("/sales", "Sale Register"),
    ("/defect", "Defective Units"),
    ("/stock-register", "Stock Register"),
    ("/standby", "Standby Stocks"),
    ("/rm-test-reports", "Raw Materials Testing"),
    ("/rejected-materials", "Materials Rejected"),
    ("/supplier-ratings", "Supplier Rating"),
    ("/supplier-email", "Supplier Mail"),
    ("/calibration", "Calibration"),
    ("/alerts", "Alerts"),
    ("/documents", "Documents Center"),
    ("/item-codes", "Models"),
    ("/suppliers", "Models"),
    ("/boq", "BOQ"),
)
MODULES = sorted({label for _, label in MODULES_BY_PREFIX} | {"Models", "Phases", "BOQ", "Reports & Reminders"})

ACTIONS = {
    "create": "Created",
    "update": "Updated",
    "delete": "Deleted",
    "bulk_delete": "Deleted",
    "renew": "Renewed",
    "login": "Signed in",
    "login_failed": "Failed sign-in",
    "password_change": "Changed password",
    "password_reset": "Password reset",
    "denied": "Permission denied",
    "export": "Exported",
    "email": "Email sent",
}

# Fields that name the record, in order of preference, for the summary line.
LABEL_FIELDS = (
    ("poNumber", "PO"), ("po", "PO"), ("poNo", "PO"),
    ("invoiceNumber", "Invoice"), ("invoiceNo", "Invoice"), ("invoice", "Invoice"),
    ("serialNumber", "S.No"), ("serialNo", "S.No"), ("serial", "S.No"),
    ("deviceName", ""), ("modelName", "Model"), ("model", "Model"),
    ("phaseName", "Phase"), ("phase", "Phase"),
    ("itemCode", "Item"), ("code", "Item"),
    ("supplier", "Supplier"), ("supplierName", "Supplier"),
    ("customerName", "Customer"), ("customer", "Customer"),
    ("name", ""), ("email", ""),
)
_SECRET_KEY = re.compile(r"pass(word)?|token|secret|otp|hash|authorization|credential", re.I)
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ID_SEGMENT = re.compile(r"^[A-Za-z0-9_-]{6,}$")
_PATH_WORDS = {"bulk-delete", "renew", "history", "account", "generate", "purge-orphans", "qc-failures",
               "phases", "boq", "settings", "send-test", "zip", "users", "create-user", "attachments"}


# ---------------------------------------------------------------------------
# Building one entry
# ---------------------------------------------------------------------------

def module_for_path(path):
    clean = (path or "").rstrip("/")
    if clean == "/models" or clean.startswith("/models/"):
        if "/boq" in clean:
            return "BOQ"
        if "/phases" in clean:
            return "Phases"
        return "Models"
    for prefix, label in MODULES_BY_PREFIX:
        if clean.startswith(prefix):
            return label
    return "Other"


def action_for(method, path, status):
    clean = (path or "").rstrip("/")
    if clean in LOGIN_PATHS:
        return "login" if status < 400 else "login_failed"
    if status == 403:
        return "denied"
    if clean.startswith("/account/change-password"):
        return "password_change"
    if clean.startswith("/forgot-password"):
        return "password_reset"
    if clean.endswith("/bulk-delete"):
        return "bulk_delete"
    if clean.endswith("/renew"):
        return "renew"
    if clean.startswith("/documents/zip"):
        return "export"
    if method == "DELETE":
        return "delete"
    if method == "POST":
        return "create"
    return "update"


def should_log(method, path, status):
    """Successful writes, sign-ins (either outcome) and refused attempts."""
    if method not in WRITE_METHODS:
        return False
    clean = (path or "").rstrip("/")
    if clean.startswith(SKIP_PREFIXES) or clean.endswith(SKIP_SUFFIXES):
        return False
    if clean in LOGIN_PATHS:
        return status in (200, 401)
    return status < 400 or status == 403


def _scalar(value):
    if isinstance(value, bool) or isinstance(value, (int, float)):
        return value
    if isinstance(value, str):
        text = value.strip()
        return text[:MAX_TEXT] if text else None
    return None


def clean_details(body):
    """The submitted fields worth showing: scalars, no secrets, no files.

    A list of ids (bulk delete) becomes its count.
    """
    if not isinstance(body, dict):
        return {}
    details = {}
    for key, value in body.items():
        if len(details) >= MAX_DETAIL_FIELDS:
            break
        if not isinstance(key, str) or _SECRET_KEY.search(key):
            continue
        if key == "ids" and isinstance(value, list):
            details["selected"] = len(value)
            continue
        scalar = _scalar(value)
        if scalar is not None and scalar != "":
            details[key] = scalar
    return details


def _find_label(*sources):
    for key, prefix in LABEL_FIELDS:
        for source in sources:
            if not isinstance(source, dict):
                continue
            value = _scalar(source.get(key))
            if value not in (None, "") and not isinstance(value, bool):
                return f"{prefix} {value}".strip() if prefix else str(value)
    return ""


def _nested(response_json):
    """Top-level dicts inside the response (e.g. {"device": {...}})."""
    if not isinstance(response_json, dict):
        return []
    return [v for v in response_json.values() if isinstance(v, dict)]


def record_id_for(path, response_json):
    if isinstance(response_json, dict):
        for source in [response_json, *_nested(response_json)]:
            for key in ("id", "recordId", "docId"):
                value = source.get(key)
                if isinstance(value, str) and value:
                    return value[:MAX_TEXT]
    for segment in reversed((path or "").strip("/").split("/")[1:]):
        if segment not in _PATH_WORDS and _ID_SEGMENT.match(segment):
            return segment[:MAX_TEXT]
    return ""


def summary_for(action, module, label, details):
    verb = ACTIONS.get(action, action.title())
    if action == "login":
        return "Signed in"
    if action == "login_failed":
        return "Failed sign-in attempt"
    if action in ("password_change", "password_reset", "denied"):
        return f"{verb} · {module}" if action == "denied" else verb
    if action == "bulk_delete":
        count = details.get("selected")
        return f"{verb} {count} {module} record{'' if count == 1 else 's'}" if count else f"{verb} {module} records"
    text = f"{verb} {module}"
    return f"{text} · {label}" if label else text


def _challenge_email():
    """Who is at the authenticator step: the email in their sign-in challenge.

    The signature is checked but not the expiry, so an expired attempt is
    still credited to the right person.
    """
    import jwt  # local: only sign-in entries need it
    from auth_utils import JWT_ALGORITHM, JWT_SECRET
    from two_step_login import CHALLENGE_AUDIENCE, CHALLENGE_TYPE

    header = request.headers.get("Authorization", "")
    token = header.split(" ", 1)[1] if header.startswith("Bearer ") else ""
    if not token:
        return ""
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM],
                             audience=CHALLENGE_AUDIENCE, options={"verify_exp": False})
    except Exception:
        return ""
    return str(payload.get("email") or "") if payload.get("typ") == CHALLENGE_TYPE else ""


def build_entry(response, now=None):
    """The activity document for the current request, or None to skip it."""
    method, path, status = request.method, request.path, response.status_code
    if not should_log(method, path, status):
        return None
    # JSON saves, and form-data saves (Defective Units, uploads) by their text fields.
    body = request.get_json(silent=True) if request.is_json else (request.form.to_dict() if request.form else None)
    try:
        response_json = response.get_json(silent=True) if response.is_json else None
    except Exception:
        response_json = None

    if isinstance(response_json, dict) and response_json.get("mfaRequired"):
        return None  # password accepted; the sign-in completes at step 2
    action = action_for(method, path, status)
    module = module_for_path(path)
    user = getattr(request, "user", None) or {}
    actor = {
        "email": str(user.get("email") or "").lower(),
        "name": str(user.get("name") or ""),
        "role": str(user.get("role") or ""),
    }
    # Nobody is signed in yet on these requests: find the person another way.
    if not actor["email"] and (action in ("login", "login_failed", "password_reset")
                               or path.rstrip("/").startswith("/signup")):
        email = (body or {}).get("email") or ""
        if not email and isinstance(response_json, dict):
            email = response_json.get("email") or ""
        if not email and path.rstrip("/").startswith("/auth/mfa"):
            email = _challenge_email()  # the authenticator step sends only the code
        actor["email"] = str(email).strip().lower()[:MAX_TEXT]
        if isinstance(response_json, dict) and action == "login":
            actor["name"] = str(response_json.get("name") or "")
            actor["role"] = str(response_json.get("role") or "")
        elif path.rstrip("/").startswith("/signup"):
            actor["name"] = str((body or {}).get("name") or "")[:MAX_TEXT]
            actor["role"] = "admin"

    # Never store an entry that cannot say who did it ("Unknown" on the page).
    if not actor["email"] and not actor["name"]:
        return None

    details = {} if action.startswith("login") or action.startswith("password") else clean_details(body)
    label = _find_label(body, response_json, *_nested(response_json))
    if action in ("create", "update", "renew") and isinstance(response_json, dict):
        mail = response_json.get("mailStatus") or next(
            (n.get("mailStatus") for n in _nested(response_json) if n.get("mailStatus")), None)
        if mail:
            details["supplierMail"] = str(mail)

    now = now or datetime.now(timezone.utc)
    return {
        "at": now,
        "expireAt": now + timedelta(days=RETENTION_DAYS),
        "actor": actor,
        "action": action,
        "module": module,
        "summary": summary_for(action, module, label, details),
        "recordId": "" if action.startswith(("login", "password")) else record_id_for(path, response_json),
        "details": details,
        "method": method,
        "path": path[:MAX_TEXT],
        "status": status,
    }


def record_request(response):
    """after_request hook: store the entry for this request, never raising."""
    try:
        entry = build_entry(response)
        if entry:
            activity_collection.add(entry)
    except Exception:
        log.warning("activity log write failed for %s %s", request.method, request.path, exc_info=True)
    return response


def record_system(action, module, summary, details=None):
    """An event with no user behind it, e.g. a scheduled email."""
    try:
        now = datetime.now(timezone.utc)
        activity_collection.add({
            "at": now,
            "expireAt": now + timedelta(days=RETENTION_DAYS),
            "actor": {"email": "", "name": "System", "role": "system"},
            "action": action,
            "module": module,
            "summary": summary,
            "recordId": "",
            "details": clean_details(details or {}),
            "method": "",
            "path": "",
            "status": 200,
        })
    except Exception:
        log.warning("activity log write failed for system event %s", summary, exc_info=True)


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------

def _day_start(value):
    """00:00 IST of a YYYY-MM-DD date, as UTC."""
    day = date.fromisoformat(value)
    return datetime.combine(day, time.min, tzinfo=IST).astimezone(timezone.utc)


def _iso(value):
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc).isoformat()
    return ""


def serialize(doc_id, data):
    actor = data.get("actor") or {}
    return {
        "id": doc_id,
        "at": _iso(data.get("at")),
        "actor": {"email": actor.get("email", ""), "name": actor.get("name", ""), "role": actor.get("role", "")},
        "action": data.get("action", ""),
        "module": data.get("module", ""),
        "summary": data.get("summary", ""),
        "recordId": data.get("recordId", ""),
        "details": data.get("details") or {},
        "method": data.get("method", ""),
        "path": data.get("path", ""),
        "status": data.get("status"),
    }


def matches(entry, actor="", module="", action="", text=""):
    if actor and entry["actor"]["email"] != actor:
        return False
    if module and entry["module"] != module:
        return False
    if action:
        wanted = {"delete", "bulk_delete"} if action == "delete" else {action}
        if entry["action"] not in wanted:
            return False
    if text:
        haystack = " ".join([
            entry["summary"], entry["module"],
            entry["actor"]["email"], entry["actor"]["name"],
            *(f"{k} {v}" for k, v in entry["details"].items()),
        ]).lower()
        if text not in haystack:
            return False
    return True


def _stream(start=None, end=None):
    """Entries newest first between start (inclusive) and end (exclusive)."""
    query = activity_collection
    if start is not None:
        query = query.where("at", ">=", start)
    if end is not None:
        query = query.where("at", "<", end)
    return query.order_by("at", direction="DESCENDING").stream()


def _date_arg(name):
    value = (request.args.get(name) or "").strip()
    if not value:
        return None
    if not _DATE.match(value):
        raise ValueError(f"{name} must be YYYY-MM-DD")
    return value


@activity_bp.route("/activity", methods=["GET"])
@roles_required("admin")
def list_activity():
    try:
        date_from, date_to = _date_arg("from"), _date_arg("to")
        start = _day_start(date_from) if date_from else None
        end = _day_start(date_to) + timedelta(days=1) if date_to else None
        limit = min(max(int(request.args.get("limit") or PAGE_DEFAULT), 1), PAGE_MAX)
        page = max(int(request.args.get("page") or 1), 1)
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc) or "Invalid filter"}), 400

    filters = {
        "actor": (request.args.get("actor") or "").strip().lower(),
        "module": (request.args.get("module") or "").strip(),
        "action": (request.args.get("action") or "").strip(),
        "text": (request.args.get("q") or "").strip().lower(),
    }
    try:
        # Every match in the date range (newest first), so the page numbers
        # and the total are exact.  Capped at SCAN_LIMIT entries read.
        matched, scanned = [], 0
        for doc in _stream(start, end):
            scanned += 1
            entry = serialize(doc.id, doc.to_dict() or {})
            if matches(entry, **filters):
                matched.append(entry)
            if scanned >= SCAN_LIMIT:
                break
        total = len(matched)
        total_pages = max(1, -(-total // limit))
        page = min(page, total_pages)
        start_at = (page - 1) * limit
        return jsonify({
            "success": True,
            "entries": matched[start_at:start_at + limit],
            "pagination": {
                "page": page, "limit": limit, "totalCount": total, "totalPages": total_pages,
                "truncated": scanned >= SCAN_LIMIT,
            },
        }), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to load activity: {exc}"}), 500


@activity_bp.route("/activity/options", methods=["GET"])
@roles_required("admin")
def activity_options():
    try:
        users = []
        for doc in users_collection.stream():
            data = doc.to_dict() or {}
            email = str(data.get("email") or "").strip().lower()
            if email:
                users.append({"email": email, "name": data.get("name") or "", "role": data.get("role") or ""})
        users.sort(key=lambda u: (u["name"] or u["email"]).lower())
        return jsonify({
            "success": True,
            "users": users,
            "modules": MODULES,
            "actions": [{"value": k, "label": v} for k, v in ACTIONS.items() if k != "bulk_delete"],
        }), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to load filters: {exc}"}), 500


# Each action lands in exactly one card, so the cards add up to the total.
STAT_BUCKETS = {
    "create": "created", "update": "updated", "renew": "updated",
    "delete": "deletes", "bulk_delete": "deletes",
    "login": "logins", "login_failed": "failedLogins",
}


def today_stats(entries):
    """total = created + updated + deletes + logins + failedLogins + other."""
    stats = {"total": 0, "created": 0, "updated": 0, "deletes": 0, "logins": 0, "failedLogins": 0,
             "other": 0, "activeUsers": 0}
    users = set()
    for entry in entries:
        stats["total"] += 1
        action = entry["action"]
        # Emails, exports, password changes and refused attempts are "other".
        stats[STAT_BUCKETS.get(action, "other")] += 1
        if entry["actor"]["email"] and action != "login_failed":
            users.add(entry["actor"]["email"])
    stats["activeUsers"] = len(users)
    return stats


@activity_bp.route("/activity/stats", methods=["GET"])
@roles_required("admin")
def activity_stats():
    try:
        today = datetime.now(IST).date().isoformat()
        start = _day_start(today)
        entries = []
        for doc in _stream(start, None):
            entries.append(serialize(doc.id, doc.to_dict() or {}))
            if len(entries) >= SCAN_LIMIT:
                break
        return jsonify({"success": True, "date": today, "stats": today_stats(entries)}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to load activity stats: {exc}"}), 500


# Optional clean-up: a Firestore TTL policy deletes entries a year old.
#   gcloud firestore fields ttls update expireAt --collection-group=activity_log --enable-ttl
