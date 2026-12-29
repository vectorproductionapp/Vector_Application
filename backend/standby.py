"""Standby Stocks: units lent to a customer for a while and then returned.

One record per unit in the `standby_units` collection:

    category            "power_conditioner" (the Power Conditioner Stocks tab)
    customer, location  who has the unit and where (typed in)
    modelId, model,     the model and phase picked in the form; the serial
    phaseId, phase      numbers offered are that phase's In Stock units
    serial              the unit (an In Stock unit from Daily Production)
    deliveryDate        when it went out              (YYYY-MM-DD, required)
    expectedReturnDate  when it should come back      (YYYY-MM-DD, required)
    actualReturnDate    when it came back             (YYYY-MM-DD, optional)

A unit with no actualReturnDate is "out on standby": it cannot be lent again
and Sale Register will not offer it for a sale (see salesregister.py,
`_reserved_serials`).
"""

import re
from datetime import date, datetime, timedelta, timezone

from flask import Blueprint, jsonify, request

from auth_utils import roles_required
from bulk_delete import bulk_delete_response
from firebase_config import db
from salesregister import _available_assembly_units, _serial_sort_key

standby_bp = Blueprint("standby", __name__)
standby_collection = db.collection("standby_units")

CATEGORIES = {"power_conditioner"}
EDIT_ROLES = ("admin", "coadmin", "production_incharge")
DELETE_ROLES = ("admin", "coadmin")
IST = timezone(timedelta(hours=5, minutes=30))
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
# One Firestore batch holds at most 500 writes.
MAX_UNITS_PER_SAVE = 200


def _text(value):
    return str(value or "").strip()


def _parse_date(value, label, required=True):
    """A YYYY-MM-DD string, or "" when optional and empty."""
    raw = _text(value)[:10]
    if not raw:
        if required:
            raise ValueError(f"{label} is required.")
        return ""
    if not _DATE_RE.match(raw):
        raise ValueError(f"{label} must be a valid date.")
    try:
        date.fromisoformat(raw)
    except ValueError:
        raise ValueError(f"{label} must be a valid date.") from None
    return raw


def _status(record, today=None):
    if record.get("actualReturnDate"):
        return "Returned"
    today = today or datetime.now(IST).date().isoformat()
    expected = record.get("expectedReturnDate") or ""
    if expected and today > expected:
        return "Overdue"
    return "On Standby"


def _iso(value):
    return value.isoformat() if hasattr(value, "isoformat") else (value or "")


def _serialize(doc):
    data = doc.to_dict() or {}
    record = {
        "id": doc.id,
        "category": data.get("category", ""),
        "customer": data.get("customer", ""),
        "location": data.get("location", ""),
        "serial": data.get("serial", ""),
        "model": data.get("model", ""),
        "modelId": data.get("modelId", ""),
        "phase": data.get("phase", ""),
        "phaseId": data.get("phaseId", ""),
        "deliveryDate": data.get("deliveryDate", ""),
        "expectedReturnDate": data.get("expectedReturnDate", ""),
        "actualReturnDate": data.get("actualReturnDate", ""),
        "createdBy": data.get("createdBy", ""),
        "createdAt": _iso(data.get("createdAt")),
        "updatedAt": _iso(data.get("updatedAt")),
    }
    record["status"] = _status(record)
    return record


def active_standby_serials(exclude_id=None):
    """Casefolded serials currently out on standby (not yet returned)."""
    serials = set()
    for doc in standby_collection.stream():
        if exclude_id and doc.id == exclude_id:
            continue
        data = doc.to_dict() or {}
        serial = _text(data.get("serial"))
        if serial and not _text(data.get("actualReturnDate")):
            serials.add(serial.casefold())
    return serials


