import React, { useEffect, useState } from "react";
import { Loader2, Plus, Trash2, Truck } from "lucide-react";
import api from "./Api";

/**
 * Alerts page card: whether the supplier gets an email when a material is
 * rejected (Materials Rejected) or when they are rated (Supplier Rating),
 * plus optional CC addresses for an internal copy. Raw-material testing
 * reports stay internal and are never mailed.
 *
 * Saves on every change, separately from the daily report settings.
 */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMPTY = { rejection_enabled: false, rating_enabled: false, cc: [] };

const SWITCHES = [
  {
    key: "rejection_enabled",
    label: "Material rejection email",
    detail: "Sent to the supplier when a Materials Rejected entry is added, with its reason and files.",
  },
  {
    key: "rating_enabled",
    label: "Supplier rating email",
    detail: "Sent to the supplier when a Supplier Rating is added, with the stars, PO and remarks.",
  },
];

const errorText = (error, fallback) => error?.response?.data?.message || error?.message || fallback;

export default function SupplierMailSettings() {
  const [settings, setSettings] = useState(EMPTY);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [ccInput, setCcInput] = useState("");
  const [message, setMessage] = useState(null);

  useEffect(() => {
    let cancelled = false;
    api.get("/alerts/supplier-mail/settings")
      .then((res) => { if (!cancelled && res.data?.success) setSettings({ ...EMPTY, ...res.data.settings }); })
      .catch((err) => { if (!cancelled) setMessage({ type: "error", text: errorText(err, "Could not load supplier email settings.") }); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const save = async (next, successText) => {
    const previous = settings;
    setSettings(next);
    setSaving(true);
    setMessage(null);
    try {
      const res = await api.put("/alerts/supplier-mail/settings", next);
      setSettings({ ...EMPTY, ...res.data.settings });
      setMessage({ type: "success", text: successText });
      return true;
    } catch (err) {
      setSettings(previous);
      setMessage({ type: "error", text: errorText(err, "Could not save supplier email settings.") });
      return false;
    } finally {
      setSaving(false);
    }
  };

  const toggle = (key, label) => {
    const on = !settings[key];
    save({ ...settings, [key]: on }, `${label} ${on ? "switched on" : "switched off"}.`);
  };

  const addCc = async () => {
    const email = ccInput.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(email)) {
      setMessage({ type: "error", text: "Enter a valid email address." });
      return;
    }
    if (settings.cc.includes(email)) {
      setCcInput("");
      return;
    }
    if (await save({ ...settings, cc: [...settings.cc, email] }, `${email} will get a copy.`)) setCcInput("");
  };

  const removeCc = (email) => save({ ...settings, cc: settings.cc.filter((c) => c !== email) }, `${email} removed.`);

  return (
    <section className="alerts-card supplier-mail-card">
      <div className="alerts-card-head">
        <span className="alerts-card-icon"><Truck size={18} /></span>
        <div>
          <h3>Supplier emails</h3>
          <p>
            The supplier&apos;s address is taken from the PO&apos;s Supplier Details and can be corrected in the form.
            Changes here are saved straight away.
          </p>
        </div>
        {(loading || saving) && <Loader2 size={16} className="spin supplier-mail-busy" aria-label="Saving" />}
      </div>

      <div className="supplier-mail-switches">
        {SWITCHES.map(({ key, label, detail }) => (
          <div key={key} className="supplier-mail-row">
            <div>
              <strong>{label}</strong>
              <span>{detail}</span>
            </div>
            <button
              type="button"
              className={`alerts-switch${settings[key] ? " is-on" : ""}`}
              role="switch"
              aria-checked={settings[key]}
              aria-label={label}
              onClick={() => toggle(key, label)}
              disabled={loading || saving}
            >
              <span className="alerts-switch-track"><span className="alerts-switch-thumb" /></span>
              <span>{settings[key] ? "On" : "Off"}</span>
            </button>
          </div>
        ))}
      </div>

      <div className="supplier-mail-cc">
        <span className="alerts-sub">CC (optional) · gets a copy of every supplier email</span>
        <div className="alerts-input-row">
          <input
            type="email"
            className="alerts-input"
            placeholder="purchase@company.com"
            value={ccInput}
            onChange={(event) => setCcInput(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") addCc(); }}
            aria-label="CC email"
            disabled={loading || saving}
          />
          <button type="button" className="alerts-btn alerts-btn-outline alerts-btn-square" onClick={addCc} disabled={loading || saving} aria-label="Add CC">
            <Plus size={18} />
          </button>
        </div>
        {settings.cc.length > 0 && (
          <ul className="alerts-list">
            {settings.cc.map((email) => (
              <li key={email}>
                <span>{email}</span>
                <button type="button" onClick={() => removeCc(email)} disabled={saving} aria-label={`Remove ${email}`}>
                  <Trash2 size={15} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {message && (
        <div className={`alerts-notice alerts-notice-${message.type}`} role={message.type === "error" ? "alert" : "status"}>
          <span>{message.text}</span>
        </div>
      )}
    </section>
  );
}
