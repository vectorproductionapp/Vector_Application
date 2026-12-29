"""Invoices of one model phase, joined to their PO details.

Invoice lines (`invoices`) name a PO and an item code but no supplier; the
supplier, PO date and make live on the PO line (`po_details`).  Raw Materials
Testing Reports and Materials Rejected both start from an invoice and need
those PO details, so the join is built once here.
"""

from google.cloud.firestore_v1.base_query import FieldFilter

from firebase_config import db

po_details_collection = db.collection("po_details")
invoices_collection = db.collection("invoices")

UNKNOWN_SUPPLIER = "Unknown supplier"


def text(value, limit=500):
    return str(value or "").strip()[:limit]


def number(value):
    try:
        result = float(value)
    except (TypeError, ValueError):
        return 0
    return int(result) if result.is_integer() else result


def key(value):
    return text(value, 200).casefold()


def phase_po_lines(model_id, phase_id):
    """Every PO line of one model phase, as stored by PO Details."""
    lines = []
    query = po_details_collection.where(filter=FieldFilter("phaseId", "==", phase_id))
    for doc in query.stream():
        row = doc.to_dict() or {}
        if text(row.get("modelId"), 200) != model_id or not text(row.get("po")):
            continue
        lines.append(row)
    return lines


def phase_invoice_lines(model_id, phase_id):
    """Every invoice line of one model phase."""
    lines = []
    query = invoices_collection.where(filter=FieldFilter("phaseId", "==", phase_id))
    for doc in query.stream():
        row = doc.to_dict() or {}
        if text(row.get("modelId"), 200) != model_id:
            continue
        if not text(row.get("invoice")) or not text(row.get("code")):
            continue
        lines.append(row)
    return lines


def invoice_options(model_id, phase_id):
    """The phase's invoices, each with its POs and item lines (+ PO details).

        [{"invoice", "date",
          "pos":   [{"po", "date", "supplier"}],
          "items": [{"code", "desc", "make", "po", "poDate", "supplier",
                     "poQty", "qtyInv", "qtyRecv"}]}]
    """
    po_lines, po_headers = {}, {}
    for row in phase_po_lines(model_id, phase_id):
        po = key(row.get("po"))
        line_key = (po, key(row.get("code")))
        if line_key in po_lines:
            po_lines[line_key]["qty"] = number(float(number(po_lines[line_key].get("qty"))) + float(number(row.get("qty"))))
        else:
            po_lines[line_key] = dict(row)
        header = po_headers.setdefault(po, {"date": "", "supplier": ""})
        header["date"] = header["date"] or text(row.get("date"))
        header["supplier"] = header["supplier"] or text(row.get("supplier"), 200)

    invoices = {}
    for row in phase_invoice_lines(model_id, phase_id):
        invoice = text(row.get("invoice"), 200)
        code = text(row.get("code"), 200)
        po = text(row.get("po"), 200)
        po_line = po_lines.get((key(po), key(code))) or {}
        header = po_headers.get(key(po), {})
        supplier = text(po_line.get("supplier"), 200) or header.get("supplier") or UNKNOWN_SUPPLIER
        po_date = text(po_line.get("date")) or header.get("date", "")

        inv = invoices.setdefault(key(invoice), {"invoice": invoice, "date": "", "pos": {}, "items": {}})
        inv["date"] = inv["date"] or text(row.get("date"))
        if po:
            inv["pos"].setdefault(key(po), {"po": po, "date": po_date, "supplier": supplier})
        item = inv["items"].setdefault((key(po), key(code)), {
            "code": code,
            "desc": text(row.get("desc")) or text(po_line.get("desc")),
            "make": text(po_line.get("make")),
            "po": po,
            "poDate": po_date,
            "supplier": supplier,
            "poQty": number(po_line.get("qty")),
            "qtyInv": 0,
            "qtyRecv": 0,
        })
        # One code can be on several lines of the same invoice: add them up.
        item["qtyInv"] = number(float(item["qtyInv"]) + float(number(row.get("qtyInv"))))
        item["qtyRecv"] = number(float(item["qtyRecv"]) + float(number(row.get("qtyRecv"))))

    result = []
    for inv in invoices.values():
        inv["pos"] = sorted(inv["pos"].values(), key=lambda p: p["po"].casefold())
        inv["items"] = sorted(inv["items"].values(), key=lambda i: (i["code"].casefold(), i["po"].casefold()))
        result.append(inv)
    result.sort(key=lambda i: i["invoice"].casefold())
    return result


def find_invoice_item(options, invoice, code, po=""):
    """(invoice entry, item) for a submitted invoice + item code, or raises ValueError."""
    inv = next((i for i in options if key(i["invoice"]) == key(invoice)), None)
    if inv is None:
        raise ValueError(f"Invoice {invoice} is not on this phase.")
    items = [i for i in inv["items"] if key(i["code"]) == key(code)]
    if po:
        items = [i for i in items if key(i["po"]) == key(po)] or items
    if not items:
        raise ValueError(f"Item Code {code} is not on invoice {inv['invoice']}.")
    return inv, items[0]
