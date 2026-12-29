"""Show people by name: records store the saver's email; tables and PDFs want
the person's name.  One read of `users` per list request."""

from firebase_config import users_collection


def add_names(rows, fields=("createdBy", "updatedBy")):
    """Set `<field>Name` on each row (the user's name, else the stored email)."""
    emails = {str(row.get(f) or "").strip().lower() for row in rows for f in fields} - {""}
    names = {}
    if emails:
        for doc in users_collection.stream():
            data = doc.to_dict() or {}
            email = str(data.get("email") or "").strip().lower()
            if email in emails:
                names[email] = str(data.get("name") or "").strip()
    for row in rows:
        for field in fields:
            stored = str(row.get(field) or "").strip()
            row[f"{field}Name"] = names.get(stored.lower()) or stored
    return rows
