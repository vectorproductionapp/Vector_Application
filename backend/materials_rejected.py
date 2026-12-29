"""Materials Rejected, per model phase (Models > phase > sub-tab).

One record per rejected material in `rejected_materials`:

    modelId, modelName, phaseId, phaseName   which phase it belongs to
    supplier                                 picked first in the form
    invoice, invoiceDate                     that supplier's invoice on this phase
    po, poDate                               filled in from the invoice line's PO
    code, desc, make, qtyInv, qtyRecv        the invoice line that was rejected
    rejectedQty, rejectionDate, reason       reason is mandatory
    attachments                              optional photos / documents

Invoice lines (`invoices`) carry no supplier; it comes from the PO line
(`po_details`) the invoice line points at, so the supplier -> invoice -> PO
chain in the form is built here from both collections.
"""

from datetime import datetime, timezone

from flask import Blueprint, jsonify, request
from google.cloud.firestore_v1.base_query import FieldFilter

from attachments import delete_files, entries_of, normalise_entries, upload_files
from auth_utils import roles_required
from bulk_delete import bulk_delete_response
from firebase_config import db
from user_names import add_names
from phase_invoices import invoice_options, key as _key
from rm_testing import _iso, _number, _parse_date, _public_files, _text
from supplier_mail import mail_message, notify_supplier, wants_mail

materials_rejected_bp = Blueprint("materials_rejected", __name__)
rejected_collection = db.collection("rejected_materials")

READ_ROLES = ("admin", "coadmin", "production_incharge", "user")
EDIT_ROLES = ("admin", "coadmin", "production_incharge")
DELETE_ROLES = ("admin", "coadmin")
ATTACHMENT_PREFIX = "rejected-materials"


def _serialize(doc):
    data = doc.to_dict() or {}
    files = entries_of(data)
    return {
        "id": doc.id,
        "modelId": data.get("modelId", ""),
        "modelName": data.get("modelName", ""),
        "phaseId": data.get("phaseId", ""),
        "phaseName": data.get("phaseName", ""),
        "supplier": data.get("supplier", ""),
        "invoice": data.get("invoice", ""),
        "invoiceDate": data.get("invoiceDate", ""),
        "po": data.get("po", ""),
        "poDate": data.get("poDate", ""),
        "code": data.get("code", ""),
        "desc": data.get("desc", ""),
        "make": data.get("make", ""),
        "qtyInv": data.get("qtyInv", 0),
        "qtyRecv": data.get("qtyRecv", 0),
        "rejectedQty": data.get("rejectedQty", 0),
        "rejectionDate": data.get("rejectionDate", ""),
        "reason": data.get("reason", ""),
        "attachments": _public_files(files),
        "attachmentCount": len(files),
        "mailStatus": data.get("mailStatus", ""),
        "mailTo": data.get("mailTo", ""),
        "mailSentAt": _iso(data.get("mailSentAt")),
        "mailError": data.get("mailError", ""),
        "createdBy": data.get("createdBy", ""),
        "createdAt": _iso(data.get("createdAt")),
        "updatedAt": _iso(data.get("updatedAt")),
    }


def _rejection_options(model_id, phase_id):
    """Suppliers -> their invoices on this phase -> the invoice lines + PO details."""
    suppliers = {}
    for inv in invoice_options(model_id, phase_id):
        for item in inv["items"]:
            sup = suppliers.setdefault(_key(item["supplier"]), {"name": item["supplier"], "invoices": {}})
            entry = sup["invoices"].setdefault(_key(inv["invoice"]), {
                "invoice": inv["invoice"], "date": inv["date"], "pos": {}, "items": [],
            })
            if item["po"]:
                entry["pos"].setdefault(_key(item["po"]), {"po": item["po"], "date": item["poDate"]})
            entry["items"].append(item)

    result = []
    for sup in suppliers.values():
        invoices = []
        for entry in sup["invoices"].values():
            entry["pos"] = sorted(entry["pos"].values(), key=lambda p: p["po"].casefold())
            invoices.append(entry)
        invoices.sort(key=lambda i: i["invoice"].casefold())
        result.append({"name": sup["name"], "invoices": invoices})
    result.sort(key=lambda s: s["name"].casefold())
    return result


