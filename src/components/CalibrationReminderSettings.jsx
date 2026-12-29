import React, { useEffect, useState } from "react";
import { Gauge, Loader2, Plus, Trash2 } from "lucide-react";
import api from "./Api";

/**
 * Alerts page card: calibration renewal reminders for the internal team.
 *
 * Always sent to every co-admin and production incharge; admins only when
 * ticked here, plus any other addresses typed here. One notice a month before a device's Valid To date, then a
 * reminder every send day from 10 days before until it is renewed. Saves on every
 * change, separately from the daily report settings.
 */
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const EMPTY = { enabled: false, send_time: "09:00", send_days: ALL_DAYS, admin_emails: [], extra_emails: [] };
const DAYS = [
  { value: 0, short: "Mon", label: "Monday" },
  { value: 1, short: "Tue", label: "Tuesday" },
  { value: 2, short: "Wed", label: "Wednesday" },
  { value: 3, short: "Thu", label: "Thursday" },
  { value: 4, short: "Fri", label: "Friday" },
  { value: 5, short: "Sat", label: "Saturday" },
  { value: 6, short: "Sun", label: "Sunday" },
];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLE_LABEL = { coadmin: "Co-admin", production_incharge: "Production incharge" };
const errorText = (error, fallback) => error?.response?.data?.message || error?.message || fallback;

