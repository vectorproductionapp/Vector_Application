"""Supplier Rating, per model phase (Models > phase > sub-tab).

One record per supplier + PO in `supplier_ratings`:

    modelId, modelName, phaseId, phaseName   which phase it belongs to
    supplier                                 a supplier on this phase's POs
    po, poDate                               one of that supplier's POs
    rating                                   1-5 stars
    remarks                                  optional

A PO is rated once; to change a rating, edit it.  The Add form may pick
several POs of one supplier: each gets its own record with the same stars
and remarks (`pos` in the POST body), and the supplier gets one email.  Suppliers and POs come from
PO Details (`po_details`) for the phase.
"""

from datetime import datetime, timezone

from flask import Blueprint, jsonify, request
from google.cloud.firestore_v1.base_query import FieldFilter

from auth_utils import roles_required
from bulk_delete import bulk_delete_response
from firebase_config import db
from user_names import add_names
from phase_invoices import key, phase_po_lines, text
from supplier_mail import mail_message, notify_supplier, wants_mail

supplier_rating_bp = Blueprint("supplier_rating", __name__)
ratings_collection = db.collection("supplier_ratings")

READ_ROLES = ("admin", "coadmin", "production_incharge", "user")
EDIT_ROLES = ("admin", "coadmin", "production_incharge")
DELETE_ROLES = ("admin", "coadmin")
MAX_STARS = 5


def _iso(value):
    return value.isoformat() if hasattr(value, "isoformat") else (value or "")


def _serialize(doc):
    data = doc.to_dict() or {}
    return {
        "id": doc.id,
        "modelId": data.get("modelId", ""),
        "modelName": data.get("modelName", ""),
        "phaseId": data.get("phaseId", ""),
        "phaseName": data.get("phaseName", ""),
        "supplier": data.get("supplier", ""),
        "po": data.get("po", ""),
        "poDate": data.get("poDate", ""),
        "rating": data.get("rating", 0),
        "remarks": data.get("remarks", ""),
        "mailStatus": data.get("mailStatus", ""),
        "mailTo": data.get("mailTo", ""),
        "mailSentAt": _iso(data.get("mailSentAt")),
        "mailError": data.get("mailError", ""),
        "createdBy": data.get("createdBy", ""),
        "updatedBy": data.get("updatedBy", ""),
        "createdAt": _iso(data.get("createdAt")),
        "updatedAt": _iso(data.get("updatedAt")),
    }


def supplier_options(model_id, phase_id):
    """[{"name", "pos": [{"po", "date"}]}] for every supplier on the phase's POs."""
    suppliers = {}
    for row in phase_po_lines(model_id, phase_id):
        name = text(row.get("supplier"), 200)
        po = text(row.get("po"), 200)
        if not name or not po:
            continue
        sup = suppliers.setdefault(key(name), {"name": name, "pos": {}})
        entry = sup["pos"].setdefault(key(po), {"po": po, "date": ""})
        entry["date"] = entry["date"] or text(row.get("date"))
    result = []
    for sup in suppliers.values():
        sup["pos"] = sorted(sup["pos"].values(), key=lambda p: p["po"].casefold())
        result.append(sup)
    result.sort(key=lambda s: s["name"].casefold())
    return result


def _phase_ratings(model_id, phase_id):
    query = ratings_collection.where(filter=FieldFilter("phaseId", "==", phase_id))
    return [doc for doc in query.stream() if (doc.to_dict() or {}).get("modelId") == model_id]


def _clean_payload(data, exclude_id=None, existing=None):
    """Validate the form; `existing` is the phase's rating docs (for the duplicate check)."""
    model_id = text(data.get("modelId"), 200)
    phase_id = text(data.get("phaseId"), 200)
    if not model_id or not phase_id:
        raise ValueError("Model and Phase are required.")
    supplier = text(data.get("supplier"), 200)
    po = text(data.get("po"), 200)
    if not supplier:
        raise ValueError("Supplier is required.")
    if not po:
        raise ValueError("PO No is required.")
    try:
        rating = int(data.get("rating"))
    except (TypeError, ValueError):
        raise ValueError(f"Rating is required (1 to {MAX_STARS} stars).") from None
    if not 1 <= rating <= MAX_STARS:
        raise ValueError(f"Rating must be 1 to {MAX_STARS} stars.")

    sup = next((s for s in supplier_options(model_id, phase_id) if key(s["name"]) == key(supplier)), None)
    if sup is None:
        raise ValueError(f"Supplier {supplier} has no POs on this phase.")
    po_entry = next((p for p in sup["pos"] if key(p["po"]) == key(po)), None)
    if po_entry is None:
        raise ValueError(f"PO {po} is not from {sup['name']} on this phase.")

    for doc in existing or []:
        if exclude_id and doc.id == exclude_id:
            continue
        other = doc.to_dict() or {}
        if key(other.get("supplier")) == key(sup["name"]) and key(other.get("po")) == key(po_entry["po"]):
            raise ValueError(f"PO {po_entry['po']} from {sup['name']} is already rated. Edit that rating instead.")

    return {
        "modelId": model_id,
        "modelName": text(data.get("modelName"), 200),
        "phaseId": phase_id,
        "phaseName": text(data.get("phaseName"), 200),
        "supplier": sup["name"],
        "po": po_entry["po"],
        "poDate": po_entry["date"],
        "rating": rating,
        "remarks": text(data.get("remarks"), 1000),
    }


