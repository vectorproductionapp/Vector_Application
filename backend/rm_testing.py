"""Raw Materials Testing Reports, per model phase (Models > phase > sub-tab).

One record per tested material in `rm_test_reports`:

    modelId, modelName, phaseId, phaseName   which phase it belongs to
    invoice, invoiceDate                     the invoice the material came on
    po, poDate                               that invoice line's PO
    code, desc, make, qtyInv, qtyRecv, qty   the invoice line tested (qty = PO qty)
    supplier                                 from the PO, a known supplier, or typed in
    testDate, result ("Pass" / "Fail"), remarks
    attachments                              the test report files (PDF, images, ...)

The form starts from the invoice: picking one fills in its PO number, PO date
and supplier, and its item lines (see phase_invoices.py).
Files are stored in Firebase Storage like PO / invoice attachments
(see attachments.py); the record keeps only their metadata.
"""

import re
from datetime import date, datetime, timezone

from flask import Blueprint, jsonify, request
from google.cloud.firestore_v1.base_query import FieldFilter

from attachments import delete_files, entries_of, normalise_entries, upload_files
from auth_utils import roles_required
from bulk_delete import bulk_delete_response
from firebase_config import db
from user_names import add_names
from phase_invoices import find_invoice_item, invoice_options

rm_testing_bp = Blueprint("rm_testing", __name__)
reports_collection = db.collection("rm_test_reports")
po_details_collection = db.collection("po_details")

READ_ROLES = ("admin", "coadmin", "production_incharge", "user")
EDIT_ROLES = ("admin", "coadmin", "production_incharge")
DELETE_ROLES = ("admin", "coadmin")
ATTACHMENT_PREFIX = "rm-test-reports"
RESULTS = ("Pass", "Fail")
MAX_TEXT = 500
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _text(value, limit=MAX_TEXT):
    return str(value or "").strip()[:limit]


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


