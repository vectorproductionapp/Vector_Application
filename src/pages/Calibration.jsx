import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Swal from "sweetalert2";
import { FileText, History, Loader2, Pencil, Plus, RefreshCw, Save, Trash2, X } from "lucide-react";
import api from "../components/Api";
import AttachmentsEditor, { entryName, openEntryInNewTab } from "../components/AttachmentsEditor";
import DataTable from "../components/DataTable";
import DatePicker from "../components/DatePicker";
import useRowDelete from "../components/useRowDelete";
import { useRealtime } from "../components/RealtimeProvider";
import { useAuth } from "../context/Auth";
import { useHeaderSearch } from "../context/HeaderSearch";
import { formatDate } from "../utils/date";
import confirmRemove from "../utils/confirmRemove";
import "../components/RmTestingReports.css";
import "./Calibration.css";

/**
 * Calibration of measuring devices / tools.
 * Cards: total, valid, expiring in 30 days, expired (click to filter).
 * Add Device records the device, its validity dates and the calibration report.
 * Renewal (last column) uploads a new report and moves the dates; every
 * calibration is kept in the device's history.
 */
const UPLOAD_ENDPOINT = "/calibration/attachments/upload";
const SWAL_THEME = {
  customClass: { popup: "swal-vector-popup" },
  showClass: { popup: "swal-pop-in" },
  hideClass: { popup: "swal-pop-out" },
};

const EMPTY_DEVICE = {
  deviceName: "", make: "", model: "", serialNo: "",
  validFrom: "", validTo: "", attachments: [],
};
const EMPTY_RENEWAL = { validFrom: "", validTo: "", attachments: [] };

// Dates are YYYY-MM-DD; "today" is the plant's day (IST).
const todayIST = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

// One-year validity: 2026-01-10 -> 2027-01-09.
const oneYearFrom = (ymd) => {
  const [y, m, d] = ymd.split("-").map(Number);
  const end = new Date(Date.UTC(y + 1, m - 1, d - 1));
  return end.toISOString().slice(0, 10);
};

// Suggested renewal: from today (never before the current start), valid one year.
const suggestedRenewal = (device) => {
  const today = todayIST();
  const from = device?.validFrom && device.validFrom > today ? device.validFrom : today;
  return { validFrom: from, validTo: oneYearFrom(from), attachments: [] };
};

const STATUS_CLASS = { Valid: "cal-status--valid", "Expiring Soon": "cal-status--expiring", Expired: "cal-status--expired" };

const CARDS = [
  { key: "all", label: "Total Tools", detail: "All calibrated devices", match: () => true },
  { key: "valid", label: "Valid", detail: "More than 30 days left", match: (d) => d.status === "Valid" },
  { key: "expiring", label: "Expiring in 30 Days", detail: "Renew soon", match: (d) => d.status === "Expiring Soon" },
  { key: "expired", label: "Expired", detail: "Calibration overdue", match: (d) => d.status === "Expired" },
];

const errorMessage = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

function daysText(device) {
  const days = device.daysLeft;
  if (days === null || days === undefined) return "";
  if (days < 0) return `${-days} day${days === -1 ? "" : "s"} ago`;
  if (days === 0) return "today";
  return `${days} day${days === 1 ? "" : "s"} left`;
}

function Report({ files }) {
  if (!files?.length) return null;
  const [first, ...rest] = files;
  return (
    <span className="rmt-files">
      <button type="button" className="rmt-file-link" onClick={() => openEntryInNewTab(first)} title={entryName(first)}>
        <FileText size={14} /> <span>{entryName(first)}</span>
      </button>
      {rest.length > 0 && <span className="rmt-files-more">+{rest.length}</span>}
    </span>
  );
}

async function confirmDiscard() {
  const result = await Swal.fire({
    title: "Discard unsaved changes?",
    text: "Your changes will be lost unless you save them.",
    icon: "warning",
    showCancelButton: true,
    confirmButtonText: "Discard changes",
    cancelButtonText: "Cancel",
    confirmButtonColor: "var(--accent)",
    cancelButtonColor: "var(--bg-surface-alt)",
    reverseButtons: true,
    focusCancel: true,
    ...SWAL_THEME,
  });
  return result.isConfirmed;
}