def _ids(args):
    return text(args.get("modelId"), 200), text(args.get("phaseId"), 200)


@supplier_rating_bp.route("/supplier-ratings", methods=["GET"])
@roles_required(*READ_ROLES)
def list_ratings():
    model_id, phase_id = _ids(request.args)
    if not model_id or not phase_id:
        return jsonify({"success": False, "message": "Both modelId and phaseId are required"}), 400
    try:
        rows = [_serialize(doc) for doc in _phase_ratings(model_id, phase_id)]
        rows.sort(key=lambda r: (r["supplier"].casefold(), r["po"].casefold()))
        return jsonify({"success": True, "ratings": add_names(rows)}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to fetch supplier ratings: {exc}"}), 500


@supplier_rating_bp.route("/supplier-ratings/options", methods=["GET"])
@roles_required(*READ_ROLES)
def list_options():
    model_id, phase_id = _ids(request.args)
    if not model_id or not phase_id:
        return jsonify({"success": False, "message": "Both modelId and phaseId are required"}), 400
    try:
        return jsonify({"success": True, "suppliers": supplier_options(model_id, phase_id)}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to fetch suppliers: {exc}"}), 500


MAX_POS_PER_SAVE = 100


def _requested_pos(data):
    """The POs to rate: `pos` (a list, from the multi-select) or the single `po`."""
    raw = data.get("pos")
    pos = raw if isinstance(raw, list) else [data.get("po")]
    seen, out = set(), []
    for po in pos:
        po = text(po, 200)
        if po and key(po) not in seen:
            seen.add(key(po))
            out.append(po)
    return out


@supplier_rating_bp.route("/supplier-ratings", methods=["POST"])
@roles_required(*EDIT_ROLES)
def create_rating():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"success": False, "message": "Request body must be JSON"}), 400
    pos = _requested_pos(data)
    if not pos:
        return jsonify({"success": False, "message": "PO No is required."}), 400
    if len(pos) > MAX_POS_PER_SAVE:
        return jsonify({"success": False, "message": f"Rate at most {MAX_POS_PER_SAVE} POs at a time."}), 400
    # Every PO is checked before anything is written, so a bad one saves none.
    try:
        model_id, phase_id = text(data.get("modelId"), 200), text(data.get("phaseId"), 200)
        existing = _phase_ratings(model_id, phase_id)
        records = [_clean_payload({**data, "po": po}, existing=existing) for po in pos]
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc)}), 400
    try:
        now = datetime.now(timezone.utc)
        user = (getattr(request, "user", None) or {}).get("email", "")
        refs = []
        batch = db.batch()
        for record in records:
            record.update({"createdAt": now, "updatedAt": now, "createdBy": user, "updatedBy": user})
            ref = ratings_collection.document()
            batch.set(ref, record)
            refs.append(ref)
        batch.commit()
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to save rating: {exc}"}), 500
    # The ratings are saved; the supplier email is extra and never undoes them.
    # One email covers every PO rated together.
    mail_record = dict(records[0])
    if len(records) > 1:
        mail_record["po"] = ", ".join(r["po"] for r in records)
        mail_record["poDate"] = ", ".join(r["poDate"] or "-" for r in records)
    mail = notify_supplier("rating", mail_record, data.get("supplierEmail"), send=wants_mail(data))
    for ref in refs:
        try:
            ref.update(mail)
        except Exception:
            pass
    try:
        saved = [_serialize(ref.get()) for ref in refs]
        return jsonify({
            "success": True,
            "message": "Supplier rated" if len(saved) == 1 else f"{len(saved)} POs rated",
            "mail": {**mail, "mailSentAt": _iso(mail["mailSentAt"]), "message": mail_message(mail)},
            "rating": saved[0],
            "ratings": saved,
        }), 201
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to save rating: {exc}"}), 500


@supplier_rating_bp.route("/supplier-ratings/<rating_id>", methods=["PUT"])
@roles_required(*EDIT_ROLES)
def update_rating(rating_id):
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"success": False, "message": "Request body must be JSON"}), 400
    ref = ratings_collection.document(rating_id)
    if not ref.get().exists:
        return jsonify({"success": False, "message": "Rating not found"}), 404
    try:
        model_id, phase_id = text(data.get("modelId"), 200), text(data.get("phaseId"), 200)
        record = _clean_payload(data, exclude_id=rating_id, existing=_phase_ratings(model_id, phase_id))
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc)}), 400
    try:
        record["updatedAt"] = datetime.now(timezone.utc)
        record["updatedBy"] = (getattr(request, "user", None) or {}).get("email", "")
        ref.update(record)
        return jsonify({"success": True, "message": "Rating updated", "rating": _serialize(ref.get())}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to update rating: {exc}"}), 500


@supplier_rating_bp.route("/supplier-ratings/bulk-delete", methods=["POST"])
@roles_required(*DELETE_ROLES)
def bulk_delete_ratings():
    return bulk_delete_response(ratings_collection, "rating")


@supplier_rating_bp.route("/supplier-ratings/<rating_id>", methods=["DELETE"])
@roles_required(*DELETE_ROLES)
def delete_rating(rating_id):
    ref = ratings_collection.document(rating_id)
    if not ref.get().exists:
        return jsonify({"success": False, "message": "Rating not found"}), 404
    try:
        ref.delete()
        return jsonify({"success": True, "message": "Rating deleted"}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to delete rating: {exc}"}), 500
