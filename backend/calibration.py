"""Calibration: measuring devices / tools and their calibration validity.

`calibration_devices/{id}` holds the device and its *current* calibration:

    deviceName, make, model, serialNo
    validFrom, validTo      current calibration validity (YYYY-MM-DD)
    attachments            current calibration report(s)
    calibrationCount       how many calibrations are on record

`calibration_devices/{id}/history/{entryId}` keeps every calibration, the
first one and each renewal, so a device's calibration history is never lost:

    type ("initial" | "renewal"), validFrom, validTo, attachments,
    recordedAt, recordedBy

A renewal uploads a new report, moves the validity dates and adds a history
entry; the earlier reports stay with their history entries.
"""

import re
from datetime import date, datetime, timedelta, timezone

from flask import Blueprint, jsonify, request

from attachments import delete_files, entries_of, normalise_entries, upload_files
from auth_utils import roles_required
from bulk_delete import bulk_delete_response
from firebase_config import db

calibration_bp = Blueprint("calibration", __name__)
devices_collection = db.collection("calibration_devices")

VIEW_ROLES = ("admin", "coadmin", "production_incharge")
DELETE_ROLES = ("admin", "coadmin")
ATTACHMENT_PREFIX = "calibration-reports"
EXPIRING_DAYS = 30
IST = timezone(timedelta(hours=5, minutes=30))
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
DETAIL_FIELDS = ("deviceName", "make", "model", "serialNo")
REQUIRED_DETAILS = {"deviceName": "Device Name", "make": "Make", "model": "Model", "serialNo": "Serial No"}


def _text(value, limit=200):
    return str(value or "").strip()[:limit]


def _today():
    return datetime.now(IST).date()


def _iso(value):
    return value.isoformat() if hasattr(value, "isoformat") else (value or "")


def _parse_date(value, label):
    raw = _text(value)[:10]
    if not raw:
        raise ValueError(f"{label} is required.")
    if not _DATE_RE.match(raw):
        raise ValueError(f"{label} must be a valid date.")
    try:
        date.fromisoformat(raw)
    except ValueError:
        raise ValueError(f"{label} must be a valid date.") from None
    return raw


def calibration_status(valid_to, today=None):
    """("Expired" | "Expiring Soon" | "Valid", days left) for a validity end date."""
    today = today or _today()
    try:
        end = date.fromisoformat(str(valid_to or "")[:10])
    except ValueError:
        return "Expired", None
    days_left = (end - today).days
    if days_left < 0:
        return "Expired", days_left
    if days_left <= EXPIRING_DAYS:
        return "Expiring Soon", days_left
    return "Valid", days_left


def _public_files(entries):
    return [{k: v for k, v in e.items() if k != "data"} if e.get("url") else e for e in entries]


def _own_files(entries):
    """Only files this feature stored may be deleted by it."""
    return [e for e in entries if str(e.get("path") or "").startswith(ATTACHMENT_PREFIX + "/")]


def _serialize(doc, today=None):
    data = doc.to_dict() or {}
    status, days_left = calibration_status(data.get("validTo"), today)
    return {
        "id": doc.id,
        **{field: data.get(field, "") for field in DETAIL_FIELDS},
        "validFrom": data.get("validFrom", ""),
        "validTo": data.get("validTo", ""),
        "status": status,
        "daysLeft": days_left,
        "attachments": _public_files(entries_of(data)),
        "calibrationCount": data.get("calibrationCount", 1),
        "createdBy": data.get("createdBy", ""),
        "createdAt": _iso(data.get("createdAt")),
        "updatedAt": _iso(data.get("updatedAt")),
    }


def _serialize_history(doc):
    data = doc.to_dict() or {}
    return {
        "id": doc.id,
        "type": data.get("type", ""),
        "validFrom": data.get("validFrom", ""),
        "validTo": data.get("validTo", ""),
        "attachments": _public_files(entries_of(data)),
        "recordedBy": data.get("recordedBy", ""),
        "recordedAt": _iso(data.get("recordedAt")),
    }


def _clean_details(data):
    details = {field: _text(data.get(field), 200) for field in DETAIL_FIELDS}
    for field, label in REQUIRED_DETAILS.items():
        if not details[field]:
            raise ValueError(f"{label} is required.")
    return details


def _clean_calibration(data):
    """Validity dates + report for a new device or a renewal."""
    valid_from = _parse_date(data.get("validFrom"), "Calibrated Validity From")
    valid_to = _parse_date(data.get("validTo"), "Calibrated Validity To")
    if valid_to < valid_from:
        raise ValueError("Calibrated Validity To cannot be before Validity From.")
    attachments = normalise_entries(data.get("attachments") or [], strict=True) or []
    if not attachments:
        raise ValueError("Upload the calibration report.")
    return {"validFrom": valid_from, "validTo": valid_to, "attachments": attachments}


def _check_unique_serial(serial_no, exclude_id=None):
    for doc in devices_collection.stream():
        if exclude_id and doc.id == exclude_id:
            continue
        if _text((doc.to_dict() or {}).get("serialNo")).casefold() == serial_no.casefold():
            raise ValueError(f"A device with Serial No {serial_no} already exists.")


def _user():
    return (getattr(request, "user", None) or {}).get("email", "")


def _json_body():
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else None