def _available_units(exclude_id=None):
    """In Stock units (QC passed, packed, not sold) that are not on standby.

    When a record is edited its own unit stays selectable.
    """
    units = _available_assembly_units()
    out_on_standby = active_standby_serials()
    own_serial = ""
    if exclude_id:
        own = standby_collection.document(exclude_id).get()
        if own.exists:
            own_serial = _text((own.to_dict() or {}).get("serial"))
    available = [
        unit for unit in units
        if unit["serial"].casefold() not in out_on_standby
        or unit["serial"].casefold() == own_serial.casefold()
    ]
    return available, own_serial


def _requested_serials(data):
    """Serials from the form: `serials` (list, Add) or `serial` (one, Edit)."""
    raw = data.get("serials")
    if isinstance(raw, list):
        serials = [_text(value) for value in raw if _text(value)]
    else:
        serials = [_text(data.get("serial"))] if _text(data.get("serial")) else []
    seen, unique = set(), []
    for serial in serials:
        if serial.casefold() in seen:
            raise ValueError(f"Serial Number {serial} is selected more than once.")
        seen.add(serial.casefold())
        unique.append(serial)
    if len(unique) > MAX_UNITS_PER_SAVE:
        raise ValueError(f"Add at most {MAX_UNITS_PER_SAVE} units at a time.")
    return unique


def _clean_payloads(data, exclude_id=None):
    """Validate the form and return one record to store per serial number."""
    category = _text(data.get("category")) or "power_conditioner"
    if category not in CATEGORIES:
        raise ValueError("Unknown standby category.")
    customer = _text(data.get("customer"))
    location = _text(data.get("location"))
    serials = _requested_serials(data)
    if not customer:
        raise ValueError("Customer Name is required.")
    if not location:
        raise ValueError("Location is required.")
    model_id = _text(data.get("modelId"))
    phase_id = _text(data.get("phaseId"))
    if not model_id:
        raise ValueError("Model is required.")
    if not phase_id:
        raise ValueError("Phase is required.")
    if not serials:
        raise ValueError("Serial Number is required.")
    if exclude_id and len(serials) != 1:
        raise ValueError("An existing standby record holds exactly one Serial Number.")

    delivery = _parse_date(data.get("deliveryDate"), "Date of Delivery")
    expected = _parse_date(data.get("expectedReturnDate"), "Expected Date of Return")
    actual = _parse_date(data.get("actualReturnDate"), "Actual Date of Return", required=False)
    if expected < delivery:
        raise ValueError("Expected Date of Return cannot be before the Date of Delivery.")
    if actual and actual < delivery:
        raise ValueError("Actual Date of Return cannot be before the Date of Delivery.")

    available, own_serial = _available_units(exclude_id)
    by_serial = {u["serial"].casefold(): u for u in available}
    unavailable = [
        s for s in serials
        if s.casefold() not in by_serial and not (own_serial and own_serial.casefold() == s.casefold())
    ]
    if unavailable:
        raise ValueError(
            f"Serial Number(s) not available: {', '.join(unavailable)}. A unit must be In Stock "
            "(QC passed, packed, not sold) and not already out on standby."
        )
    # Every picked unit must belong to the chosen model and phase.
    elsewhere = [
        s for s in serials
        if s.casefold() in by_serial
        and (by_serial[s.casefold()].get("modelId") != model_id or by_serial[s.casefold()].get("phaseId") != phase_id)
    ]
    if elsewhere:
        raise ValueError(f"Serial Number(s) not from the selected Model and Phase: {', '.join(elsewhere)}.")

    records = []
    for serial in serials:
        match = by_serial.get(serial.casefold())
        records.append({
            "category": category,
            "customer": customer,
            "location": location,
            "serial": match["serial"] if match else own_serial,
            "model": match["model"] if match else _text(data.get("model")),
            "modelId": model_id,
            "phase": match["phase"] if match else _text(data.get("phase")),
            "phaseId": phase_id,
            "deliveryDate": delivery,
            "expectedReturnDate": expected,
            "actualReturnDate": actual,
        })
    return records


