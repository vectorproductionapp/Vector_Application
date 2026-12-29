import React, { useEffect, useRef, useState } from "react";
import { Loader2, Mail } from "lucide-react";
import api from "./Api";

/**
 * "Email the supplier" block for the Materials Rejected and Supplier Rating
 * forms (new records only).
 *
 * When the supplier / PO is chosen, the supplier's address is fetched (the
 * PO's Supplier Details, else the supplier's saved contact) and put in the
 * field, where it can still be corrected. Whether anything is sent at all is
 * decided by the switch on the Alerts page; that state is shown here.
 *
 * kind: "rejection" | "rating"
 */
const SWITCH_KEY = { rejection: "rejectionEnabled", rating: "ratingEnabled" };

export default function SupplierEmailField({ kind, supplier, po, email, onEmailChange, notify, onNotifyChange, disabled = false }) {
  const [loading, setLoading] = useState(false);
  const [enabled, setEnabled] = useState(null); // null = not known yet
  const [source, setSource] = useState("");
  // Latest setter from the parent, so the lookup runs only when the supplier
  // or PO changes (not on every parent render).
  const onEmailRef = useRef(onEmailChange);
  onEmailRef.current = onEmailChange;

  useEffect(() => {
    if (!supplier) {
      onEmailRef.current("");
      setSource("");
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    api.get("/supplier-email", { params: { supplier, po: po || "" } })
      .then((res) => {
        if (cancelled || !res.data?.success) return;
        onEmailRef.current(res.data.email || "");
        setSource(res.data.source || "");
        setEnabled(Boolean(res.data[SWITCH_KEY[kind]]));
      })
      .catch(() => {})
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [supplier, po, kind]);

  const what = kind === "rejection" ? "this rejection" : "this rating";
  const off = enabled === false;

  let hint = "";
  if (off) hint = "Supplier emails are switched off in Alerts, so nothing will be sent.";
  else if (!supplier) hint = "Pick the supplier to find their email.";
  else if (loading) hint = "Looking up the supplier's email…";
  else if (!email) hint = "No email saved for this supplier. Type one, or add it in PO Details › Supplier Details.";
  else if (source === "po") hint = `From the Supplier Details of PO ${po}.`;
  else if (source === "supplier") hint = "From this supplier's saved details.";
  else if (source === "supplier_po") hint = "From another PO of this supplier.";

  return (
    <div className={`rmt-field rmt-span4 supplier-email-field${off ? " is-off" : ""}`}>
      <span>Supplier Email</span>
      <div className="supplier-email-row">
        <div className="supplier-email-input">
          <Mail size={15} aria-hidden="true" />
          <input
            type="email"
            value={email}
            onChange={(e) => onEmailChange(e.target.value)}
            placeholder={loading ? "Looking up…" : "supplier@company.com"}
            maxLength={160}
            disabled={disabled || off || !notify}
          />
          {loading && <Loader2 size={15} className="spin" aria-label="Looking up" />}
        </div>
        <label className="supplier-email-check">
          <input
            type="checkbox"
            checked={notify && !off}
            onChange={(e) => onNotifyChange(e.target.checked)}
            disabled={disabled || off}
          />
          Email {what} to the supplier
        </label>
      </div>
      {hint && <small className="supplier-email-hint">{hint}</small>}
    </div>
  );
}