@calibration_bp.route("/calibration", methods=["GET"])
@roles_required(*VIEW_ROLES)
def list_devices():
    try:
        today = _today()
        devices = [_serialize(doc, today) for doc in devices_collection.stream()]
        devices.sort(key=lambda d: (d["validTo"] or "9999", d["deviceName"].casefold()))
        return jsonify({"success": True, "devices": devices, "expiringDays": EXPIRING_DAYS}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to fetch devices: {exc}"}), 500


@calibration_bp.route("/calibration/<device_id>/history", methods=["GET"])
@roles_required(*VIEW_ROLES)
def list_history(device_id):
    ref = devices_collection.document(device_id)
    if not ref.get().exists:
        return jsonify({"success": False, "message": "Device not found"}), 404
    try:
        history = [_serialize_history(doc) for doc in ref.collection("history").stream()]
        history.sort(key=lambda h: (h["validFrom"], h["recordedAt"]), reverse=True)
        return jsonify({"success": True, "history": history}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to fetch calibration history: {exc}"}), 500


@calibration_bp.route("/calibration/attachments/upload", methods=["POST"])
@roles_required(*VIEW_ROLES)
def upload_reports():
    data = request.get_json(silent=True) or {}
    files = data.get("files") or []
    if not isinstance(files, list) or not files:
        return jsonify({"success": False, "message": "No files to upload"}), 400
    try:
        entries, used_storage = upload_files(ATTACHMENT_PREFIX, files)
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc)}), 400
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to upload files: {exc}"}), 500
    if not entries:
        return jsonify({"success": False, "message": "None of the files could be stored"}), 400
    return jsonify({"success": True, "attachments": entries, "storage": used_storage}), 200


@calibration_bp.route("/calibration", methods=["POST"])
@roles_required(*VIEW_ROLES)
def create_device():
    data = _json_body()
    if data is None:
        return jsonify({"success": False, "message": "Request body must be JSON"}), 400
    try:
        details = _clean_details(data)
        calibration = _clean_calibration(data)
        _check_unique_serial(details["serialNo"])
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc)}), 400
    try:
        now = datetime.now(timezone.utc)
        user = _user()
        ref = devices_collection.document()
        batch = db.batch()
        batch.set(ref, {
            **details, **calibration,
            "calibrationCount": 1,
            "createdAt": now, "updatedAt": now, "createdBy": user,
        })
        batch.set(ref.collection("history").document(), {
            "type": "initial", **calibration, "recordedAt": now, "recordedBy": user,
        })
        batch.commit()
        return jsonify({"success": True, "message": "Device added", "device": _serialize(ref.get())}), 201
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to add device: {exc}"}), 500


@calibration_bp.route("/calibration/<device_id>", methods=["PUT"])
@roles_required(*VIEW_ROLES)
def update_device(device_id):
    """Correct a device's details. Dates and reports change only by Renewal."""
    data = _json_body()
    if data is None:
        return jsonify({"success": False, "message": "Request body must be JSON"}), 400
    ref = devices_collection.document(device_id)
    if not ref.get().exists:
        return jsonify({"success": False, "message": "Device not found"}), 404
    try:
        details = _clean_details(data)
        _check_unique_serial(details["serialNo"], exclude_id=device_id)
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc)}), 400
    try:
        ref.update({**details, "updatedAt": datetime.now(timezone.utc)})
        return jsonify({"success": True, "message": "Device updated", "device": _serialize(ref.get())}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to update device: {exc}"}), 500


@calibration_bp.route("/calibration/<device_id>/renew", methods=["POST"])
@roles_required(*VIEW_ROLES)
def renew_device(device_id):
    """New calibration: new report + validity dates, kept in the history."""
    data = _json_body()
    if data is None:
        return jsonify({"success": False, "message": "Request body must be JSON"}), 400
    ref = devices_collection.document(device_id)
    snapshot = ref.get()
    if not snapshot.exists:
        return jsonify({"success": False, "message": "Device not found"}), 404
    try:
        calibration = _clean_calibration(data)
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc)}), 400
    current = snapshot.to_dict() or {}
    if calibration["validFrom"] < str(current.get("validFrom") or ""):
        return jsonify({
            "success": False,
            "message": f"The renewal cannot start before the current calibration ({current.get('validFrom')}).",
        }), 400
    try:
        now = datetime.now(timezone.utc)
        user = _user()
        batch = db.batch()
        batch.update(ref, {
            **calibration,
            "calibrationCount": int(current.get("calibrationCount") or 1) + 1,
            "updatedAt": now,
        })
        batch.set(ref.collection("history").document(), {
            "type": "renewal", **calibration, "recordedAt": now, "recordedBy": user,
        })
        batch.commit()
        return jsonify({"success": True, "message": "Calibration renewed", "device": _serialize(ref.get())}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to renew calibration: {exc}"}), 500


@calibration_bp.route("/calibration/bulk-delete", methods=["POST"])
@roles_required(*DELETE_ROLES)
def bulk_delete_devices():
    return bulk_delete_response(devices_collection, "device", _own_files, subcollection="history")


@calibration_bp.route("/calibration/<device_id>", methods=["DELETE"])
@roles_required(*DELETE_ROLES)
def delete_device(device_id):
    ref = devices_collection.document(device_id)
    snapshot = ref.get()
    if not snapshot.exists:
        return jsonify({"success": False, "message": "Device not found"}), 404
    try:
        files = list(entries_of(snapshot.to_dict() or {}))
        batch = db.batch()
        for doc in ref.collection("history").stream():
            files.extend(entries_of(doc.to_dict() or {}))
            batch.delete(doc.reference)
        batch.delete(ref)
        batch.commit()
        try:
            unique = {e.get("path"): e for e in _own_files(files)}
            delete_files(list(unique.values()))
        except Exception:
            pass  # An unreachable file must not undo the delete.
        return jsonify({"success": True, "message": "Device deleted"}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to delete device: {exc}"}), 500