function Modal({ title, onClose, children, footer, wide = false }) {
  return createPortal(
    <div className="modal-overlay rmt-overlay" onClick={onClose}>
      <div
        className={`modal-container rmt-modal${wide ? "" : " cal-modal-narrow"}`}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="modal-header">
          <h2>{title}</h2>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Close"><X size={22} /></button>
        </div>
        {children}
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>,
    document.body
  );
}

export default function Calibration() {
  const { role } = useAuth();
  const canDelete = role === "admin" || role === "coadmin";
  const [query] = useHeaderSearch("calibration", "Search devices, make, model, serial no...");

  const [devices, setDevices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [cardFilter, setCardFilter] = useState("all");

  // Add / Edit device
  const [deviceModal, setDeviceModal] = useState(null); // null | { id|null }
  const [deviceForm, setDeviceForm] = useState(EMPTY_DEVICE);
  const deviceInitialRef = useRef(EMPTY_DEVICE);
  // Renewal
  const [renewDevice, setRenewDevice] = useState(null);
  const [renewForm, setRenewForm] = useState(EMPTY_RENEWAL);
  const renewInitialRef = useRef(EMPTY_RENEWAL);
  // Details + history
  const [historyDevice, setHistoryDevice] = useState(null);
  const [history, setHistory] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);

  const fetchDevices = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    try {
      const res = await api.get("/calibration");
      setDevices(res.data?.devices || []);
      setLoadError("");
    } catch (err) {
      setLoadError(errorMessage(err, "Could not load calibration devices."));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => { fetchDevices(); }, [fetchDevices]);
  useRealtime(["calibration"], () => fetchDevices({ silent: true }));

  const activeCard = CARDS.find((c) => c.key === cardFilter) || CARDS[0];
  const visibleDevices = useMemo(() => {
    const q = (query || "").trim().toLowerCase();
    return devices
      .filter(activeCard.match)
      .filter((d) => !q || ["deviceName", "make", "model", "serialNo"].some((k) => String(d[k] || "").toLowerCase().includes(q)));
  }, [devices, activeCard, query]);

  const loadHistory = useCallback(async (deviceId) => {
    setHistoryLoading(true);
    try {
      const res = await api.get(`/calibration/${deviceId}/history`);
      setHistory(res.data?.history || []);
    } catch (err) {
      setHistory([]);
      setFormError(errorMessage(err, "Could not load the calibration history."));
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  // ---------- open / close ----------
  const openAdd = () => {
    setDeviceForm(EMPTY_DEVICE);
    deviceInitialRef.current = EMPTY_DEVICE;
    setFormError("");
    setDeviceModal({ id: null });
  };

  const openEdit = (device) => {
    const values = { ...EMPTY_DEVICE, ...Object.fromEntries(["deviceName", "make", "model", "serialNo"].map((k) => [k, device[k] || ""])) };
    setDeviceForm(values);
    deviceInitialRef.current = values;
    setFormError("");
    setHistoryDevice(null);
    setDeviceModal({ id: device.id });
  };

  const openRenewal = (device) => {
    const initial = suggestedRenewal(device);
    renewInitialRef.current = initial;
    setRenewDevice(device);
    setRenewForm(initial);
    setFormError("");
  };

  const openHistory = (device) => {
    setHistoryDevice(device);
    setHistory([]);
    setFormError("");
    loadHistory(device.id);
  };

  const closeDevice = async (skipConfirm = false) => {
    if (!skipConfirm && JSON.stringify(deviceForm) !== JSON.stringify(deviceInitialRef.current) && !(await confirmDiscard())) return;
    setDeviceModal(null);
    setSaving(false);
  };

  const closeRenewal = async (skipConfirm = false) => {
    if (!skipConfirm && JSON.stringify(renewForm) !== JSON.stringify(renewInitialRef.current) && !(await confirmDiscard())) return;
    setRenewDevice(null);
    setSaving(false);
  };

  const success = (title, text) => Swal.fire({
    title, text, icon: "success", confirmButtonColor: "var(--accent)", timer: 2400, timerProgressBar: true, ...SWAL_THEME,
  });

  // ---------- save ----------
  const isEdit = Boolean(deviceModal?.id);

  const saveDevice = async () => {
    const f = deviceForm;
    const missing = [
      !f.deviceName.trim() && "Device Name",
      !f.make.trim() && "Make",
      !f.model.trim() && "Model",
      !f.serialNo.trim() && "Serial No",
      !isEdit && !f.validFrom && "Calibrated Validity From",
      !isEdit && !f.validTo && "Calibrated Validity To",
      !isEdit && f.attachments.length === 0 && "Calibration Report",
    ].filter(Boolean);
    if (missing.length) return setFormError(`Please fill in: ${missing.join(", ")}.`);
    if (!isEdit && f.validTo < f.validFrom) return setFormError("Calibrated Validity To cannot be before Validity From.");
    setSaving(true);
    setFormError("");
    const payload = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, typeof v === "string" ? v.trim() : v]));
    try {
      if (isEdit) await api.put(`/calibration/${deviceModal.id}`, payload);
      else await api.post("/calibration", payload);
      await closeDevice(true);
      fetchDevices({ silent: true });
      success(isEdit ? "Device updated" : "Device added", `${payload.deviceName} · ${payload.serialNo}`);
    } catch (err) {
      setSaving(false);
      setFormError(errorMessage(err, "Could not save the device."));
    }
  };

  const saveRenewal = async () => {
    const f = renewForm;
    const missing = [
      !f.validFrom && "New Validity From",
      !f.validTo && "New Validity To",
      f.attachments.length === 0 && "New Calibration Report",
    ].filter(Boolean);
    let problem = "";
    if (missing.length) problem = `Please fill in: ${missing.join(", ")}.`;
    else if (f.validTo < f.validFrom) problem = "New Validity To cannot be before New Validity From.";
    else if (renewDevice.validFrom && f.validFrom < renewDevice.validFrom) {
      problem = `The renewal cannot start before the current calibration (${formatDate(renewDevice.validFrom)}).`;
    }
    if (problem) {
      setFormError(problem);
      Swal.fire({ title: "Cannot renew yet", text: problem, icon: "warning", confirmButtonColor: "var(--accent)", ...SWAL_THEME });
      return;
    }
    setSaving(true);
    setFormError("");
    try {
      await api.post(`/calibration/${renewDevice.id}/renew`, f);
      const name = renewDevice.deviceName;
      await closeRenewal(true);
      fetchDevices({ silent: true });
      success("Calibration renewed", `${name} · valid till ${formatDate(f.validTo)}`);
    } catch (err) {
      setSaving(false);
      const message = errorMessage(err, "Could not renew the calibration.");
      setFormError(message);
      Swal.fire({ title: "Renewal failed", text: message, icon: "error", confirmButtonColor: "var(--accent)", ...SWAL_THEME });
    }
  };

  const deleteDevice = async (device) => {
    const ok = await confirmRemove({
      title: "Delete this device?",
      text: `${device.deviceName} (${device.serialNo}), its full calibration history and all its reports will be removed.`,
      confirmText: "Yes, delete",
    });
    if (!ok) return;
    try {
      await api.delete(`/calibration/${device.id}`);
      setHistoryDevice(null);
      fetchDevices({ silent: true });
    } catch (err) {
      Swal.fire({ title: "Could not delete", text: errorMessage(err, "Please try again."), icon: "error", confirmButtonColor: "var(--accent)", ...SWAL_THEME });
    }
  };

  // ---------- table ----------
  const columns = [
    { key: "deviceName", label: "Device Name" },
    { key: "make", label: "Make" },
    { key: "model", label: "Model" },
    { key: "serialNo", label: "S.No", mono: true },
    { key: "validFrom", label: "Valid From", isDate: true },
    { key: "validTo", label: "Valid To", isDate: true },
    {
      key: "status",
      label: "Status",
      render: (d) => (
        <span className={`cal-status ${STATUS_CLASS[d.status] || ""}`} title={daysText(d)}>
          {d.status}<small>{daysText(d)}</small>
        </span>
      ),
    },
    { key: "attachments", label: "Report", render: (d) => <Report files={d.attachments} /> },
    {
      key: "history",
      label: "History",
      render: (d) => (
        <button type="button" className="cal-link-btn" onClick={() => openHistory(d)}>
          <History size={14} /> {d.calibrationCount || 1}
        </button>
      ),
    },
  ];

  const rowDelete = useRowDelete({
    baseUrl: "/calibration",
    noun: "device",
    describe: (d) => `${d.deviceName} (${d.serialNo}) with its full calibration history and reports`,
    rows: visibleDevices,
    onDeleted: () => fetchDevices({ silent: true }),
    enabled: canDelete,
  });

  const setDeviceField = (key, value) => setDeviceForm((prev) => ({ ...prev, [key]: value }));
  const setRenewField = (key, value) => setRenewForm((prev) => ({ ...prev, [key]: value }));

  return (
    <div className="cal-page">
      <div className="cal-cards" role="group" aria-label="Calibration summary">
        {CARDS.map((card) => {
          const count = devices.filter(card.match).length;
          const active = cardFilter === card.key;
          return (
            <button
              key={card.key}
              type="button"
              className={`cal-card cal-card--${card.key}${active ? " is-active" : ""}`}
              onClick={() => setCardFilter(active && card.key !== "all" ? "all" : card.key)}
              aria-pressed={active}
            >
              <span className="cal-card-label">{card.label}</span>
              <span className="cal-card-value">{loading ? "…" : `${count} tool${count === 1 ? "" : "s"}`}</span>
              <span className="cal-card-detail">{active && card.key !== "all" ? "Showing these · click to show all" : card.detail}</span>
            </button>
          );
        })}
      </div>

      <div className="rmt-toolbar">
        {rowDelete.toolbar}
        {!rowDelete.selectMode && (
          <button type="button" className="rmt-btn-primary" onClick={openAdd}>
            <Plus size={16} /> Add Device
          </button>
        )}
      </div>

      <section className="panel rmt-panel">
        {loading ? (
          <div className="rmt-empty"><Loader2 size={24} className="spin" /><p>Loading devices…</p></div>
        ) : loadError ? (
          <div className="rmt-empty"><p>{loadError}</p></div>
        ) : devices.length === 0 ? (
          <div className="rmt-empty">
            <h3>No devices yet</h3>
            <p>Click “Add Device” to record a tool and its calibration report.</p>
          </div>
        ) : visibleDevices.length === 0 ? (
          <div className="rmt-empty">
            <h3>No matching devices</h3>
            <button type="button" className="cal-link-btn" onClick={() => setCardFilter("all")}>Show all devices</button>
          </div>
        ) : (
          <DataTable
            columns={rowDelete.withSelectColumn(columns)}
            rows={visibleDevices}
            onViewDetails={rowDelete.selectMode ? undefined : openRenewal}
            renderExtraActions={rowDelete.rowDeleteButton}
            actionLabel="Renew"
            actionHeader="Renewal"
            actionIcon={<RefreshCw size={15} />}
          />
        )}
      </section>

      {/* ---------- Add / Edit device ---------- */}
      {deviceModal && (
        <Modal
          title={isEdit ? "Edit Device" : "Add Device"}
          onClose={() => closeDevice()}
          footer={
            <>
              <button type="button" className="rmt-btn-secondary" onClick={() => closeDevice()} disabled={saving}>Cancel</button>
              <button type="button" className="rmt-btn-primary" onClick={saveDevice} disabled={saving}>
                {saving ? <Loader2 size={16} className="spin" /> : <Save size={16} />}
                {saving ? "Saving..." : isEdit ? "Update" : "Save"}
              </button>
            </>
          }
        >
          <form className="rmt-form" onSubmit={(e) => { e.preventDefault(); saveDevice(); }}>
            {formError && <div className="rmt-form-error" role="alert">{formError}</div>}
            <div className="rmt-grid">
              <label className="rmt-field rmt-span2">
                <span>Device Name <b className="rmt-req">*</b></span>
                <input value={deviceForm.deviceName} onChange={(e) => setDeviceField("deviceName", e.target.value)} placeholder="e.g. Digital Multimeter" maxLength={200} />
              </label>
              <label className="rmt-field rmt-span2">
                <span>Make <b className="rmt-req">*</b></span>
                <input value={deviceForm.make} onChange={(e) => setDeviceField("make", e.target.value)} placeholder="e.g. Fluke" maxLength={200} />
              </label>
              <label className="rmt-field rmt-span2">
                <span>Model <b className="rmt-req">*</b></span>
                <input value={deviceForm.model} onChange={(e) => setDeviceField("model", e.target.value)} placeholder="e.g. 87V" maxLength={200} />
              </label>
              <label className="rmt-field rmt-span2">
                <span>S.No <b className="rmt-req">*</b></span>
                <input value={deviceForm.serialNo} onChange={(e) => setDeviceField("serialNo", e.target.value)} placeholder="Serial number" maxLength={200} />
              </label>

              {isEdit ? (
                <p className="cal-note rmt-span4">Validity dates and the report change through <strong>Renew</strong>, so every calibration stays in the history.</p>
              ) : (
                <>
                  <div className="rmt-field rmt-span2">
                    <span>Calibrated Validity From <b className="rmt-req">*</b></span>
                    <DatePicker value={deviceForm.validFrom} onChange={(v) => setDeviceField("validFrom", v)} ariaLabel="Select validity from date" popoverZIndex={140000} disabled={saving} />
                  </div>
                  <div className="rmt-field rmt-span2">
                    <span>Calibrated Validity To <b className="rmt-req">*</b></span>
                    <DatePicker value={deviceForm.validTo} onChange={(v) => setDeviceField("validTo", v)} ariaLabel="Select validity to date" popoverZIndex={140000} disabled={saving} />
                  </div>
                  <div className="rmt-field rmt-span4">
                    <span>Calibration Report <b className="rmt-req">*</b></span>
                    <AttachmentsEditor
                      files={deviceForm.attachments}
                      onChange={(files) => setDeviceField("attachments", files)}
                      label="Upload calibration report"
                      hint="PDF, images or scans of the calibration certificate"
                      uploadEndpoint={UPLOAD_ENDPOINT}
                      disabled={saving}
                      compact
                    />
                  </div>
                </>
              )}
            </div>
          </form>
        </Modal>
      )}

      {/* ---------- Renewal ---------- */}
      {renewDevice && (
        <Modal
          title={`Renew Calibration · ${renewDevice.deviceName}`}
          onClose={() => closeRenewal()}
          footer={
            <>
              <button type="button" className="rmt-btn-secondary" onClick={() => closeRenewal()} disabled={saving}>Cancel</button>
              <button type="button" className="rmt-btn-primary" onClick={saveRenewal} disabled={saving}>
                {saving ? <Loader2 size={16} className="spin" /> : <RefreshCw size={16} />}
                {saving ? "Saving..." : "Renew"}
              </button>
            </>
          }
        >
          <form className="rmt-form" onSubmit={(e) => { e.preventDefault(); saveRenewal(); }}>
            {formError && <div className="rmt-form-error" role="alert">{formError}</div>}
            <div className="cal-current">
              <span><strong>{renewDevice.make} {renewDevice.model}</strong> · S.No {renewDevice.serialNo}</span>
              <span>
                Current validity: {formatDate(renewDevice.validFrom)} – {formatDate(renewDevice.validTo)}{" "}
                <span className={`cal-status ${STATUS_CLASS[renewDevice.status] || ""}`}>{renewDevice.status}</span>
              </span>
            </div>
            <div className="rmt-grid">
              <div className="rmt-field rmt-span2">
                <span>New Validity From <b className="rmt-req">*</b></span>
                <DatePicker value={renewForm.validFrom} onChange={(v) => setRenewForm((prev) => ({ ...prev, validFrom: v, validTo: v && (!prev.validTo || prev.validTo < v) ? oneYearFrom(v) : prev.validTo }))} ariaLabel="Select new validity from date" popoverZIndex={140000} disabled={saving} />
              </div>
              <div className="rmt-field rmt-span2">
                <span>New Validity To <b className="rmt-req">*</b></span>
                <DatePicker value={renewForm.validTo} onChange={(v) => setRenewField("validTo", v)} ariaLabel="Select new validity to date" popoverZIndex={140000} disabled={saving} />
              </div>
              <div className="rmt-field rmt-span4">
                <span>New Calibration Report <b className="rmt-req">*</b></span>
                <AttachmentsEditor
                  files={renewForm.attachments}
                  onChange={(files) => setRenewField("attachments", files)}
                  label="Upload new calibration report"
                  hint="The previous report stays in the device's history"
                  uploadEndpoint={UPLOAD_ENDPOINT}
                  disabled={saving}
                  compact
                />
              </div>
            </div>
          </form>
        </Modal>
      )}

      {/* ---------- Details + calibration history ---------- */}
      {historyDevice && (
        <Modal
          wide
          title={`${historyDevice.deviceName} · Calibration History`}
          onClose={() => setHistoryDevice(null)}
          footer={
            <>
              {canDelete && (
                <button type="button" className="rmt-btn-danger" onClick={() => deleteDevice(historyDevice)}>
                  <Trash2 size={16} /> Delete Device
                </button>
              )}
              <button type="button" className="rmt-btn-secondary" onClick={() => openEdit(historyDevice)}>
                <Pencil size={16} /> Edit Details
              </button>
              <button type="button" className="rmt-btn-primary" onClick={() => { const d = historyDevice; setHistoryDevice(null); openRenewal(d); }}>
                <RefreshCw size={16} /> Renew
              </button>
            </>
          }
        >
          <div className="rmt-form">
            {formError && <div className="rmt-form-error" role="alert">{formError}</div>}
            <dl className="cal-details">
              <div><dt>Make</dt><dd>{historyDevice.make}</dd></div>
              <div><dt>Model</dt><dd>{historyDevice.model}</dd></div>
              <div><dt>S.No</dt><dd className="mono">{historyDevice.serialNo}</dd></div>
              <div><dt>Status</dt><dd><span className={`cal-status ${STATUS_CLASS[historyDevice.status] || ""}`}>{historyDevice.status}<small>{daysText(historyDevice)}</small></span></dd></div>
            </dl>

            <h3 className="cal-history-title">Every calibration ({history.length || historyDevice.calibrationCount || 1})</h3>
            {historyLoading ? (
              <div className="rmt-empty"><Loader2 size={22} className="spin" /></div>
            ) : (
              <ol className="cal-history">
                {history.map((h, index) => (
                  <li key={h.id} className={index === 0 ? "is-current" : ""}>
                    <div className="cal-history-head">
                      <strong>{formatDate(h.validFrom)} – {formatDate(h.validTo)}</strong>
                      <span className="cal-history-tag">{index === 0 ? "Current" : h.type === "initial" ? "First calibration" : "Renewal"}</span>
                    </div>
                    <div className="cal-history-meta">
                      Recorded {h.recordedAt ? formatDate(new Date(h.recordedAt).toLocaleDateString("en-CA")) : "—"}{h.recordedBy ? ` by ${h.recordedBy}` : ""}
                    </div>
                    <AttachmentsEditor compact readOnly downloadable files={h.attachments} />
                  </li>
                ))}
              </ol>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