function formatDateTime(iso) {
  if (!iso) return "";
  const value = new Date(iso);
  return Number.isNaN(value.getTime()) ? "" : value.toLocaleString(undefined, {
    day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

export default function CalibrationReminderSettings() {
  const [data, setData] = useState({ settings: EMPTY, admins: [], team: [], recipients: [], dueToday: null, status: {} });
  const [time, setTime] = useState(EMPTY.send_time);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);
  const [extraInput, setExtraInput] = useState("");

  const apply = (payload) => {
    setData({ ...payload, settings: { ...EMPTY, ...payload.settings } });
    setTime(payload.settings?.send_time || EMPTY.send_time);
  };

  useEffect(() => {
    let cancelled = false;
    api.get("/alerts/calibration/settings")
      .then((res) => { if (!cancelled && res.data?.success) apply(res.data); })
      .catch((err) => { if (!cancelled) setMessage({ type: "error", text: errorText(err, "Could not load calibration reminder settings.") }); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const { settings, admins, team, recipients, dueToday, status } = data;

  const save = async (next, successText) => {
    setSaving(true);
    setMessage(null);
    try {
      const res = await api.put("/alerts/calibration/settings", next);
      apply(res.data);
      setMessage({ type: "success", text: successText });
    } catch (err) {
      setTime(settings.send_time);
      setMessage({ type: "error", text: errorText(err, "Could not save calibration reminder settings.") });
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = () => {
    const on = !settings.enabled;
    save({ ...settings, enabled: on }, `Calibration reminders ${on ? "switched on" : "switched off"}.`);
  };

  const saveTime = () => {
    if (time && time !== settings.send_time) save({ ...settings, send_time: time }, `Reminders will go out at ${time} IST.`);
  };

  const toggleDay = (value) => {
    const on = settings.send_days.includes(value);
    if (on && settings.send_days.length === 1) {
      setMessage({ type: "error", text: "Keep at least one day selected." });
      return;
    }
    const days = on ? settings.send_days.filter((d) => d !== value) : [...settings.send_days, value].sort();
    const name = DAYS[value].label;
    save({ ...settings, send_days: days }, on ? `No reminders on ${name}.` : `Reminders will go out on ${name}.`);
  };

  const toggleAdmin = (email) => {
    const chosen = settings.admin_emails.includes(email)
      ? settings.admin_emails.filter((e) => e !== email)
      : [...settings.admin_emails, email];
    save({ ...settings, admin_emails: chosen }, chosen.includes(email) ? `${email} will get the reminders.` : `${email} removed.`);
  };

  const addExtra = async () => {
    const email = extraInput.trim().toLowerCase();
    if (!email) return;
    if (!EMAIL_RE.test(email)) {
      setMessage({ type: "error", text: `${email} is not a valid email address.` });
      return;
    }
    if (settings.extra_emails.includes(email) || recipients.includes(email)) {
      setMessage({ type: "error", text: `${email} already gets the reminders.` });
      return;
    }
    await save({ ...settings, extra_emails: [...settings.extra_emails, email] }, `${email} will get the reminders.`);
    setExtraInput("");
  };

  const removeExtra = (email) => {
    save({ ...settings, extra_emails: settings.extra_emails.filter((e) => e !== email) }, `${email} removed.`);
  };

  const busy = loading || saving;
  const dueCount = dueToday ? dueToday.month + dueToday.daily : 0;

  return (
    <section className="alerts-card cal-reminder-card">
      <div className="alerts-card-head">
        <span className="alerts-card-icon"><Gauge size={18} /></span>
        <div>
          <h3>Calibration renewal reminders</h3>
          <p>
            One email a month before a device&apos;s Valid To date, then every day from 10 days before until it is
            renewed. Changes here are saved straight away.
          </p>
        </div>
        <button
          type="button"
          className={`alerts-switch${settings.enabled ? " is-on" : ""}`}
          role="switch"
          aria-checked={settings.enabled}
          aria-label="Calibration reminders"
          onClick={toggleEnabled}
          disabled={busy}
        >
          <span className="alerts-switch-track"><span className="alerts-switch-thumb" /></span>
          <span>{settings.enabled ? "On" : "Off"}</span>
        </button>
      </div>

      <div className="cal-reminder-grid">
        <div className="cal-reminder-block">
          <span className="alerts-sub">Always sent to · co-admins and production incharges</span>
          {team.length ? (
            <ul className="cal-reminder-people">
              {team.map((m) => (
                <li key={m.email}>
                  <strong>{m.name || m.email}</strong>
                  <span>{ROLE_LABEL[m.role] || m.role} · {m.email}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="alerts-empty">No co-admin or production incharge user has an email yet.</p>
          )}
        </div>

        <div className="cal-reminder-block">
          <span className="alerts-sub">Admins · tick the ones who should get it too</span>
          {admins.length ? (
            <ul className="cal-reminder-people">
              {admins.map((a) => (
                <li key={a.email}>
                  <label className="cal-reminder-check">
                    <input
                      type="checkbox"
                      checked={settings.admin_emails.includes(a.email)}
                      onChange={() => toggleAdmin(a.email)}
                      disabled={busy}
                    />
                    <span>
                      <strong>{a.name || a.email}</strong>
                      <span>{a.email}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          ) : (
            <p className="alerts-empty">No admin users found.</p>
          )}
        </div>
      </div>

      <div className="cal-reminder-block cal-reminder-extra">
        <span className="alerts-sub">Other emails (optional) · e.g. calibration lab, shared inbox</span>
        <div className="alerts-input-row">
          <input
            type="email"
            className="alerts-input"
            placeholder="name@company.com"
            value={extraInput}
            onChange={(event) => setExtraInput(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") addExtra(); }}
            aria-label="Other email"
            disabled={busy}
          />
          <button type="button" className="alerts-btn alerts-btn-outline alerts-btn-square" onClick={addExtra} disabled={busy} aria-label="Add email">
            <Plus size={18} />
          </button>
        </div>
        {settings.extra_emails.length > 0 && (
          <ul className="alerts-list">
            {settings.extra_emails.map((email) => (
              <li key={email}>
                <span>{email}</span>
                <button type="button" onClick={() => removeExtra(email)} disabled={busy} aria-label={`Remove ${email}`}>
                  <Trash2 size={15} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="cal-reminder-block cal-reminder-extra">
        <span className="alerts-sub">Send on · days not selected get no email; the next send day lists everything still due</span>
        <div className="alerts-days" role="group" aria-label="Calibration reminder days">
          {DAYS.map((day) => {
            const selected = settings.send_days.includes(day.value);
            return (
              <button
                key={day.value}
                type="button"
                className={`alerts-day${selected ? " is-selected" : ""}`}
                aria-pressed={selected}
                onClick={() => toggleDay(day.value)}
                disabled={busy}
                title={day.label}
              >
                <b>{day.short}</b>
                <span>{day.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="cal-reminder-footer">
        <label className="alerts-field cal-reminder-time">
          <span>Send time (IST)</span>
          <input
            type="time"
            className="alerts-input alerts-time"
            value={time}
            onChange={(event) => setTime(event.target.value)}
            onBlur={saveTime}
            disabled={busy}
          />
        </label>
        <div className="cal-reminder-facts">
          <span><b>{recipients.length}</b> recipient{recipients.length === 1 ? "" : "s"}</span>
          {dueToday && (
            <span>
              <b>{dueCount}</b> device{dueCount === 1 ? "" : "s"} due today
              {dueCount > 0 && ` (${dueToday.daily} daily, ${dueToday.month} one-month)`}
            </span>
          )}
          {status?.lastSentAt && <span>Last sent {formatDateTime(status.lastSentAt)}</span>}
          {status?.lastStatus === "failed" && <span className="cal-reminder-error">Last send failed: {status.lastError}</span>}
        </div>
        {(loading || saving) && <Loader2 size={16} className="spin cal-reminder-busy" aria-label="Saving" />}
      </div>

      {message && (
        <div className={`alerts-notice alerts-notice-${message.type}`} role={message.type === "error" ? "alert" : "status"}>
          <span>{message.text}</span>
        </div>
      )}
    </section>
  );
}
