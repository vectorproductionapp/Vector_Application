import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Swal from "sweetalert2";
import { Eye, Loader2, Pencil, Plus, Save, Star, Trash2, X } from "lucide-react";
import api from "./Api";
import useRowDelete from "./useRowDelete";
import useRowPdf from "./useRowPdf";
import { formatDate } from "../utils/date";
import SupplierEmailField from "./SupplierEmailField";
import DataTable from "./DataTable";
import { MultiSelectDropdown, SearchableSelect } from "./SearchBar";
import { useRealtime } from "./RealtimeProvider";
import { useAuth } from "../context/Auth";
import confirmRemove from "../utils/confirmRemove";
import "./RmTestingReports.css";

/**
 * Supplier Rating for one model phase: Model and Phase are filled in, the
 * supplier and then one of its POs are picked from the phase's PO Details,
 * and the PO is rated 1-5 stars. Each PO is rated once; edit to change it.
 */
const MAX_STARS = 5;
const STAR_LABELS = ["", "Poor", "Fair", "Good", "Very good", "Excellent"];
const SWAL_THEME = {
  customClass: { popup: "swal-vector-popup" },
  showClass: { popup: "swal-pop-in" },
  hideClass: { popup: "swal-pop-out" },
};

// `pos` is the Add form's multi-select (one rating record per PO); Edit keeps `po`.
const EMPTY_FORM = { supplier: "", po: "", poDate: "", pos: [], rating: 0, remarks: "" };

const lower = (v) => String(v || "").toLowerCase();
const errorMessage = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

export function StarDisplay({ value, size = 15 }) {
  const rating = Math.round(Number(value) || 0);
  return (
    <span className="srt-stars" role="img" aria-label={`${rating} out of ${MAX_STARS} stars`} title={`${rating} / ${MAX_STARS}`}>
      {Array.from({ length: MAX_STARS }, (_, i) => (
        <Star key={i} size={size} className={i < rating ? "srt-star on" : "srt-star"} aria-hidden="true" />
      ))}
    </span>
  );
}

function StarInput({ value, onChange, disabled }) {
  const [hover, setHover] = useState(0);
  const shown = hover || value;
  return (
    <div className="srt-star-input" role="radiogroup" aria-label="Rating" onMouseLeave={() => setHover(0)}>
      {Array.from({ length: MAX_STARS }, (_, i) => {
        const stars = i + 1;
        return (
          <button
            key={stars}
            type="button"
            role="radio"
            aria-checked={value === stars}
            aria-label={`${stars} star${stars === 1 ? "" : "s"} - ${STAR_LABELS[stars]}`}
            className={`srt-star-btn${stars <= shown ? " on" : ""}`}
            onClick={() => onChange(stars)}
            onMouseEnter={() => !disabled && setHover(stars)}
            onFocus={() => !disabled && setHover(stars)}
            onBlur={() => setHover(0)}
            disabled={disabled}
          >
            <Star size={28} aria-hidden="true" />
          </button>
        );
      })}
      <span className="srt-star-caption">{shown ? `${shown} / ${MAX_STARS} · ${STAR_LABELS[shown]}` : "Click a star to rate"}</span>
    </div>
  );
}

const columns = [
  { key: "supplier", label: "Supplier" },
  { key: "po", label: "PO No" },
  { key: "poDate", label: "PO Date", isDate: true },
  { key: "rating", label: "Rating", render: (row) => <StarDisplay value={row.rating} /> },
  { key: "remarks", label: "Remarks", render: (row) => <span className="rmt-reason" title={row.remarks}>{row.remarks}</span> },
  { key: "updatedAt", label: "Rated On", isDate: true },
];

