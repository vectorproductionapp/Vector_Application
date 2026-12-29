"""Delete many records of one collection at once (the tables' "Delete selected").

Shared by Raw Materials Testing Reports, Materials Rejected, Supplier
Rating and Calibration (whose devices also carry a `history` sub-collection). The records go in one batch; their own uploaded files are removed
afterwards, and a file that cannot be removed never undoes the delete.
"""

from flask import jsonify, request

from attachments import delete_files, entries_of
from firebase_config import db

MAX_IDS = 200


def bulk_delete_response(collection, noun, own_files=None, subcollection=None):
    """Handle POST {"ids": [...]} for `collection`; `own_files(entries)` picks the files to remove.

    `subcollection` names a child collection deleted along with each record.
    """
    data = request.get_json(silent=True) or {}
    ids = data.get("ids")
    if not isinstance(ids, list) or not ids:
        return jsonify({"success": False, "message": f"No {noun}s selected"}), 400
    unique = list(dict.fromkeys(str(item).strip() for item in ids if str(item or "").strip()))
    if not unique:
        return jsonify({"success": False, "message": f"No {noun}s selected"}), 400
    if len(unique) > MAX_IDS:
        return jsonify({"success": False, "message": f"Select at most {MAX_IDS} {noun}s at a time"}), 400

    try:
        deleted, missing, files = [], [], []
        batch = db.batch()
        for record_id in unique:
            ref = collection.document(record_id)
            snapshot = ref.get()
            if not snapshot.exists:
                missing.append(record_id)
                continue
            files.extend(entries_of(snapshot.to_dict() or {}))
            if subcollection:
                for child in ref.collection(subcollection).stream():
                    files.extend(entries_of(child.to_dict() or {}))
                    batch.delete(child.reference)
            batch.delete(ref)
            deleted.append(record_id)
        if deleted:
            batch.commit()
    except Exception as exc:
        return jsonify({"success": False, "message": f"Failed to delete the selected {noun}s: {exc}"}), 500

    if own_files and files:
        try:
            delete_files(list({e.get("path"): e for e in own_files(files)}.values()))
        except Exception:
            pass  # An unreachable file must not undo the delete.

    if not deleted:
        return jsonify({"success": False, "message": f"None of the selected {noun}s were found", "missingIds": missing}), 404
    return jsonify({
        "success": True,
        "message": f"Deleted {len(deleted)} {noun}{'' if len(deleted) == 1 else 's'}",
        "deletedIds": deleted,
        "missingIds": missing,
    }), 200