def _clean_payload(data, exclude_id=None):
    """One record (Edit, or an Add with a single serial)."""
    records = _clean_payloads(data, exclude_id)
    if len(records) != 1:
        raise ValueError("Exactly one Serial Number is expected here.")
    return records[0]


@standby_bp.route("/standby", methods=["GET"])
@roles_required(*EDIT_ROLES)
def list_standby():
    try:
        category = _text(request.args.get("category"))
        today = datetime.now(IST).date().isoformat()
        rows = []
        for doc in standby_collection.stream():
            record = _serialize(doc)
            if category and record["category"] != category:
                continue
            record["status"] = _status(record, today)
            rows.append(record)
        rows.sort(key=lambda r: (r["deliveryDate"], r["createdAt"]), reverse=True)
        return jsonify({"success": True, "records": rows}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to fetch standby stock: {exc}"}), 500


@standby_bp.route("/standby/available-serials", methods=["GET"])
@roles_required(*EDIT_ROLES)
def list_standby_serials():
    try:
        exclude_id = _text(request.args.get("excludeId")) or None
        available, own_serial = _available_units(exclude_id)
        keys = ("serial", "model", "modelId", "phase", "phaseId")
        serials = [{k: u.get(k, "") for k in keys} for u in available]
        if own_serial and not any(s["serial"].casefold() == own_serial.casefold() for s in serials):
            own = (standby_collection.document(exclude_id).get().to_dict() or {})
            serials.append({k: own.get(k, "") for k in keys} | {"serial": own_serial})
        serials.sort(key=lambda s: _serial_sort_key(s["serial"]))
        return jsonify({"success": True, "serials": serials}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to fetch serial numbers: {exc}"}), 500


@standby_bp.route("/standby", methods=["POST"])
@roles_required(*EDIT_ROLES)
def create_standby():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"success": False, "message": "Request body must be JSON"}), 400
    try:
        records = _clean_payloads(data)
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc)}), 400
    try:
        now = datetime.now(timezone.utc)
        created_by = (getattr(request, "user", None) or {}).get("email", "")
        batch = db.batch()
        created_ids = []
        # One record per unit, written together: all are saved or none are.
        for record in records:
            record["createdAt"] = now
            record["updatedAt"] = now
            record["createdBy"] = created_by
            ref = standby_collection.document()
            batch.set(ref, record)
            created_ids.append(ref.id)
        batch.commit()
        count = len(created_ids)
        return jsonify({
            "success": True,
            "message": f"{count} standby unit{'s' if count != 1 else ''} added",
            "createdIds": created_ids,
        }), 201
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to add standby units: {exc}"}), 500


@standby_bp.route("/standby/<record_id>", methods=["PUT"])
@roles_required(*EDIT_ROLES)
def update_standby(record_id):
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"success": False, "message": "Request body must be JSON"}), 400
    ref = standby_collection.document(record_id)
    existing = ref.get()
    if not existing.exists:
        return jsonify({"success": False, "message": "Standby record not found"}), 404
    try:
        record = _clean_payload(data, exclude_id=record_id)
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc)}), 400
    try:
        record["updatedAt"] = datetime.now(timezone.utc)
        ref.update(record)
        return jsonify({"success": True, "message": "Standby unit updated", "record": _serialize(ref.get())}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to update standby unit: {exc}"}), 500


@standby_bp.route("/standby/bulk-delete", methods=["POST"])
@roles_required(*DELETE_ROLES)
def bulk_delete_standby():
    return bulk_delete_response(standby_collection, "standby unit")


@standby_bp.route("/standby/<record_id>", methods=["DELETE"])
@roles_required(*DELETE_ROLES)
def delete_standby(record_id):
    ref = standby_collection.document(record_id)
    if not ref.get().exists:
        return jsonify({"success": False, "message": "Standby record not found"}), 404
    try:
        ref.delete()
        return jsonify({"success": True, "message": "Standby unit deleted"}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to delete standby unit: {exc}"}), 500