// One rating as a PDF. jsPDF's built-in font has no star glyph, so "4 / 5".
const ratingPdf = (row) => ({
  title: "SUPPLIER RATING REPORT",
  subtitle: [row.supplier, row.po && `PO ${row.po}`, row.rating && `${row.rating} / 5`].filter(Boolean).join("  -  "),
  fields: [
    { label: "Model", value: row.modelName },
    { label: "Phase", value: row.phaseName },
    { label: "Supplier", value: row.supplier },
    { label: "PO No", value: row.po },
    { label: "PO Date", value: formatDate(row.poDate, "") },
    { label: "Rating", value: row.rating ? `${row.rating} / 5 - ${STAR_LABELS[row.rating] || ""}` : "" },
    { label: "Remarks", value: row.remarks },
    { label: "Rated On", value: formatDate(row.updatedAt || row.createdAt, "") },
    { label: "Supplier Email", value: row.mailStatus === "sent" ? `Sent to ${row.mailTo}${row.mailSentAt ? ` on ${formatDate(row.mailSentAt, "")}` : ""}` : row.mailStatus === "failed" ? `Failed (${row.mailTo || "no address"})` : "Not sent" },
    { label: "Rated By", value: row.updatedByName || row.createdByName || row.updatedBy || row.createdBy },
  ],
  fileName: `supplier-rating-${row.supplier || "supplier"}-${row.po || "po"}`,
});