def _clean_payload(data):
    model_id = _text(data.get("modelId"), 200)
    phase_id = _text(data.get("phaseId"), 200)
    if not model_id or not phase_id:
        raise ValueError("Model and Phase are required.")
    supplier = _text(data.get("supplier"), 200)
    invoice = _text(data.get("invoice"), 200)
    code = _text(data.get("code"), 200)
    po = _text(data.get("po"), 200)
    if not supplier:
        raise ValueError("Supplier Name is required.")
    if not invoice:
        raise ValueError("Invoice No is required.")
    if not code:
        raise ValueError("Material (Item Code) is required.")
    reason = _text(data.get("reason"), 1000)
    if not reason:
        raise ValueError("Reason for Rejection is required.")
    rejection_date = _parse_date(data.get("rejectionDate"), "Rejection Date")
    try:
        rejected_qty = float(data.get("rejectedQty"))
    except (TypeError, ValueError):
        raise ValueError("Rejected Qty must be a number.") from None
    if rejected_qty <= 0:
        raise ValueError("Rejected Qty must be more than 0.")

    # Supplier, invoice and line must exist on this phase; their details are
    # taken from Invoices / PO Details, not from the browser.
    sup = next((s for s in _rejection_options(model_id, phase_id) if _key(s["name"]) == _key(supplier)), None)
    if sup is None:
        raise ValueError(f"Supplier {supplier} has no invoices on this phase.")
    inv = next((i for i in sup["invoices"] if _key(i["invoice"]) == _key(invoice)), None)
    if inv is None:
        raise ValueError(f"Invoice {invoice} is not from {sup['name']} on this phase.")
    items = [i for i in inv["items"] if _key(i["code"]) == _key(code)]
    if po:
        items = [i for i in items if _key(i["po"]) == _key(po)] or items
    if not items:
        raise ValueError(f"Item Code {code} is not on invoice {inv['invoice']}.")
    item = items[0]
    limit = float(item["qtyRecv"] or 0) or float(item["qtyInv"] or 0)
    if limit and rejected_qty > limit:
        raise ValueError(f"Rejected Qty cannot be more than the {_number(limit)} received on this invoice.")

    attachments = normalise_entries(data.get("attachments") or [], strict=True) or []

    return {
        "modelId": model_id,
        "modelName": _text(data.get("modelName"), 200),
        "phaseId": phase_id,
        "phaseName": _text(data.get("phaseName"), 200),
        "supplier": sup["name"],
        "invoice": inv["invoice"],
        "invoiceDate": inv["date"],
        "po": item["po"],
        "poDate": item["poDate"],
        "code": item["code"],
        "desc": item["desc"],
        "make": item["make"],
        "qtyInv": item["qtyInv"],
        "qtyRecv": item["qtyRecv"],
        "rejectedQty": _number(rejected_qty),
        "rejectionDate": rejection_date,
        "reason": reason,
        "attachments": attachments,
    }


def _file_key(entry):
    return entry.get("path") or entry.get("url") or ""


def _own_files(entries):
    """Only files this feature stored may be deleted by it."""
    return [e for e in entries if str(e.get("path") or "").startswith(ATTACHMENT_PREFIX + "/")]


