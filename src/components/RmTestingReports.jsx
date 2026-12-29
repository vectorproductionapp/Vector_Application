import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Swal from "sweetalert2";
import { Eye, FileText, FlaskConical, Loader2, Pencil, Plus, Save, Trash2, X } from "lucide-react";
import api from "./Api";
import useRowDelete from "./useRowDelete";
import useRowPdf from "./useRowPdf";
import { formatDate } from "../utils/date";
import AttachmentsEditor, { entryName, openEntryInNewTab } from "./AttachmentsEditor";
import DataTable from "./DataTable";
import DatePicker from "./DatePicker";
import { SearchableSelect } from "./SearchBar";
import { useRealtime } from "./RealtimeProvider";
import { useAuth } from "../context/Auth";
import confirmRemove from "../utils/confirmRemove";
import "./RmTestingReports.css";

/**
 * Raw Materials Testing Reports for one model phase.
 * "Add Testing Report" opens a form where Model and Phase are filled in,
 * picking an item code lists only the invoices carrying it, and picking one of
 * those fills in the invoice date, PO, supplier, make and quantities; the report
 * files (PDF, images, ...) are uploaded.
 */
const UPLOAD_ENDPOINT = "/rm-test-reports/attachments/upload";
const SWAL_THEME = {
  customClass: { popup: "swal-vector-popup" },
  showClass: { popup: "swal-pop-in" },
  hideClass: { popup: "swal-pop-out" },
};

const EMPTY_FORM = {
  invoice: "",
  invoiceDate: "",
  po: "",
  poDate: "",
  supplier: "",
  code: "",
  desc: "",
  make: "",
  qty: "",
  qtyInv: "",
  qtyRecv: "",
  testDate: "",
  result: "",
  remarks: "",
  attachments: [],
};

const lineKey = (invoice, po) => `${invoice}\u0000${po}`;
const errorMessage = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

function ReportFiles({ files }) {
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
  { key: "testDate", label: "Test Date", isDate: true },
  { key: "invoice", label: "Invoice No" },
  { key: "po", label: "PO No" },
  { key: "supplier", label: "Supplier" },
  { key: "code", label: "Item Code", mono: true },
  { key: "desc", label: "Description" },
  { key: "qtyRecv", label: "Qty Received", render: (row) => row.qtyRecv ?? row.qty },
  {
    key: "result",
    label: "Result",
    render: (row) => (row.result ? <span className={`rmt-result rmt-result--${row.result.toLowerCase()}`}>{row.result}</span> : ""),
  },
  { key: "attachments", label: "Testing Report", render: (row) => <ReportFiles files={row.attachments} /> },
];

// One testing report as a PDF: material, supplier, quantities, result, and
// the uploaded report files (photos placed in the PDF, others listed).
const testingPdf = (row) => ({
  title: "RAW MATERIAL TESTING REPORT",
  subtitle: [row.supplier, row.testDate && `Tested ${formatDate(row.testDate, "")}`, row.result].filter(Boolean).join("  -  "),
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
    { label: "Qty Received", value: row.qtyRecv ?? row.qty },
    { label: "Test Date", value: formatDate(row.testDate, "") },
    { label: "Result", value: row.result },
    { label: "Remarks", value: row.remarks },
    { label: "Recorded By", value: row.createdByName || row.createdBy },
  ],
  files: row.attachments || [],
  fileName: `testing-report-${row.supplier || "supplier"}-${row.invoice || row.testDate || "record"}`,
});

