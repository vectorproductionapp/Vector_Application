"""Supplier contact details: kept on each PO line and in the shared supplier list.

The PO form sends the supplier's contact person, email and phone with every
line. Each line keeps the details it was raised with, and
the supplier's entry in the `suppliers` list is updated so the next PO for the
same supplier is filled in automatically.
"""

import re
from datetime import datetime, timezone

from google.cloud.firestore_v1.base_query import FieldFilter

from firebase_config import db

suppliers_collection = db.collection("suppliers")

# Record field -> (label, max length)
CONTACT_FIELDS = {
    "supplierContact": ("Contact Person", 120),
    "supplierEmail": ("Supplier Email", 160),
    "supplierPhone": ("Contact Number", 40),
}

_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_PHONE = re.compile(r"^\+?[0-9][0-9\s\-()]*$")


def _text(value):
    return "" if value is None else str(value).strip()


def clean_contact(data, only_present=False):
    """Validated contact fields from a payload; raises ValueError on bad input.

    With `only_present`, fields missing from the payload are left out (PUT).
    """
    cleaned = {}
    for field, (label, limit) in CONTACT_FIELDS.items():
        if only_present and field not in data:
            continue
        value = _text(data.get(field))
        if field == "supplierEmail":
            value = value.lower()
        if len(value) > limit:
            raise ValueError(f"{label} must be at most {limit} characters")
        if value:
            if field == "supplierEmail" and not _EMAIL.match(value):
                raise ValueError("Supplier Email is not a valid email address")
            if field == "supplierPhone":
                digits = re.sub(r"\D", "", value)
                if not _PHONE.match(value) or not 7 <= len(digits) <= 15:
                    raise ValueError("Contact Number must be 7 to 15 digits")
        cleaned[field] = value
    return cleaned


def remember_contact(name, contact):
    """Save the non-empty contact details on the supplier's list entry (creating it if new)."""
    name = _text(name)
    details = {k: v for k, v in (contact or {}).items() if k in CONTACT_FIELDS and v}
    if not name or not details:
        return
    now = datetime.now(timezone.utc)
    normalized = name.casefold()
    docs = list(suppliers_collection.where(filter=FieldFilter("normalizedName", "==", normalized)).limit(1).stream())
    if docs:
        current = docs[0].to_dict() or {}
        changed = {k: v for k, v in details.items() if current.get(k) != v}
        if changed:
            docs[0].reference.update({**changed, "updatedAt": now})
    else:
        suppliers_collection.document().set({
            "name": name, "normalizedName": normalized, **details, "createdAt": now, "updatedAt": now,
        })


def contact_directory():
    """[{name, supplierContact, supplierEmail, ...}] for every supplier, by name."""
    rows = []
    for doc in suppliers_collection.stream():
        data = doc.to_dict() or {}
        name = _text(data.get("name"))
        if name:
            rows.append({"name": name, **{k: _text(data.get(k)) for k in CONTACT_FIELDS}})
    rows.sort(key=lambda row: row["name"].casefold())
    return rows