@materials_rejected_bp.route("/rejected-materials", methods=["GET"])
@roles_required(*READ_ROLES)
def list_rejections():
    model_id = _text(request.args.get("modelId"), 200)
    phase_id = _text(request.args.get("phaseId"), 200)
    if not model_id or not phase_id:
        return jsonify({"success": False, "message": "Both modelId and phaseId are required"}), 400
    try:
        rows = []
        query = rejected_collection.where(filter=FieldFilter("phaseId", "==", phase_id))
        for doc in query.stream():
            record = _serialize(doc)
            if record["modelId"] == model_id:
                rows.append(record)
        rows.sort(key=lambda r: (r["rejectionDate"], r["createdAt"]), reverse=True)
        return jsonify({"success": True, "rejections": add_names(rows)}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to fetch rejected materials: {exc}"}), 500


@materials_rejected_bp.route("/rejected-materials/options", methods=["GET"])
@roles_required(*READ_ROLES)
def list_options():
    model_id = _text(request.args.get("modelId"), 200)
    phase_id = _text(request.args.get("phaseId"), 200)
    if not model_id or not phase_id:
        return jsonify({"success": False, "message": "Both modelId and phaseId are required"}), 400
    try:
        return jsonify({"success": True, "suppliers": _rejection_options(model_id, phase_id)}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to fetch suppliers and invoices: {exc}"}), 500


@materials_rejected_bp.route("/rejected-materials/attachments/upload", methods=["POST"])
@roles_required(*EDIT_ROLES)
def upload_rejection_files():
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


@materials_rejected_bp.route("/rejected-materials", methods=["POST"])
@roles_required(*EDIT_ROLES)
def create_rejection():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"success": False, "message": "Request body must be JSON"}), 400
    try:
        record = _clean_payload(data)
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc)}), 400
    try:
        now = datetime.now(timezone.utc)
        record["createdAt"] = now
        record["updatedAt"] = now
        record["createdBy"] = (getattr(request, "user", None) or {}).get("email", "")
        ref = rejected_collection.document()
        ref.set(record)
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to add rejected material: {exc}"}), 500
    # The record is saved; the supplier email is extra and never undoes it.
    mail = notify_supplier("rejection", record, data.get("supplierEmail"), send=wants_mail(data))
    try:
        ref.update(mail)
    except Exception:
        pass
    try:
        return jsonify({
            "success": True,
            "message": "Rejected material added",
            "mail": {**mail, "mailSentAt": _iso(mail["mailSentAt"]), "message": mail_message(mail)},
            "rejection": _serialize(ref.get()),
        }), 201
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to add rejected material: {exc}"}), 500


@materials_rejected_bp.route("/rejected-materials/<rejection_id>", methods=["PUT"])
@roles_required(*EDIT_ROLES)
def update_rejection(rejection_id):
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"success": False, "message": "Request body must be JSON"}), 400
    ref = rejected_collection.document(rejection_id)
    existing = ref.get()
    if not existing.exists:
        return jsonify({"success": False, "message": "Rejected material not found"}), 404
    try:
        record = _clean_payload(data)
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc)}), 400
    try:
        old_files = entries_of(existing.to_dict() or {})
        record["updatedAt"] = datetime.now(timezone.utc)
        ref.update(record)
        kept = {_file_key(e) for e in record["attachments"]}
        delete_files(_own_files([e for e in old_files if _file_key(e) and _file_key(e) not in kept]))
        return jsonify({"success": True, "message": "Rejected material updated", "rejection": _serialize(ref.get())}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to update rejected material: {exc}"}), 500


@materials_rejected_bp.route("/rejected-materials/bulk-delete", methods=["POST"])
@roles_required(*DELETE_ROLES)
def bulk_delete_rejections():
    return bulk_delete_response(rejected_collection, "rejected material", _own_files)


@materials_rejected_bp.route("/rejected-materials/<rejection_id>", methods=["DELETE"])
@roles_required(*DELETE_ROLES)
def delete_rejection(rejection_id):
    ref = rejected_collection.document(rejection_id)
    existing = ref.get()
    if not existing.exists:
        return jsonify({"success": False, "message": "Rejected material not found"}), 404
    try:
        files = entries_of(existing.to_dict() or {})
        ref.delete()
        try:
            delete_files(_own_files(files))
        except Exception:
            pass  # An unreachable file must not undo the delete.
        return jsonify({"success": True, "message": "Rejected material deleted"}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to delete rejected material: {exc}"}), 500
