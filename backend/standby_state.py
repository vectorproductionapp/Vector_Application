"""Which units are out on standby right now (lent to a customer, not returned).

A unit on standby is not In Stock anywhere in the app: Daily Production, the
Stock Register's Finished Goods, the dashboard cards and the daily report all
show it as "On Standby" until its Actual Return Date is entered, and then it
is In Stock again.  Kept tiny and import-free so every module can use it.
"""

from firebase_config import db

ON_STANDBY = "On Standby"


def standby_serials():
    """Casefolded serials of every standby record without an Actual Return Date."""
    serials = set()
    for doc in db.collection("standby_units").stream():
        data = doc.to_dict() or {}
        serial = str(data.get("serial") or "").strip()
        if serial and not str(data.get("actualReturnDate") or "").strip():
            serials.add(serial.casefold())
    return serials