export default function SupplierRating({ model, phase, modelId, phaseId, readOnly = false }) {
  const { role } = useAuth();
  const canEdit = !readOnly && ["admin", "coadmin", "production_incharge"].includes(role);
  const canDelete = !readOnly && (role === "admin" || role === "coadmin");
  const modelName = model?.name || "";
  const phaseName = phase?.name || "";

  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [modalOpen, setModalOpen] = useState(false); // false | "edit" | "view"
  const [editId, setEditId] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  // Supplier email for a new rating (sent only if Alerts allows it).
  const [mailTo, setMailTo] = useState("");
  const [notifySupplier, setNotifySupplier] = useState(true);
  const initialFormRef = useRef(EMPTY_FORM);

  const [suppliers, setSuppliers] = useState([]);
  const [optionsLoading, setOptionsLoading] = useState(false);

  const fetchRows = useCallback(async ({ silent = false } = {}) => {
    if (!modelId || !phaseId) return;
    if (!silent) setLoading(true);
    try {
      const res = await api.get("/supplier-ratings", { params: { modelId, phaseId } });
      setRows(res.data?.ratings || []);
      setLoadError("");
    } catch (err) {
      setLoadError(errorMessage(err, "Could not load supplier ratings."));
    } finally {
      if (!silent) setLoading(false);
    }
  }, [modelId, phaseId]);

  useEffect(() => { fetchRows(); }, [fetchRows]);
  useRealtime(["supplier_ratings"], () => fetchRows({ silent: true }));

  const loadOptions = useCallback(async () => {
    setOptionsLoading(true);
    try {
      const res = await api.get("/supplier-ratings/options", { params: { modelId, phaseId } });
      setSuppliers(res.data?.suppliers || []);
    } catch (err) {
      setSuppliers([]);
      setFormError(errorMessage(err, "Suppliers could not be loaded. Close the form and try again."));
    } finally {
      setOptionsLoading(false);
    }
  }, [modelId, phaseId]);

  const selectedSupplier = useMemo(
    () => suppliers.find((s) => lower(s.name) === lower(form.supplier)) || null,
    [suppliers, form.supplier]
  );

  // POs already rated (other than the one being edited) are not offered again.
  const ratedPos = useMemo(
    () => new Set(rows.filter((r) => r.id !== editId).map((r) => `${lower(r.supplier)}\u0000${lower(r.po)}`)),
    [rows, editId]
  );

  const supplierOptions = useMemo(() => {
    const options = suppliers.map((s) => ({ value: s.name, label: s.name }));
    if (form.supplier && !options.some((o) => lower(o.value) === lower(form.supplier))) {
      options.push({ value: form.supplier, label: form.supplier });
    }
    return options;
  }, [suppliers, form.supplier]);

  const poOptions = useMemo(() => {
    const options = (selectedSupplier?.pos || [])
      .filter((p) => !ratedPos.has(`${lower(form.supplier)}\u0000${lower(p.po)}`))
      .map((p) => ({ value: p.po, label: p.po }));
    if (form.po && !options.some((o) => lower(o.value) === lower(form.po))) {
      options.push({ value: form.po, label: form.po });
    }
    return options;
  }, [selectedSupplier, ratedPos, form.supplier, form.po]);

  const setField = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));

  const handleSupplierSelect = (value) => {
    if (lower(value) === lower(form.supplier)) return;
    setForm((prev) => ({ ...prev, supplier: value, po: "", poDate: "", pos: [] }));
  };

  // Add form: the supplier's POs not rated yet, each ticked on its own.
  const unratedPos = useMemo(
    () => (selectedSupplier?.pos || []).filter((p) => !ratedPos.has(`${lower(form.supplier)}\u0000${lower(p.po)}`)),
    [selectedSupplier, ratedPos, form.supplier]
  );
  const multiPoOptions = useMemo(
    () =>
      unratedPos.map((p) => ({
        value: p.po,
        label: p.po,
        hint: p.date ? formatDate(p.date, "") : "No PO date",
      })),
    [unratedPos]
  );

  const handlePoSelect = (value) => {
    const po = selectedSupplier?.pos?.find((p) => p.po === value);
    setForm((prev) => ({ ...prev, po: value, poDate: po?.date || "" }));
  };

  const openForm = (row, { viewOnly = false } = {}) => {
    const values = row
      ? { supplier: row.supplier || "", po: row.po || "", poDate: row.poDate || "", pos: [], rating: Number(row.rating) || 0, remarks: row.remarks || "" }
      : EMPTY_FORM;
    setEditId(row ? row.id : null);
    setForm(values);
    initialFormRef.current = values;
    setFormError("");
    setMailTo("");
    setNotifySupplier(true);
    setModalOpen(viewOnly ? "view" : "edit");
    if (!viewOnly) loadOptions();
  };

  const isView = modalOpen === "view";

  const closeModal = async (skipConfirm = false) => {
    const dirty = !isView && JSON.stringify(form) !== JSON.stringify(initialFormRef.current);
    if (!skipConfirm && dirty) {
      const result = await Swal.fire({
        title: "Discard unsaved changes?",
        text: "Your rating will be lost unless you save it.",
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
      if (!result.isConfirmed) return;
    }
    setModalOpen(false);
    setSaving(false);
  };

  const handleSave = async () => {
    const missing = [
      !form.supplier && "Supplier",
      (editId ? !form.po : !form.pos.length) && "PO No",
      !form.rating && "Rating",
    ].filter(Boolean);
    if (missing.length) {
      setFormError(`Please fill in: ${missing.join(", ")}.`);
      return;
    }
    if (!editId && notifySupplier && mailTo.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mailTo.trim())) {
      setFormError("Supplier Email is not a valid email address.");
      return;
    }
    setSaving(true);
    setFormError("");
    const { pos, ...fields } = form;
    const payload = {
      ...fields,
      // Add sends every ticked PO; the server saves one rating for each.
      ...(editId ? {} : { pos, po: pos[0] }),
      remarks: form.remarks.trim(),
      modelId,
      phaseId,
      modelName,
      phaseName,
      ...(editId ? {} : { supplierEmail: mailTo.trim(), notifySupplier }),
    };
    try {
      let mail = null;
      if (editId) await api.put(`/supplier-ratings/${editId}`, payload);
      else mail = (await api.post("/supplier-ratings", payload)).data?.mail || null;
      const poText = editId
        ? `PO ${payload.po}`
        : pos.length === 1 ? `PO ${pos[0]}` : `${pos.length} POs (${pos.join(", ")})`;
      await closeModal(true);
      fetchRows({ silent: true });
      const mailText = mail?.message || "";
      Swal.fire({
        title: editId ? "Rating updated" : "Supplier rated",
        text: [`${payload.supplier} · ${poText} · ${payload.rating} / ${MAX_STARS} stars`, mailText].filter(Boolean).join("\n\n"),
        icon: mail?.mailStatus === "failed" ? "warning" : "success",
        confirmButtonColor: "var(--accent)",
        // Keep a mail result on screen until it is read.
        ...(mailText ? {} : { timer: 2400, timerProgressBar: true }),
        ...SWAL_THEME,
      });
    } catch (err) {
      setSaving(false);
      setFormError(errorMessage(err, "Could not save the rating."));
    }
  };

  const handleDelete = async () => {
    if (!editId) return;
    const ok = await confirmRemove({
      title: "Delete this rating?",
      text: `The rating for ${form.supplier} on PO ${form.po} will be removed.`,
      confirmText: "Yes, delete",
    });
    if (!ok) return;
    setSaving(true);
    try {
      await api.delete(`/supplier-ratings/${editId}`);
      await closeModal(true);
      fetchRows({ silent: true });
    } catch (err) {
      setSaving(false);
      setFormError(errorMessage(err, "Could not delete the rating."));
    }
  };

  const pdfButton = useRowPdf(ratingPdf);

  const rowDelete = useRowDelete({
    baseUrl: "/supplier-ratings",
    noun: "rating",
    describe: (row) => `${row.supplier} · PO ${row.po}`,
    rows: rows,
    onDeleted: () => fetchRows({ silent: true }),
    enabled: canDelete,
  });

  return (
    <>
      {(canEdit || rowDelete.toolbar) && (
        <div className="rmt-toolbar">
          {rowDelete.toolbar}
          {canEdit && !rowDelete.selectMode && (
            <button type="button" className="rmt-btn-primary" onClick={() => openForm(null)}>
              <Plus size={16} /> Add Supplier Rating
            </button>
          )}
        </div>
      )}

      <section className="panel rmt-panel">
        {loading ? (
          <div className="rmt-empty"><Loader2 size={24} className="spin" /><p>Loading supplier ratings…</p></div>
        ) : loadError ? (
          <div className="rmt-empty"><p>{loadError}</p></div>
        ) : rows.length === 0 ? (
          <div className="rmt-empty">
            <Star size={30} aria-hidden="true" />
            <h3>No supplier ratings yet</h3>
            <p>{canEdit ? "Click “Add Supplier Rating” to rate a supplier's PO for this phase." : "No supplier has been rated for this phase yet."}</p>
          </div>
        ) : (
          <DataTable
            columns={rowDelete.withSelectColumn(columns)}
            rows={rows}
            onViewDetails={rowDelete.selectMode ? undefined : (row) => openForm(row, { viewOnly: !canEdit })}
            actionLabel={canEdit ? "Edit" : "View"}
            actionHeader="Actions"
            actionIcon={canEdit ? <Pencil size={15} /> : <Eye size={15} />}
            renderExtraActions={rowDelete.selectMode ? null : (row) => (
              <>
                {pdfButton(row)}
                {rowDelete.rowDeleteButton?.(row)}
              </>
            )}
          />
        )}
      </section>

      {modalOpen && createPortal(
        <div className="modal-overlay rmt-overlay" onClick={() => closeModal()}>
          <div
            className="modal-container rmt-modal srt-modal"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Supplier rating"
          >
            <div className="modal-header">
              <h2>{isView ? "Supplier Rating" : editId ? "Edit Supplier Rating" : "Add Supplier Rating"}</h2>
              <button type="button" className="modal-close" onClick={() => closeModal()} aria-label="Close">
                <X size={22} />
              </button>
            </div>

            <form className="rmt-form" onSubmit={(e) => { e.preventDefault(); if (!isView) handleSave(); }}>
              {formError && <div className="rmt-form-error" role="alert">{formError}</div>}

              <div className="rmt-grid">
                <label className="rmt-field rmt-span2"><span>Model</span><input value={modelName} readOnly /></label>
                <label className="rmt-field rmt-span2"><span>Phase</span><input value={phaseName} readOnly /></label>

                <div className="rmt-field rmt-span4">
                  <span>Supplier <b className="rmt-req">*</b></span>
                  {isView ? <input value={form.supplier} readOnly /> : (
                    <SearchableSelect
                      options={supplierOptions}
                      value={form.supplier}
                      onChange={handleSupplierSelect}
                      placeholder="Select supplier"
                      loading={optionsLoading}
                      emptyMessage="No suppliers on this phase's POs"
                      disabled={saving}
                      panelZIndex={140000}
                    />
                  )}
                </div>

                {!editId && !isView ? (
                  <div className="rmt-field rmt-span4">
                    <span>
                      PO No <b className="rmt-req">*</b> <em>(select one or more)</em>
                    </span>
                    <MultiSelectDropdown
                      options={multiPoOptions}
                      value={form.pos}
                      onChange={(pos) => setForm((prev) => ({ ...prev, pos }))}
                      placeholder={form.supplier ? "Select one or more POs" : "Select a supplier first"}
                      loading={optionsLoading}
                      emptyMessage={form.supplier ? "All of this supplier's POs are rated" : "Select a supplier first"}
                      disabled={!form.supplier || saving}
                      panelZIndex={140000}
                      noun="POs selected"
                    />
                  </div>
                ) : (
                <>
                <div className="rmt-field rmt-span2">
                  <span>PO No <b className="rmt-req">*</b></span>
                  {isView ? <input value={form.po} readOnly /> : (
                    <SearchableSelect
                      options={poOptions}
                      value={form.po}
                      onChange={handlePoSelect}
                      placeholder={form.supplier ? "Select PO" : "Select a supplier first"}
                      emptyMessage="All of this supplier's POs are rated"
                      disabled={!form.supplier || saving}
                      panelZIndex={140000}
                    />
                  )}
                </div>
                <label className="rmt-field rmt-span2"><span>PO Date</span><input value={form.poDate} readOnly placeholder="From PO" /></label>
                </>
                )}

                <div className="rmt-field rmt-span4">
                  <span>Rating <b className="rmt-req">*</b></span>
                  {isView ? (
                    <span className="srt-view-rating"><StarDisplay value={form.rating} size={24} /> {form.rating} / {MAX_STARS} · {STAR_LABELS[form.rating]}</span>
                  ) : (
                    <StarInput value={form.rating} onChange={(v) => setField("rating", v)} disabled={saving} />
                  )}
                </div>

                <label className="rmt-field rmt-span4">
                  <span>Remarks <em>(optional)</em></span>
                  <textarea
                    value={form.remarks}
                    onChange={(e) => setField("remarks", e.target.value)}
                    placeholder="e.g. delivered on time, good packing, minor quality issues"
                    rows={3}
                    maxLength={1000}
                    readOnly={isView}
                  />
                </label>

                {!editId && !isView && (
                  <SupplierEmailField
                    kind="rating"
                    supplier={form.supplier}
                    po={editId ? form.po : form.pos[0] || ""}
                    email={mailTo}
                    onEmailChange={setMailTo}
                    notify={notifySupplier}
                    onNotifyChange={setNotifySupplier}
                    disabled={saving}
                  />
                )}
              </div>
            </form>

            <div className="modal-footer">
              {editId && canDelete && !isView && (
                <button type="button" className="rmt-btn-danger" onClick={handleDelete} disabled={saving}>
                  <Trash2 size={16} /> Delete
                </button>
              )}
              <button type="button" className="rmt-btn-secondary" onClick={() => closeModal()} disabled={saving}>
                {isView ? "Close" : "Cancel"}
              </button>
              {!isView && (
                <button type="button" className="rmt-btn-primary" onClick={handleSave} disabled={saving}>
                  {saving ? <Loader2 size={16} className="spin" /> : <Save size={16} />}
                  {saving ? "Saving..." : editId ? "Update" : "Save"}
                </button>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
