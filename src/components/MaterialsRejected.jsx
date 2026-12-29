import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Swal from "sweetalert2";
import { Eye, FileText, Loader2, PackageX, Pencil, Plus, Save, Trash2, X } from "lucide-react";
import api from "./Api";
import useRowDelete from "./useRowDelete";
import useRowPdf from "./useRowPdf";
import { formatDate } from "../utils/date";
import SupplierEmailField from "./SupplierEmailField";
import AttachmentsEditor, { entryName, openEntryInNewTab } from "./AttachmentsEditor";
import DataTable from "./DataTable";
import DatePicker from "./DatePicker";
import { SearchableSelect } from "./SearchBar";
import { useRealtime } from "./RealtimeProvider";
import { useAuth } from "../context/Auth";
import confirmRemove from "../utils/confirmRemove";
import "./RmTestingReports.css";

/**
 * Materials Rejected for one model phase.
 * "Add Rejected Material" opens a form: pick the supplier, then one of that
 * supplier's invoices on this phase - its PO details fill in - then the
 * material, how many were rejected, when, and the (mandatory) reason.
 */
const UPLOAD_ENDPOINT = "/rejected-materials/attachments/upload";
const SWAL_THEME = {
  customClass: { popup: "swal-vector-popup" },
  showClass: { popup: "swal-pop-in" },
  hideClass: { popup: "swal-pop-out" },
};

const EMPTY_FORM = {
  supplier: "",
  invoice: "",
  invoiceDate: "",
  po: "",
  poDate: "",
  code: "",
  desc: "",
  make: "",
  qtyInv: "",
  qtyRecv: "",
  rejectedQty: "",
  rejectionDate: "",
  reason: "",
  attachments: [],
};

const itemKey = (po, code) => `${po}\u0000${code}`;
const lower = (v) => String(v || "").toLowerCase();
// Saved values stay visible even if they are no longer in the lists.
const withSaved = (options, value, label) =>
  value && !options.some((o) => lower(o.value) === lower(value)) ? [...options, { value, label: label || value }] : options;
const errorMessage = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

function Files({ files }) {
  if (!files?.length) return null;
  const [first, ...rest] = files;
  return (
    <span className="rmt-files">
      <button type="button" className="rmt-file-link" onClick={() => openEntryInNewTab(first)} title={entryName(first)}>
        <FileText size={14} /> <span>{entryName(first)}</span>
      </button>
      {rest.length > 0 && <span className="rmt-files-more">+{rest.length} more</span>}
    </span>
  );
}

const columns = [
  { key: "rejectionDate", label: "Rejection Date", isDate: true },
  { key: "supplier", label: "Supplier" },
  { key: "invoice", label: "Invoice No" },
  { key: "po", label: "PO No" },
  { key: "code", label: "Item Code", mono: true },
  { key: "desc", label: "Description" },
  { key: "rejectedQty", label: "Rejected Qty" },
  { key: "reason", label: "Reason", render: (row) => <span className="rmt-reason" title={row.reason}>{row.reason}</span> },
  { key: "attachments", label: "Files", render: (row) => <Files files={row.attachments} /> },
];

// One rejection as a PDF: material, supplier, quantities, reason and photos.
const rejectionPdf = (row) => ({
  title: "MATERIAL REJECTION REPORT",
  subtitle: [row.supplier, row.rejectionDate && `Rejected ${formatDate(row.rejectionDate, "")}`].filter(Boolean).join("  -  "),
  fields: [
    { label: "Model", value: row.modelName },
    { label: "Phase", value: row.phaseName },
    { label: "Supplier", value: row.supplier },
    { label: "Invoice No", value: row.invoice },
    { label: "Invoice Date", value: formatDate(row.invoiceDate, "") },
    { label: "PO No", value: row.po },
    { label: "PO Date", value: formatDate(row.poDate, "") },
    { label: "Material Description", value: row.desc },
    { label: "Make", value: row.make },
    { label: "Qty Invoiced", value: row.qtyInv },
    { label: "Qty Received", value: row.qtyRecv },
    { label: "Rejected Qty", value: row.rejectedQty },
    { label: "Rejection Date", value: formatDate(row.rejectionDate, "") },
    { label: "Reason for Rejection", value: row.reason },
    { label: "Supplier Email", value: row.mailStatus === "sent" ? `Sent to ${row.mailTo}${row.mailSentAt ? ` on ${formatDate(row.mailSentAt, "")}` : ""}` : row.mailStatus === "failed" ? `Failed (${row.mailTo || "no address"})` : "Not sent" },
    { label: "Recorded By", value: row.createdByName || row.createdBy },
  ],
  files: row.attachments || [],
  fileName: `material-rejection-${row.supplier || "supplier"}-${row.invoice || row.rejectionDate || "record"}`,
});