def _number(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0
    return int(number) if number.is_integer() else number


def _iso(value):
    return value.isoformat() if hasattr(value, "isoformat") else (value or "")


def _public_files(entries):
    """File metadata for the browser (inline legacy bytes are never listed)."""
    return [{k: v for k, v in e.items() if k != "data"} if e.get("url") else e for e in entries]


def _serialize(doc):
    data = doc.to_dict() or {}
    files = entries_of(data)
    return {
        "id": doc.id,
        "modelId": data.get("modelId", ""),
        "modelName": data.get("modelName", ""),
        "phaseId": data.get("phaseId", ""),
        "phaseName": data.get("phaseName", ""),
        "invoice": data.get("invoice", ""),
        "invoiceDate": data.get("invoiceDate", ""),
        "po": data.get("po", ""),
        "poDate": data.get("poDate", ""),
        "supplier": data.get("supplier", ""),
        "code": data.get("code", ""),
        "desc": data.get("desc", ""),
        "make": data.get("make", ""),
        "qty": data.get("qty", 0),
        "qtyInv": data.get("qtyInv", ""),
        "qtyRecv": data.get("qtyRecv", ""),
        "testDate": data.get("testDate", ""),
        "result": data.get("result", ""),
        "remarks": data.get("remarks", ""),
        "attachments": _public_files(files),
        "attachmentCount": len(files),
        "createdBy": data.get("createdBy", ""),
        "createdAt": _iso(data.get("createdAt")),
        "updatedAt": _iso(data.get("updatedAt")),
    }


def _clean_payload(data):
    model_id = _text(data.get("modelId"), 200)
    phase_id = _text(data.get("phaseId"), 200)
    if not model_id or not phase_id:
        raise ValueError("Model and Phase are required.")
    invoice = _text(data.get("invoice"), 200)
    if not invoice:
        raise ValueError("Invoice No is required.")
    supplier = _text(data.get("supplier"), 200)
    if not supplier:
        raise ValueError("Supplier Name is required.")
    code = _text(data.get("code"), 200)
    if not code:
        raise ValueError("Item Code is required.")
    test_date = _parse_date(data.get("testDate"), "Test Date")
    result = _text(data.get("result"), 20)
    if result not in RESULTS:
        raise ValueError("Test Result must be Pass or Fail.")

    # The invoice and its line must exist on this phase; the invoice, PO and
    # material details are taken from Invoices / PO Details, not the browser.
    inv, item = find_invoice_item(invoice_options(model_id, phase_id), invoice, code, _text(data.get("po"), 200))

    attachments = normalise_entries(data.get("attachments") or [], strict=True) or []
    if not attachments:
        raise ValueError("Upload the testing report (PDF, image, ...).")

    return {
        "modelId": model_id,
        "modelName": _text(data.get("modelName"), 200),
        "phaseId": phase_id,
        "phaseName": _text(data.get("phaseName"), 200),
        "invoice": inv["invoice"],
        "invoiceDate": inv["date"],
        "po": item["po"],
        "poDate": item["poDate"],
        "supplier": supplier,
        "code": item["code"],
        "desc": item["desc"],
        "make": item["make"],
        "qty": item["poQty"],
        "qtyInv": item["qtyInv"],
        "qtyRecv": item["qtyRecv"],
        "testDate": test_date,
        "result": result,
        "remarks": _text(data.get("remarks")),
        "attachments": attachments,
    }


def _file_key(entry):
    return entry.get("path") or entry.get("url") or ""


def _own_files(entries):
    """Only files this feature stored may be deleted by it."""
    return [e for e in entries if str(e.get("path") or "").startswith(ATTACHMENT_PREFIX + "/")]


@rm_testing_bp.route("/rm-test-reports", methods=["GET"])
@roles_required(*READ_ROLES)
def list_reports():
    model_id = _text(request.args.get("modelId"), 200)
    phase_id = _text(request.args.get("phaseId"), 200)
    if not model_id or not phase_id:
        return jsonify({"success": False, "message": "Both modelId and phaseId are required"}), 400
    try:
        rows = []
        query = reports_collection.where(filter=FieldFilter("phaseId", "==", phase_id))
        for doc in query.stream():
            record = _serialize(doc)
            if record["modelId"] == model_id:
                rows.append(record)
        rows.sort(key=lambda r: (r["testDate"], r["createdAt"]), reverse=True)
        return jsonify({"success": True, "reports": add_names(rows)}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to fetch testing reports: {exc}"}), 500


@rm_testing_bp.route("/rm-test-reports/invoice-options", methods=["GET"])
@roles_required(*READ_ROLES)
def list_invoice_options():
    model_id = _text(request.args.get("modelId"), 200)
    phase_id = _text(request.args.get("phaseId"), 200)
    if not model_id or not phase_id:
        return jsonify({"success": False, "message": "Both modelId and phaseId are required"}), 400
    try:
        return jsonify({"success": True, "invoices": invoice_options(model_id, phase_id)}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to fetch invoices: {exc}"}), 500


@rm_testing_bp.route("/rm-test-reports/suppliers", methods=["GET"])
@roles_required(*READ_ROLES)
def list_suppliers():
    """Every supplier named on a PO or on an earlier testing report."""
    try:
        seen = {}
        for collection in (po_details_collection, reports_collection):
            for doc in collection.stream():
                name = _text((doc.to_dict() or {}).get("supplier"), 200)
                if name:
                    seen.setdefault(name.casefold(), name)
        return jsonify({"success": True, "suppliers": sorted(seen.values(), key=str.casefold)}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to fetch suppliers: {exc}"}), 500


@rm_testing_bp.route("/rm-test-reports/attachments/upload", methods=["POST"])
@roles_required(*EDIT_ROLES)
def upload_report_files():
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


@rm_testing_bp.route("/rm-test-reports", methods=["POST"])
@roles_required(*EDIT_ROLES)
def create_report():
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
        ref = reports_collection.document()
        ref.set(record)
        return jsonify({"success": True, "message": "Testing report added", "report": _serialize(ref.get())}), 201
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to add testing report: {exc}"}), 500


@rm_testing_bp.route("/rm-test-reports/<report_id>", methods=["PUT"])
@roles_required(*EDIT_ROLES)
def update_report(report_id):
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"success": False, "message": "Request body must be JSON"}), 400
    ref = reports_collection.document(report_id)
    existing = ref.get()
    if not existing.exists:
        return jsonify({"success": False, "message": "Testing report not found"}), 404
    try:
        record = _clean_payload(data)
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc)}), 400
    try:
        old_files = entries_of(existing.to_dict() or {})
        record["updatedAt"] = datetime.now(timezone.utc)
        ref.update(record)
        # Files taken off the report are removed from Storage after the save.
        kept = {_file_key(e) for e in record["attachments"]}
        delete_files(_own_files([e for e in old_files if _file_key(e) and _file_key(e) not in kept]))
        return jsonify({"success": True, "message": "Testing report updated", "report": _serialize(ref.get())}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to update testing report: {exc}"}), 500


@rm_testing_bp.route("/rm-test-reports/bulk-delete", methods=["POST"])
@roles_required(*DELETE_ROLES)
def bulk_delete_reports():
    return bulk_delete_response(reports_collection, "testing report", _own_files)


@rm_testing_bp.route("/rm-test-reports/<report_id>", methods=["DELETE"])
@roles_required(*DELETE_ROLES)
def delete_report(report_id):
    ref = reports_collection.document(report_id)
    existing = ref.get()
    if not existing.exists:
        return jsonify({"success": False, "message": "Testing report not found"}), 404
    try:
        files = entries_of(existing.to_dict() or {})
        ref.delete()
        try:
            delete_files(_own_files(files))
        except Exception:
            pass  # An unreachable file must not undo the delete.
        return jsonify({"success": True, "message": "Testing report deleted"}), 200
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to delete testing report: {exc}"}), 500