export default function RmTestingReports({ model, phase, modelId, phaseId, readOnly = false }) {
  const { role } = useAuth();
  const canEdit = !readOnly && ["admin", "coadmin", "production_incharge"].includes(role);
  const canDelete = !readOnly && (role === "admin" || role === "coadmin");
  const modelName = model?.name || "";
  const phaseName = phase?.name || "";

  const [reports, setReports] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [modalOpen, setModalOpen] = useState(false);
  const [editId, setEditId] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const initialFormRef = useRef(EMPTY_FORM);

  const [invoices, setInvoices] = useState([]);
  const [invoicesLoading, setInvoicesLoading] = useState(false);
  const [suppliers, setSuppliers] = useState([]);
  const [suppliersLoading, setSuppliersLoading] = useState(false);

  const fetchReports = useCallback(async ({ silent = false } = {}) => {
    if (!modelId || !phaseId) return;
    if (!silent) setLoading(true);
    try {
      const res = await api.get("/rm-test-reports", { params: { modelId, phaseId } });
      setReports(res.data?.reports || []);
      setLoadError("");
    } catch (err) {
      setLoadError(errorMessage(err, "Could not load testing reports."));
    } finally {
      if (!silent) setLoading(false);
    }
  }, [modelId, phaseId]);

  useEffect(() => { fetchReports(); }, [fetchReports]);
  useRealtime(["rm_test_reports"], () => fetchReports({ silent: true }));

  const loadFormOptions = useCallback(async () => {
    setInvoicesLoading(true);
    setSuppliersLoading(true);
    const [invoiceRes, supplierRes] = await Promise.allSettled([
      api.get("/rm-test-reports/invoice-options", { params: { modelId, phaseId } }),
      api.get("/rm-test-reports/suppliers"),
    ]);
    setInvoices(invoiceRes.status === "fulfilled" ? invoiceRes.value.data?.invoices || [] : []);
    setSuppliers(supplierRes.status === "fulfilled" ? supplierRes.value.data?.suppliers || [] : []);
    setInvoicesLoading(false);
    setSuppliersLoading(false);
    if (invoiceRes.status === "rejected" || supplierRes.status === "rejected") {
      setFormError("Some dropdown lists could not be loaded. Close the form and try again.");
    }
  }, [modelId, phaseId]);

  // Every invoice line on this phase, flattened with its invoice number/date.
  const invoiceLines = useMemo(
    () => invoices.flatMap((inv) => (inv.items || []).map((item) => ({ ...item, invoice: inv.invoice, invoiceDate: inv.date }))),
    [invoices]
  );

  // Step 1: Item Code - one entry per code invoiced on this phase.
  const itemOptions = useMemo(() => {
    const byCode = new Map();
    invoiceLines.forEach((line) => {
      const k = line.code.toLowerCase();
      if (!byCode.has(k)) byCode.set(k, { value: line.code, label: [line.code, line.desc].filter(Boolean).join(" — ") });
    });
    // A saved code that is no longer invoiced on the phase still shows.
    if (form.code && !byCode.has(form.code.toLowerCase())) {
      byCode.set(form.code.toLowerCase(), { value: form.code, label: [form.code, form.desc].filter(Boolean).join(" — ") });
    }
    return Array.from(byCode.values()).sort((a, b) => a.value.localeCompare(b.value, undefined, { numeric: true }));
  }, [invoiceLines, form.code, form.desc]);

  // Step 2: Invoice No - only invoices carrying the chosen item (one entry per PO line).
  const linesForCode = useMemo(
    () => (form.code ? invoiceLines.filter((l) => l.code.toLowerCase() === form.code.toLowerCase()) : []),
    [invoiceLines, form.code]
  );

  const invoiceOptions = useMemo(() => {
    // Show just the invoice number. Only when one invoice carries the item on
    // two POs is the PO added, so the two entries can be told apart.
    const count = new Map();
    linesForCode.forEach((l) => count.set(l.invoice, (count.get(l.invoice) || 0) + 1));
    const options = linesForCode.map((l) => ({
      value: lineKey(l.invoice, l.po),
      label: count.get(l.invoice) > 1 && l.po ? `${l.invoice} (PO ${l.po})` : l.invoice,
    }));
    const current = form.invoice ? lineKey(form.invoice, form.po) : "";
    if (current && !options.some((o) => o.value === current)) {
      options.push({ value: current, label: form.invoice });
    }
    return options;
  }, [linesForCode, form.invoice, form.po]);

  const supplierOptions = useMemo(() => {
    const names = new Map(suppliers.map((s) => [s.toLowerCase(), s]));
    if (form.supplier && !names.has(form.supplier.toLowerCase())) names.set(form.supplier.toLowerCase(), form.supplier);
    return Array.from(names.values()).map((s) => ({ value: s, label: s }));
  }, [suppliers, form.supplier]);

  const setField = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));

  // Picking an invoice line fills in the invoice, its PO details and the
  // quantities; the supplier comes from the PO but can still be changed.
  const fillLine = (prev, line) => ({
    ...prev,
    invoice: line.invoice,
    invoiceDate: line.invoiceDate || "",
    code: line.code,
    desc: line.desc || "",
    make: line.make || "",
    po: line.po || "",
    poDate: line.poDate || "",
    supplier: line.supplier && line.supplier !== "Unknown supplier" ? line.supplier : prev.supplier,
    qty: line.poQty ?? "",
    qtyInv: line.qtyInv ?? "",
    qtyRecv: line.qtyRecv ?? "",
  });

  const CLEARED_INVOICE = { invoice: "", invoiceDate: "", po: "", poDate: "", qty: "", qtyInv: "", qtyRecv: "" };

  const handleItemSelect = (value) => {
    const lines = invoiceLines.filter((l) => l.code === value);
    setForm((prev) => {
      const next = {
        ...prev,
        ...CLEARED_INVOICE,
        code: value,
        desc: lines[0]?.desc || "",
        make: lines[0]?.make || "",
      };
      // Only one invoice carries this item: no second pick needed.
      return lines.length === 1 ? fillLine(next, lines[0]) : next;
    });
  };

  const handleInvoiceSelect = (value) => {
    const line = linesForCode.find((l) => lineKey(l.invoice, l.po) === value);
    if (line) setForm((prev) => fillLine(prev, line));
  };

  const openForm = (row, { viewOnly = false } = {}) => {
    const values = row
      ? {
          invoice: row.invoice || "",
          invoiceDate: row.invoiceDate || "",
          po: row.po || "",
          poDate: row.poDate || "",
          supplier: row.supplier || "",
          code: row.code || "",
          desc: row.desc || "",
          make: row.make || "",
          qty: row.qty ?? "",
          qtyInv: row.qtyInv ?? "",
          qtyRecv: row.qtyRecv ?? "",
          testDate: row.testDate || "",
          result: row.result || "",
          remarks: row.remarks || "",
          attachments: row.attachments || [],
        }
      : EMPTY_FORM;
    setEditId(row ? row.id : null);
    setForm(values);
    initialFormRef.current = values;
    setFormError("");
    setModalOpen(viewOnly ? "view" : "edit");
    if (!viewOnly) loadFormOptions();
  };

  const isView = modalOpen === "view";

  const closeModal = async (skipConfirm = false) => {
    const dirty = !isView && JSON.stringify(form) !== JSON.stringify(initialFormRef.current);
    if (!skipConfirm && dirty) {
      const result = await Swal.fire({
        title: "Discard unsaved changes?",
        text: "Your testing report changes will be lost unless you save them.",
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

  const missing = [
    !form.code && "Item Code",
    !form.invoice && "Invoice No",
    !form.supplier.trim() && "Supplier Name",
    !form.testDate && "Test Date",
    !form.result && "Test Result",
    form.attachments.length === 0 && "Testing Report file",
  ].filter(Boolean);

  const handleSave = async () => {
    if (missing.length) {
      setFormError(`Please fill in: ${missing.join(", ")}.`);
      return;
    }
    setSaving(true);
    setFormError("");
    const payload = {
      ...form,
      supplier: form.supplier.trim(),
      remarks: form.remarks.trim(),
      modelId,
      phaseId,
      modelName,
      phaseName,
    };
    try {
      if (editId) await api.put(`/rm-test-reports/${editId}`, payload);
      else await api.post("/rm-test-reports", payload);
      await closeModal(true);
      fetchReports({ silent: true });
      Swal.fire({
        title: editId ? "Testing report updated" : "Testing report added",
        text: `${payload.code} · PO ${payload.po}`,
        icon: "success",
        confirmButtonColor: "var(--accent)",
        timer: 2400,
        timerProgressBar: true,
        ...SWAL_THEME,
      });
    } catch (err) {
      setSaving(false);
      setFormError(errorMessage(err, "Could not save the testing report."));
    }
  };

  const handleDelete = async () => {
    if (!editId) return;
    const ok = await confirmRemove({
      title: "Delete this testing report?",
      text: `${form.code} on PO ${form.po} and its uploaded files will be removed.`,
      confirmText: "Yes, delete",
    });
    if (!ok) return;
    setSaving(true);
    try {
      await api.delete(`/rm-test-reports/${editId}`);
      await closeModal(true);
      fetchReports({ silent: true });
    } catch (err) {
      setSaving(false);
      setFormError(errorMessage(err, "Could not delete the testing report."));
    }
  };

  const disabled = isView || saving;

  const pdfButton = useRowPdf(testingPdf);

  const rowDelete = useRowDelete({
    baseUrl: "/rm-test-reports",
    noun: "testing report",
    describe: (row) => `${row.code} · Invoice ${row.invoice}`,
    rows: reports,
    onDeleted: () => fetchReports({ silent: true }),
    enabled: canDelete,
  });

  return (
    <>
      {(canEdit || rowDelete.toolbar) && (
        <div className="rmt-toolbar">
          {rowDelete.toolbar}
          {canEdit && !rowDelete.selectMode && (
            <button type="button" className="rmt-btn-primary" onClick={() => openForm(null)}>
              <Plus size={16} /> Add Testing Report
            </button>
          )}
        </div>
      )}

      <section className="panel rmt-panel">
        {loading ? (
          <div className="rmt-empty"><Loader2 size={24} className="spin" /><p>Loading testing reports…</p></div>
        ) : loadError ? (
          <div className="rmt-empty"><p>{loadError}</p></div>
        ) : reports.length === 0 ? (
          <div className="rmt-empty">
            <FlaskConical size={30} aria-hidden="true" />
            <h3>No testing reports yet</h3>
            <p>{canEdit ? "Click “Add Testing Report” to upload the first one for this phase." : "No raw material has been tested for this phase yet."}</p>
          </div>
        ) : (
          <DataTable
            columns={rowDelete.withSelectColumn(columns)}
            rows={reports}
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
            className="modal-container rmt-modal"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Testing report"
          >
            <div className="modal-header">
              <h2>{isView ? "Testing Report" : editId ? "Edit Testing Report" : "Add Testing Report"}</h2>
              <button type="button" className="modal-close" onClick={() => closeModal()} aria-label="Close">
                <X size={22} />
              </button>
            </div>

            <form className="rmt-form" onSubmit={(e) => { e.preventDefault(); if (!isView) handleSave(); }}>
              {formError && <div className="rmt-form-error" role="alert">{formError}</div>}

              <div className="rmt-grid">
                <label className="rmt-field rmt-span2">
                  <span>Model</span>
                  <input value={modelName} readOnly />
                </label>
                <label className="rmt-field rmt-span2">
                  <span>Phase</span>
                  <input value={phaseName} readOnly />
                </label>

                <div className="rmt-field rmt-span2">
                  <span>Item Code</span>
                  {isView ? (
                    <input value={form.code} readOnly />
                  ) : (
                    <SearchableSelect
                      options={itemOptions}
                      value={form.code}
                      onChange={handleItemSelect}
                      placeholder="Select item code"
                      loading={invoicesLoading}
                      emptyMessage="No materials invoiced on this phase yet"
                      disabled={saving}
                      panelZIndex={140000}
                    />
                  )}
                </div>
                <label className="rmt-field rmt-span2">
                  <span>Description</span>
                  <input value={form.desc} readOnly placeholder="From item" />
                </label>

                <div className="rmt-field rmt-span2">
                  <span>Invoice No</span>
                  {isView ? (
                    <input value={form.invoice} readOnly />
                  ) : (
                    <SearchableSelect
                      options={invoiceOptions}
                      value={form.invoice ? lineKey(form.invoice, form.po) : ""}
                      onChange={handleInvoiceSelect}
                      placeholder={form.code ? "Select invoice" : "Select an item code first"}
                      emptyMessage="No invoice carries this item"
                      disabled={!form.code || saving}
                      panelZIndex={140000}
                    />
                  )}
                </div>
                <label className="rmt-field rmt-span2">
                  <span>Invoice Date</span>
                  <input value={form.invoiceDate} readOnly placeholder="From invoice" />
                </label>

                <label className="rmt-field">
                  <span>PO No</span>
                  <input value={form.po} readOnly placeholder="From invoice" />
                </label>
                <label className="rmt-field">
                  <span>PO Date</span>
                  <input value={form.poDate} readOnly placeholder="From PO" />
                </label>
                <div className="rmt-field rmt-span2">
                  <span>Supplier Name</span>
                  {isView ? (
                    <input value={form.supplier} readOnly />
                  ) : (
                    <SearchableSelect
                      options={supplierOptions}
                      value={form.supplier}
                      onChange={(value) => setField("supplier", value)}
                      placeholder="From PO, or select / type"
                      loading={suppliersLoading}
                      emptyMessage="Type a name to add it"
                      allowCustomValue
                      disabled={saving}
                      panelZIndex={140000}
                    />
                  )}
                </div>

                <label className="rmt-field rmt-span2">
                  <span>Make</span>
                  <input value={form.make} readOnly placeholder="From PO" />
                </label>
                <label className="rmt-field rmt-span2">
                  <span>Qty Received</span>
                  <input
                    value={form.qtyRecv !== "" && form.qtyRecv != null ? `${form.qtyRecv} of ${form.qtyInv} invoiced` : form.qty !== "" ? `PO qty ${form.qty}` : ""}
                    readOnly
                    placeholder="From invoice"
                  />
                </label>

                <div className="rmt-field rmt-span2">
                  <span>Test Date</span>
                  {isView ? (
                    <input value={form.testDate} readOnly />
                  ) : (
                    <DatePicker value={form.testDate} onChange={(v) => setField("testDate", v)} ariaLabel="Select test date" popoverZIndex={140000} disabled={saving} />
                  )}
                </div>
                <div className="rmt-field rmt-span2">
                  <span>Test Result</span>
                  <div className="rmt-result-toggle" role="radiogroup" aria-label="Test result">
                    {["Pass", "Fail"].map((option) => (
                      <button
                        key={option}
                        type="button"
                        role="radio"
                        aria-checked={form.result === option}
                        className={`rmt-result-option rmt-result-option--${option.toLowerCase()}${form.result === option ? " active" : ""}`}
                        onClick={() => setField("result", option)}
                        disabled={disabled}
                      >
                        {option}
                      </button>
                    ))}
                  </div>
                </div>

                <label className="rmt-field rmt-span4">
                  <span>Remarks <em>(optional)</em></span>
                  <input
                    value={form.remarks}
                    onChange={(e) => setField("remarks", e.target.value)}
                    placeholder="e.g. tested at incoming inspection"
                    readOnly={isView}
                    maxLength={500}
                  />
                </label>

                <div className="rmt-field rmt-span4">
                  <span>Testing Report</span>
                  <AttachmentsEditor
                    files={form.attachments}
                    onChange={(files) => setField("attachments", files)}
                    label="Upload testing report"
                    hint="PDF, images, scans or documents · photos are compressed automatically"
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