export default function MaterialsRejected({ model, phase, modelId, phaseId, readOnly = false }) {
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
  // Supplier email for a new rejection (sent only if Alerts allows it).
  const [mailTo, setMailTo] = useState("");
  const [notifySupplier, setNotifySupplier] = useState(true);
  const initialFormRef = useRef(EMPTY_FORM);

  const [suppliers, setSuppliers] = useState([]);
  const [optionsLoading, setOptionsLoading] = useState(false);

  const fetchRows = useCallback(async ({ silent = false } = {}) => {
    if (!modelId || !phaseId) return;
    if (!silent) setLoading(true);
    try {
      const res = await api.get("/rejected-materials", { params: { modelId, phaseId } });
      setRows(res.data?.rejections || []);
      setLoadError("");
    } catch (err) {
      setLoadError(errorMessage(err, "Could not load rejected materials."));
    } finally {
      if (!silent) setLoading(false);
    }
  }, [modelId, phaseId]);

  useEffect(() => { fetchRows(); }, [fetchRows]);
  useRealtime(["rejected_materials"], () => fetchRows({ silent: true }));

  const loadOptions = useCallback(async () => {
    setOptionsLoading(true);
    try {
      const res = await api.get("/rejected-materials/options", { params: { modelId, phaseId } });
      setSuppliers(res.data?.suppliers || []);
    } catch (err) {
      setSuppliers([]);
      setFormError(errorMessage(err, "Suppliers and invoices could not be loaded. Close the form and try again."));
    } finally {
      setOptionsLoading(false);
    }
  }, [modelId, phaseId]);

  const selectedSupplier = useMemo(
    () => suppliers.find((s) => lower(s.name) === lower(form.supplier)) || null,
    [suppliers, form.supplier]
  );
  const selectedInvoice = useMemo(
    () => selectedSupplier?.invoices?.find((i) => lower(i.invoice) === lower(form.invoice)) || null,
    [selectedSupplier, form.invoice]
  );

  const supplierOptions = useMemo(
    () => withSaved(suppliers.map((s) => ({ value: s.name, label: s.name })), form.supplier),
    [suppliers, form.supplier]
  );
  const invoiceOptions = useMemo(
    () => withSaved(
      (selectedSupplier?.invoices || []).map((i) => ({ value: i.invoice, label: i.invoice })),
      form.invoice
    ),
    [selectedSupplier, form.invoice]
  );
  const itemOptions = useMemo(() => {
    const options = (selectedInvoice?.items || []).map((i) => ({
      value: itemKey(i.po, i.code),
      label: [i.code, i.desc, i.po && `PO ${i.po}`].filter(Boolean).join(" — "),
    }));
    const current = form.code ? itemKey(form.po, form.code) : "";
    return withSaved(options, current, [form.code, form.desc].filter(Boolean).join(" — "));
  }, [selectedInvoice, form.po, form.code, form.desc]);

  const setField = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));

  const fillItem = (prev, item) => ({
    ...prev,
    code: item?.code || "",
    desc: item?.desc || "",
    make: item?.make || "",
    po: item?.po || prev.po,
    poDate: item?.poDate || prev.poDate,
    qtyInv: item?.qtyInv ?? "",
    qtyRecv: item?.qtyRecv ?? "",
  });

  const handleSupplierSelect = (value) => {
    setForm((prev) => ({
      ...prev,
      supplier: value,
      invoice: "", invoiceDate: "", po: "", poDate: "",
      code: "", desc: "", make: "", qtyInv: "", qtyRecv: "",
    }));
  };

  const handleInvoiceSelect = (value) => {
    const inv = selectedSupplier?.invoices?.find((i) => i.invoice === value);
    setForm((prev) => {
      const onePo = inv?.pos?.length === 1 ? inv.pos[0] : null;
      let next = {
        ...prev,
        invoice: value,
        invoiceDate: inv?.date || "",
        po: onePo ? onePo.po : (inv?.pos || []).map((p) => p.po).join(", "),
        poDate: onePo ? onePo.date : "",
        code: "", desc: "", make: "", qtyInv: "", qtyRecv: "",
      };
      // An invoice with a single material needs no second pick.
      if (inv?.items?.length === 1) next = fillItem(next, inv.items[0]);
      return next;
    });
  };

  const handleItemSelect = (value) => {
    const item = selectedInvoice?.items?.find((i) => itemKey(i.po, i.code) === value);
    if (item) setForm((prev) => fillItem(prev, item));
  };

  const openForm = (row, { viewOnly = false } = {}) => {
    const values = row
      ? {
          supplier: row.supplier || "",
          invoice: row.invoice || "",
          invoiceDate: row.invoiceDate || "",
          po: row.po || "",
          poDate: row.poDate || "",
          code: row.code || "",
          desc: row.desc || "",
          make: row.make || "",
          qtyInv: row.qtyInv ?? "",
          qtyRecv: row.qtyRecv ?? "",
          rejectedQty: row.rejectedQty ?? "",
          rejectionDate: row.rejectionDate || "",
          reason: row.reason || "",
          attachments: row.attachments || [],
        }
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
        text: "Your rejected-material changes will be lost unless you save them.",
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

  const qtyLimit = Number(form.qtyRecv) || Number(form.qtyInv) || 0;

  const handleSave = async () => {
    const missing = [
      !form.supplier && "Supplier Name",
      !form.invoice && "Invoice No",
      !form.code && "Material (Item Code)",
      !String(form.rejectedQty).trim() && "Rejected Qty",
      !form.rejectionDate && "Rejection Date",
      !form.reason.trim() && "Reason for Rejection",
    ].filter(Boolean);
    if (missing.length) {
      setFormError(`Please fill in: ${missing.join(", ")}.`);
      return;
    }
    const qty = Number(form.rejectedQty);
    if (!Number.isFinite(qty) || qty <= 0) {
      setFormError("Rejected Qty must be more than 0.");
      return;
    }
    if (qtyLimit && qty > qtyLimit) {
      setFormError(`Rejected Qty cannot be more than the ${qtyLimit} received on this invoice.`);
      return;
    }
    if (!editId && notifySupplier && mailTo.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mailTo.trim())) {
      setFormError("Supplier Email is not a valid email address.");
      return;
    }
    setSaving(true);
    setFormError("");
    const payload = {
      ...form,
      reason: form.reason.trim(),
      rejectedQty: qty,
      modelId,
      phaseId,
      modelName,
      phaseName,
      ...(editId ? {} : { supplierEmail: mailTo.trim(), notifySupplier }),
    };
    try {
      let mail = null;
      if (editId) await api.put(`/rejected-materials/${editId}`, payload);
      else mail = (await api.post("/rejected-materials", payload)).data?.mail || null;
      await closeModal(true);
      fetchRows({ silent: true });
      const mailText = mail?.message || "";
      const mailFailed = mail?.mailStatus === "failed";
      Swal.fire({
        title: editId ? "Rejected material updated" : "Rejected material added",
        text: [`${payload.code} · Invoice ${payload.invoice}`, mailText].filter(Boolean).join("\n\n"),
        icon: mailFailed ? "warning" : "success",
        confirmButtonColor: "var(--accent)",
        // Keep a mail result on screen until it is read.
        ...(mailText ? {} : { timer: 2400, timerProgressBar: true }),
        ...SWAL_THEME,
      });
    } catch (err) {
      setSaving(false);
      setFormError(errorMessage(err, "Could not save the rejected material."));
    }
  };

  const handleDelete = async () => {
    if (!editId) return;
    const ok = await confirmRemove({
      title: "Delete this rejection?",
      text: `${form.code} on invoice ${form.invoice} and its files will be removed.`,
      confirmText: "Yes, delete",
    });
    if (!ok) return;
    setSaving(true);
    try {
      await api.delete(`/rejected-materials/${editId}`);
      await closeModal(true);
      fetchRows({ silent: true });
    } catch (err) {
      setSaving(false);
      setFormError(errorMessage(err, "Could not delete the rejected material."));
    }
  };

  const ro = (value, placeholder = "From invoice / PO") => <input value={value ?? ""} readOnly placeholder={placeholder} />;

  const pdfButton = useRowPdf(rejectionPdf);

  const rowDelete = useRowDelete({
    baseUrl: "/rejected-materials",
    noun: "rejected material",
    describe: (row) => `${row.code} · Invoice ${row.invoice}`,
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
              <Plus size={16} /> Add Rejected Material
            </button>
          )}
        </div>
      )}

      <section className="panel rmt-panel">
        {loading ? (
          <div className="rmt-empty"><Loader2 size={24} className="spin" /><p>Loading rejected materials…</p></div>
        ) : loadError ? (
          <div className="rmt-empty"><p>{loadError}</p></div>
        ) : rows.length === 0 ? (
          <div className="rmt-empty">
            <PackageX size={30} aria-hidden="true" />
            <h3>No materials rejected yet</h3>
            <p>{canEdit ? "Click “Add Rejected Material” to record one for this phase." : "No material has been rejected for this phase."}</p>
          </div>
        ) : (
          <DataTable
            columns={rowDelete.withSelectColumn(columns)}
            rows={rows}
            onViewDetails={rowDelete.selectMode ? undefined : (row) => openForm(row, { viewOnly: !canEdit })}
            actionLabel={canEdit ? "Edit" : "View"}
            actionHeader="Actions"
            renderExtraActions={rowDelete.selectMode ? null : (row) => (
              <>
                {pdfButton(row)}
                {rowDelete.rowDeleteButton?.(row)}
              </>
            )}
            actionIcon={canEdit ? <Pencil size={15} /> : <Eye size={15} />}
          />
        )}
      </section>

      {modalOpen && createPortal(
        <div className="modal-overlay rmt-overlay" onClick={() => closeModal()}>
          <div
            className="modal-container rmt-modal"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Rejected material"
          >
            <div className="modal-header">
              <h2>{isView ? "Rejected Material" : editId ? "Edit Rejected Material" : "Add Rejected Material"}</h2>
              <button type="button" className="modal-close" onClick={() => closeModal()} aria-label="Close">
                <X size={22} />
              </button>
            </div>

            <form className="rmt-form" onSubmit={(e) => { e.preventDefault(); if (!isView) handleSave(); }}>
              {formError && <div className="rmt-form-error" role="alert">{formError}</div>}

              <div className="rmt-grid">
                <label className="rmt-field rmt-span2"><span>Model</span>{ro(modelName, "")}</label>
                <label className="rmt-field rmt-span2"><span>Phase</span>{ro(phaseName, "")}</label>

                <div className="rmt-field rmt-span2">
                  <span>Supplier Name <b className="rmt-req">*</b></span>
                  {isView ? ro(form.supplier) : (
                    <SearchableSelect
                      options={supplierOptions}
                      value={form.supplier}
                      onChange={handleSupplierSelect}
                      placeholder="Select supplier"
                      loading={optionsLoading}
                      emptyMessage="No invoices on this phase yet"
                      disabled={saving}
                      panelZIndex={140000}
                    />
                  )}
                </div>
                <div className="rmt-field">
                  <span>Invoice No <b className="rmt-req">*</b></span>
                  {isView ? ro(form.invoice) : (
                    <SearchableSelect
                      options={invoiceOptions}
                      value={form.invoice}
                      onChange={handleInvoiceSelect}
                      placeholder={form.supplier ? "Select invoice" : "Select a supplier first"}
                      emptyMessage="No invoices for this supplier"
                      disabled={!form.supplier || saving}
                      panelZIndex={140000}
                    />
                  )}
                </div>
                <label className="rmt-field"><span>Invoice Date</span>{ro(form.invoiceDate)}</label>

                <label className="rmt-field rmt-span2"><span>PO No</span>{ro(form.po)}</label>
                <label className="rmt-field rmt-span2"><span>PO Date</span>{ro(form.poDate)}</label>

                <div className="rmt-field rmt-span4">
                  <span>Material (Item Code) <b className="rmt-req">*</b></span>
                  {isView ? ro([form.code, form.desc].filter(Boolean).join(" — ")) : (
                    <SearchableSelect
                      options={itemOptions}
                      value={form.code ? itemKey(form.po, form.code) : ""}
                      onChange={handleItemSelect}
                      placeholder={form.invoice ? "Select material" : "Select an invoice first"}
                      emptyMessage="This invoice has no materials"
                      disabled={!form.invoice || saving}
                      panelZIndex={140000}
                    />
                  )}
                </div>
                <label className="rmt-field rmt-span2"><span>Description</span>{ro(form.desc)}</label>
                <label className="rmt-field"><span>Make</span>{ro(form.make)}</label>
                <label className="rmt-field"><span>Qty Received</span>{ro(form.qtyRecv !== "" ? `${form.qtyRecv} of ${form.qtyInv} invoiced` : "")}</label>

                <label className="rmt-field rmt-span2">
                  <span>Rejected Qty <b className="rmt-req">*</b></span>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={form.rejectedQty}
                    onChange={(e) => setField("rejectedQty", e.target.value)}
                    placeholder={qtyLimit ? `Up to ${qtyLimit}` : "Quantity rejected"}
                    readOnly={isView}
                  />
                </label>
                <div className="rmt-field rmt-span2">
                  <span>Rejection Date <b className="rmt-req">*</b></span>
                  {isView ? ro(form.rejectionDate, "") : (
                    <DatePicker value={form.rejectionDate} onChange={(v) => setField("rejectionDate", v)} ariaLabel="Select rejection date" popoverZIndex={140000} disabled={saving} />
                  )}
                </div>

                <label className="rmt-field rmt-span4">
                  <span>Reason for Rejection <b className="rmt-req">*</b></span>
                  <textarea
                    value={form.reason}
                    onChange={(e) => setField("reason", e.target.value)}
                    placeholder="Why was this material rejected? e.g. failed incoming inspection, damaged in transit, wrong specification"
                    rows={3}
                    maxLength={1000}
                    readOnly={isView}
                    required
                  />
                </label>

                {!editId && !isView && (
                  <SupplierEmailField
                    kind="rejection"
                    supplier={form.supplier}
                    po={form.po}
                    email={mailTo}
                    onEmailChange={setMailTo}
                    notify={notifySupplier}
                    onNotifyChange={setNotifySupplier}
                    disabled={saving}
                  />
                )}

                <div className="rmt-field rmt-span4">
                  <span>Photos / Documents <em>(optional)</em></span>
                  <AttachmentsEditor
                    files={form.attachments}
                    onChange={(files) => setField("attachments", files)}
                    label="Upload photos or documents"
                    hint="Optional · photos of the rejected material, rejection note, PDF ..."
                    uploadEndpoint={UPLOAD_ENDPOINT}
                    readOnly={isView}
                    disabled={saving}
                    compact
                  />
                </div>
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
