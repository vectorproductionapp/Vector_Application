import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import api from "../components/Api";
import { useRealtime } from "../components/RealtimeProvider";
import Swal from "sweetalert2";
import {
  Plus,
  X,
  Save,
  Loader2,
  RefreshCw,
  Trash2,
  Check,
  MoreVertical,
  Pencil,
  ArrowLeft,
  FileText,
  GitBranch,
  Layers,
} from "lucide-react";
import { SearchableSelect } from "../components/SearchBar";
import { useHeaderSearch } from "../context/HeaderSearch";
import FilterModal, { countActiveFilters } from "../components/FilterModal";
import ExportPdfButton from "../components/ExportPdfButton";
import DataTable from "../components/DataTable";
import ListPagination from "../components/ListPagination";
import CardPagination, { useCardPagination } from "../components/CardPagination";
import AttachmentsEditor, { attachmentsOf, mergeAttachments } from "../components/AttachmentsEditor";
import ImageStrip from "../components/ImageStrip";
import CardDownloadButton from "../components/CardDownloadButton";
import GlobalSearchResults from "../components/GlobalSearchResults";
import { inPhaseNamed, isReference } from "../utils/downloadCardDocuments";
import "../components/ImageAttachment.css";
import { formatDate } from "../utils/date";
import { sortRows } from "../utils/tableSort";
import DatePicker from "../components/DatePicker";
import PhaseBulkEditor from "../components/PhaseBulkEditor";
import DateRangeFilter from "../components/DateRangeFilter";
import "./Model.css";
import "./Invoices.css";
 
const API_BASE_URL = process.env.REACT_APP_API_BASE_URL || "";

// The drill-down this tab was showing, kept across a browser refresh.
const DRILL_KEY = "vector_invoices_drill";
const readDrill = (key) => {
  try {
    return JSON.parse(sessionStorage.getItem(key) || "null") || null;
  } catch {
    return null;
  }
};
const writeDrill = (key, value) => {
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch {
    /* storage unavailable */
  }
};
const PAGE_SIZE = 10;
 
// ---------- Inlined SweetAlert2 theme (same look as Daily Production 
// rounded popup, fade+scale, auto-closing-on-success  styled via the
// .swal-vector-popup / .swal-pop-in / .swal-pop-out classes already
// defined globally). ----------
const SWAL_THEME = {
  customClass: { popup: "swal-vector-popup" },
  showClass: { popup: "swal-pop-in" },
  hideClass: { popup: "swal-pop-out" },
};
 
const swalConfirm = ({ title, text, confirmText = "Yes, delete it" }) =>
  Swal.fire({
    title,
    text,
    icon: "warning",
    showCancelButton: true,
    confirmButtonText: confirmText,
    cancelButtonText: "Cancel",
    confirmButtonColor: "var(--accent)",
    cancelButtonColor: "var(--bg-surface-alt)",
    reverseButtons: true,
    focusCancel: true,
    ...SWAL_THEME,
  });
 
const swalSuccess = (title, text) =>
  Swal.fire({
    title,
    text,
    icon: "success",
    confirmButtonColor: "var(--accent)",
    timer: 2400,
    timerProgressBar: true,
    ...SWAL_THEME,
  });
 
const swalError = (title, text) =>
  Swal.fire({
    title,
    text,
    icon: "error",
    confirmButtonColor: "var(--accent)",
    ...SWAL_THEME,
  });
 
const columns = [
  { key: "phase", label: "Phase" },
  { key: "invoice", label: "Invoice No", mono: true },
  { key: "date", label: "Invoice Date", isDate: true },
  { key: "po", label: "PO No", mono: true },
  { key: "code", label: "Item Code", mono: true },
  { key: "desc", label: "Item Description" },
  { key: "qtyInv", label: "Qty Invoiced" },
  { key: "qtyRecv", label: "Qty Received" },
  { key: "verifiedBy", label: "Verified By" },
];
const INVOICE_FILTER_FIELDS = columns.filter((column) => ["phase", "date", "po", "verifiedBy"].includes(column.key));
 
// Fields shown in the View modal (mirrors DailyProduction's DETAIL_FIELDS).
const DETAIL_FIELDS = [
  { key: "phase", label: "Phase" },
  { key: "invoice", label: "Invoice No" },
  { key: "date", label: "Invoice Date", isDate: true },
  { key: "po", label: "PO No" },
  { key: "code", label: "Item Code" },
  { key: "desc", label: "Item Description" },
  { key: "qtyInv", label: "Qty Invoiced" },
  { key: "qtyRecv", label: "Qty Received" },
  { key: "verifiedBy", label: "Verified By" },
];
 
const emptyInvoiceForm = {
  id: null,
  invoice: "",
  date: "",
  modelId: "",
  phaseId: "",
  phase: "",
  po: "",
  code: "",
  desc: "",
  qtyInv: "",
  qtyRecv: "",
  verifiedBy: "",
  attachments: [],
};

// Keep the selected invoice and PO context while preparing the next item.
const nextInvoiceLineForm = (values) => ({
  ...emptyInvoiceForm,
  invoice: values.invoice,
  date: values.date,
  modelId: values.modelId,
  phaseId: values.phaseId,
  phase: values.phase,
  po: values.po,
  verifiedBy: values.verifiedBy,
});
 
const REQUIRED_FIELDS = [
  { name: "invoice", label: "Invoice No" },
  { name: "date", label: "Invoice Date" },
  { name: "phase", label: "Phase" },
  { name: "po", label: "PO No" },
  { name: "code", label: "Item Code" },
  { name: "desc", label: "Item Description" },
  { name: "qtyInv", label: "Qty Invoiced" },
  { name: "qtyRecv", label: "Qty Received" },
  { name: "verifiedBy", label: "Verified By" },
];
 
function validateInvoiceForm(values) {
  const missing = REQUIRED_FIELDS.filter(
    ({ name }) => !String(values[name] ?? "").trim()
  );
 
  if (missing.length) {
    return `Please fill in: ${missing.map((field) => field.label).join(", ")}.`;
  }
 
  if (values.qtyInv && Number.isNaN(Number(values.qtyInv))) {
    return "Qty Invoiced must be a number.";
  }
 
  if (values.qtyRecv && Number.isNaN(Number(values.qtyRecv))) {
    return "Qty Received must be a number.";
  }
 
  return null;
}
 
// Mirrors the server's comparison (backend/invoice.py `_normalize_key`): the
// same number typed with different case or padding is one invoice, which is how
// the card view already groups them.
function normalizeInvoiceKey(value) {
  return String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}
 
// Quantities compare by value here too, so `5` and `5.0` are the same entry.
function normalizeQty(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? String(parsed) : raw.toLowerCase();
}
 
// Every invoice number the loaded cards already know about, so a number that
// is taken can be caught before anything is posted.
function knownInvoiceNumbers(cards) {
  const numbers = new Map();
  (cards || []).forEach((card) => {
    (card?.invoices || []).forEach((invoice) => {
      const key = normalizeInvoiceKey(invoice?.invoice);
      if (key) numbers.set(key, invoice.invoice);
    });
  });
  return numbers;
}
 
// What makes two item blocks one entry rather than two: same item, same PO,
// same quantities. Different quantities are two genuine deliveries.
function lineIdentity(line) {
  return [
    normalizeInvoiceKey(line?.po),
    normalizeInvoiceKey(line?.code),
    normalizeQty(line?.qtyInv),
    normalizeQty(line?.qtyRecv),
  ].join("|");
}
 
// "Add item" can leave two blocks holding the same entry. Catching it before
// the save keeps the user from having to undo half a saved invoice.
function findDuplicateItemBlock(lines) {
  const firstIndexByIdentity = new Map();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const identity = lineIdentity(line);
    const firstIndex = firstIndexByIdentity.get(identity);
    if (firstIndex !== undefined) {
      return `Items ${firstIndex + 1} and ${index + 1} are the same entry: ${line.code} for ${line.qtyInv} invoiced on ${line.po}. Change one of them or remove it.`;
    }
    firstIndexByIdentity.set(identity, index);
  }
  return null;
}
 
function newSubmissionId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `sub-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
 
function formatDetailValue(field, row) {
  const raw = row?.[field.key];
  if (raw === null || raw === undefined || String(raw).trim() === "") {
    return "Not Provided";
  }
  return field.isDate ? formatDate(raw, "Not Provided") : String(raw);
}
 
// ---------- Friendly error extraction for network/API failures ----------
function extractErrorMessage(err, fallback) {
  if (err?.response?.data?.message) return err.response.data.message;
  if (err?.message === "Network Error") {
    return "Can't reach the server. Please check your connection and try again.";
  }
  if (err?.code === "ECONNABORTED") {
    return "The request timed out. Please try again.";
  }
  return err?.message || fallback;
}
 
function getRowId(row) {
  return row?._id || row?.id || null;
}
 
export default function Invoices() {
  // One entry per filterable field; a missing key means "All" for that field.
  const [rowFilters, setRowFilters] = useState({});
  const [rows, setRows] = useState([]);
  // Every invoice matching the active search/filters/date range, not just the
  // page on screen. Used only by the export so a filtered export is complete.
  const [exportRows, setExportRows] = useState([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE);
  const [totalPages, setTotalPages] = useState(1);
  const [totalCount, setTotalCount] = useState(0);

  // ---------- Invoice date range filter ----------
  // The pickers hold a draft; only the Apply button promotes it to the applied
  // values the request is built from, so half-typed dates never refetch.
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [appliedFromDate, setAppliedFromDate] = useState("");
  const [appliedToDate, setAppliedToDate] = useState("");
  const [dateRangeError, setDateRangeError] = useState("");
 
  // ---------- Invoice list loading/error state ----------
  const [rowsLoading, setRowsLoading] = useState(false);
  const [rowsError, setRowsError] = useState("");
 
  // ---------- Card drill-down: model -> phase -> invoice -> line items ----------
  const [phaseCards, setPhaseCards] = useState([]);
  const [models, setModels] = useState([]);
  const [cardsLoading, setCardsLoading] = useState(false);
  const [cardsError, setCardsError] = useState("");
  const [selectedModelKey, setSelectedModelKey] = useState(() => readDrill(DRILL_KEY)?.modelKey ?? null);
  const [selectedModelName, setSelectedModelName] = useState(() => readDrill(DRILL_KEY)?.modelName ?? null);
  const [selectedPhase, setSelectedPhase] = useState(() => {
    const drill = readDrill(DRILL_KEY);
    return drill?.modelKey ? drill.phase ?? null : null;
  });
  const [selectedPhaseId, setSelectedPhaseId] = useState(() => {
    const drill = readDrill(DRILL_KEY);
    return drill?.modelKey ? drill.phaseId ?? null : null;
  });
  const [selectedInvoice, setSelectedInvoice] = useState(() => {
    const drill = readDrill(DRILL_KEY);
    return drill?.modelKey ? drill.invoice ?? null : null;
  });

  // One search box in the header serves every level of the drill-down: the
  // phase grid, the invoice grid inside a phase, and the line-item table inside
  // an invoice. Declared here because the placeholder depends on the two
  // selections above, and before every consumer further down the component.
  const searchPlaceholder = selectedInvoice
    ? "Search Invoices..."
    : selectedPhase
      ? "Search invoices in this phase..."
      : selectedModelKey
        ? "Search phases, invoices or PO numbers..."
        : "Search models, phases, invoices or PO numbers...";
  const [query, setQuery] = useHeaderSearch("invoices", searchPlaceholder, true);

  useEffect(() => {
    writeDrill(
      DRILL_KEY,
      selectedModelKey
        ? { modelKey: selectedModelKey, modelName: selectedModelName, phase: selectedPhase, phaseId: selectedPhaseId, invoice: selectedInvoice }
        : null
    );
  }, [selectedModelKey, selectedModelName, selectedPhase, selectedPhaseId, selectedInvoice]);

  // Clicking "Invoices" in the sidebar re-opens the phase card grid.
  useEffect(() => {
    const resetDrill = () => {
      setSelectedPhase(null);
      setSelectedPhaseId(null);
      setSelectedInvoice(null);
      setSelectedModelKey(null);
      setSelectedModelName(null);
    };
    window.addEventListener("vector:invoices-reset", resetDrill);
    return () => window.removeEventListener("vector:invoices-reset", resetDrill);
  }, []);
  const [filterOptions, setFilterOptions] = useState({});
 
  const [modalOpen, setModalOpen] = useState(false);
  const [isEditMode, setIsEditMode] = useState(false);
  const [closing, setClosing] = useState(false);
  const [formValues, setFormValues] = useState(emptyInvoiceForm);
  const [itemDrafts, setItemDrafts] = useState([]);
  // One set of files for the whole invoice number, shared by every item line.
  const [invoiceAttachments, setInvoiceAttachments] = useState([]);
  const lastItemRef = useRef(null);
  const formRef = useRef(null);
  const initialFormValuesRef = useRef(emptyInvoiceForm);
  // One id per form session, carried by every item block of a single save. The
  // server uses it to tell "another line of the invoice I just created" apart
  // from "a second invoice reusing that number".
  const submissionIdRef = useRef("");
// Item blocks count as unsaved work too, now that Edit uses them as well.
const initialItemDraftsRef = useRef([]);
const initialAttachmentsRef = useRef([]);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [boqPhases, setBoqPhases] = useState([]);
  const [boqPhasesLoading, setBoqPhasesLoading] = useState(false);
  const [boqPhasesError, setBoqPhasesError] = useState("");
  const [invoicePoLines, setInvoicePoLines] = useState([]);
  const [invoicePoLinesLoading, setInvoicePoLinesLoading] = useState(false);
  const [invoicePoLinesError, setInvoicePoLinesError] = useState("");
 
  // ---------- View modal (read-only detail popup, same shape as
  // Daily Production's details popup, with an Edit button that hands
  // off to the existing Add/Edit form modal) ----------
  const [viewRow, setViewRow] = useState(null);
  const [viewOpen, setViewOpen] = useState(false);
  const [viewClosing, setViewClosing] = useState(false);
 
  // ---------- Bulk select / delete (same pattern as Daily Production) ----------
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef(null);
 
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);
 
  // ---------- Card grid (one card per phase) that opens the drill-down ----------
  const fetchPhaseCards = useCallback(async () => {
    setCardsLoading(true);
    setCardsError("");
    try {
      const [groupResponse, modelResponse] = await Promise.all([
        api.get(`${API_BASE_URL}/invoices/groups`),
        api.get(`${API_BASE_URL}/models`, { __vectorNoCache: true }),
      ]);
      if (!groupResponse.data.success) {
        throw new Error(groupResponse.data.message || "Failed to load phase cards");
      }
      if (!modelResponse.data.success) {
        throw new Error(modelResponse.data.message || "Failed to load models");
      }
      setModels(modelResponse.data.models || []);
      setPhaseCards((groupResponse.data.phases || []).map((card) => ({
        ...card,
        modelKey: card.modelId || "__unassigned__",
      })));
    } catch (err) {
      setCardsError(extractErrorMessage(err, "Failed to load phase cards."));
    } finally {
      setCardsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchPhaseCards();
  }, [fetchPhaseCards]);

  // ---------- Fetch Invoices from the backend (initial load + post-save refresh) ----------
  // An inverted range would silently return nothing, so it is rejected outright.
  useEffect(() => {
    setDateRangeError(
      fromDate && toDate && toDate < fromDate ? "End Date cannot be earlier than Start Date." : ""
    );
  }, [fromDate, toDate]);

  const isDateRangeActive = Boolean(
    appliedFromDate || appliedToDate
  );

  const fetchInvoices = useCallback(async ({ silent = false, targetPage } = {}) => {
    // Line items only exist once a phase card and an invoice card were opened.
    if (!selectedPhase || !selectedInvoice) return;
    if (!silent) setRowsLoading(false);
    setRowsError("");
    const pageToFetch = targetPage ?? page;
    try {
      // Card scope first, then the toolbar's filters.  The API accepts
      // repeated filterField/filterValue pairs and matches them ignoring case.
      const params = new URLSearchParams();
      params.set("page", String(pageToFetch));
      params.set("limit", String(pageSize));
      const search = query.trim();
      if (search) params.set("q", search);
      const pairs = [
        ["phase", selectedPhase],
        ["invoice", selectedInvoice],
      ];
      if (selectedModelKey && selectedModelKey !== "__unassigned__") pairs.push(["modelId", selectedModelKey]);
      if (selectedPhaseId) pairs.push(["phaseId", selectedPhaseId]);
      INVOICE_FILTER_FIELDS.forEach((field) => {
        const selected = rowFilters[field.key];
        if (String(selected ?? "") !== "") pairs.push([field.key, String(selected)]);
      });
      pairs.forEach(([field, value]) => {
        if (value === null || value === undefined || value === "") return;
        params.append("filterField", field);
        params.append("filterValue", value);
      });

      // Invoice Date range. `dateField` names the column because the endpoint
      // supports a range over any of the invoice line's dates.
      if (isDateRangeActive) {
        params.set("dateField", "date");
        if (appliedFromDate) {
          params.append("filterField", "dateFrom");
          params.append("filterValue", appliedFromDate);
        }
        if (appliedToDate) {
          params.append("filterField", "dateTo");
          params.append("filterValue", appliedToDate);
        }
      }

      const res = await api.get(`${API_BASE_URL}/invoices?${params.toString()}`);
      if (!res.data.success) {
        throw new Error(res.data.message || "Failed to load Invoices");
      }
      setRows(res.data.invoices || []);
      // Falls back to the page when an older backend omits the full set.
      setExportRows(res.data.allRows || res.data.invoices || []);
      setFilterOptions(res.data.filterOptions || {});
      const pagination = res.data.pagination;
      if (pagination) {
        setTotalPages(pagination.totalPages || 1);
        setTotalCount(pagination.totalCount || 0);
        if (pagination.page !== pageToFetch) setPage(pagination.page);
      }
    } catch (err) {
      setRowsError(extractErrorMessage(err, "Failed to load Invoices."));
    } finally {
      if (!silent) setRowsLoading(false);
    }
  }, [page, pageSize, query, rowFilters, selectedModelKey, selectedPhase, selectedPhaseId, selectedInvoice, isDateRangeActive, appliedFromDate, appliedToDate]);

  const scopeKey = `${selectedModelKey || ""}::${selectedPhase || ""}:${selectedPhaseId || ""}::${selectedInvoice || ""}`;
  const filterKey = `${query.trim()}::${JSON.stringify(rowFilters)}::${appliedFromDate}:${appliedToDate}`;

  // Scope / filter / page-size changes all refetch; a changed scope or filter
  // also jumps back to page 1 so the user never lands on an empty page.
  useEffect(() => {
    if (!selectedPhase || !selectedInvoice) return;
    setPage(1);
    fetchInvoices({ targetPage: 1 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, filterKey, pageSize]);

  useEffect(() => {
    if (!selectedPhase || !selectedInvoice) return;
    fetchInvoices({ targetPage: page });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);

  const resetFilters = () => {
    setQuery("");
    setRowFilters({});
    setFromDate("");
    setToDate("");
    setAppliedFromDate("");
    setAppliedToDate("");
    setPage(1);
    setSelectMode(false);
    setSelectedIds(new Set());
    setMenuOpen(false);
  };

  const openModel = (card) => {
    setSelectedModelKey(card.id || card.modelKey);
    setSelectedModelName(card.name || card.modelName);
    setSelectedPhase(null);
    setSelectedPhaseId(null);
    setSelectedInvoice(null);
    resetFilters();
  };

  const openPhase = (phaseCard) => {
    setSelectedModelKey(phaseCard.modelKey || selectedModelKey);
    setSelectedModelName(phaseCard.modelName || selectedModelName);
    setSelectedPhase(phaseCard.phase);
    setSelectedPhaseId(phaseCard.phaseId || null);
    setSelectedInvoice(null);
    resetFilters();
  };

  const openInvoice = (invoice) => {
    setSelectedInvoice(invoice);
    resetFilters();
  };

  const backFromInvoice = () => {
    setSelectedInvoice(null);
    resetFilters();
  };

  const backFromPhase = () => {
    setSelectedInvoice(null);
    setSelectedPhase(null);
    setSelectedPhaseId(null);
    resetFilters();
  };

  const backFromModel = () => {
    setSelectedInvoice(null);
    setSelectedPhase(null);
    setSelectedPhaseId(null);
    setSelectedModelKey(null);
    setSelectedModelName(null);
    resetFilters();
  };

  // Mutations refresh the phase cards, and the table too when it is open.
  const refreshData = useCallback(
    async (opts) => {
      await fetchPhaseCards();
      if (selectedPhase && selectedInvoice && opts) await fetchInvoices(opts);

      // The open view modal keeps its own copy, so a file deleted from the
      // attachment manager would still be listed there.
      if (viewOpen && viewRow?.id) {
        try {
          const res = await api.get(`${API_BASE_URL}/invoices/${viewRow.id}`);
          if (res.data?.success) setViewRow(res.data.invoice);
        } catch {
          /* the modal keeps its copy if the refresh fails */
        }
      }
    },
    [fetchPhaseCards, fetchInvoices, selectedPhase, selectedInvoice, viewOpen, viewRow]
  );

  // A save anywhere on this scope arrives as a live-update notice: refresh the
  // phase cards and, when a drill-down is open, the table beneath it.  The
  // view modal refreshes its own copy (handled above), but nothing runs while
  // a form or a bulk delete is in progress.
  useRealtime(["invoices"], () => refreshData({ silent: true }), {
    guard: () => !(modalOpen || saving || bulkDeleting),
  });

  useEffect(() => {
    if (!modalOpen) return undefined;
    let cancelled = false;
    (async () => {
      setBoqPhasesLoading(true);
      setBoqPhasesError("");
      try {
        const res = await api.get(`${API_BASE_URL}/boq/phases`, { __vectorBackground: true });
        if (!res.data.success) throw new Error(res.data.message || "Failed to load phases");
        if (!cancelled) setBoqPhases(res.data.phases || []);
      } catch (err) {
        if (!cancelled) setBoqPhasesError(extractErrorMessage(err, "Failed to load phases"));
      } finally {
        if (!cancelled) setBoqPhasesLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [modalOpen]);

  useEffect(() => {
    if (!modalOpen || !formValues.modelId || !formValues.phaseId) {
      setInvoicePoLines([]);
      return undefined;
    }
    let cancelled = false;
    (async () => {
      setInvoicePoLinesLoading(true);
      setInvoicePoLinesError("");
      try {
        const res = await api.get(`${API_BASE_URL}/po-details/invoice-options`, {
          params: { modelId: formValues.modelId, phaseId: formValues.phaseId },
          __vectorBackground: true,
        });
        if (!res.data.success) throw new Error(res.data.message || "Failed to load PO numbers");
        if (!cancelled) setInvoicePoLines(res.data.poDetails || []);
      } catch (err) {
        if (!cancelled) setInvoicePoLinesError(extractErrorMessage(err, "Failed to load PO numbers"));
      } finally {
        if (!cancelled) setInvoicePoLinesLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [modalOpen, formValues.modelId, formValues.phaseId]);
 
// Search and PageFilter run on the server over every invoice before the page is
  // cut, so its response is authoritative and is shown verbatim.
  const filteredRows = useMemo(() => rows, [rows]);

  // Which column header the user sorted by. DataTable owns the interaction and
  // reports it back, so the export can be written in the order on screen.
  const [tableSort, setTableSort] = useState(null);

  const exportTableRows = useMemo(
    () => sortRows(exportRows, columns, tableSort),
    [exportRows, tableSort]
  );

  const openAddModal = () => {
    setIsEditMode(false);
    initialFormValuesRef.current = emptyInvoiceForm;
    initialItemDraftsRef.current = [];
    initialAttachmentsRef.current = [];
    submissionIdRef.current = newSubmissionId();
    setFormValues(emptyInvoiceForm);
    setItemDrafts([]);
    setInvoiceAttachments([]);
    setFormError("");
    setClosing(false);
    setModalOpen(true);
    setMenuOpen(false);
  };
 
  const openEditModal = (row, invoiceRows = [row], attachments = attachmentsOf(row)) => {
    setIsEditMode(true);
    submissionIdRef.current = newSubmissionId();
    const initialValues = {
      id: row.id,
      invoice: row.invoice || "",
      date: row.date || "",
      modelId: row.modelId || "",
      phaseId: row.phaseId || "",
      phase: row.phase || "",
      po: row.po || "",
      code: row.code || "",
      desc: row.desc || "",
      qtyInv: row.qtyInv || "",
      qtyRecv: row.qtyRecv || "",
      verifiedBy: row.verifiedBy || "",
      attachments,
    };
    initialFormValuesRef.current = initialValues;
    setFormValues(initialValues);
    // Edit uses the same item blocks as Add, so the saved line becomes Item 1
    // and "Add item" can extend the invoice with further lines.
    const savedLines = invoiceRows.map((line) => ({
      id: line.id,
      po: line.po || "",
      code: line.code || "",
      desc: line.desc || "",
      qtyInv: line.qtyInv ?? "",
      qtyRecv: line.qtyRecv ?? "",
      verifiedBy: line.verifiedBy || "",
    }));
    setItemDrafts(savedLines);
    initialItemDraftsRef.current = savedLines;
    setInvoiceAttachments(initialValues.attachments);
    initialAttachmentsRef.current = initialValues.attachments;
    setFormError("");
    setClosing(false);
    setModalOpen(true);

    // List rows only advertise that files exist.  Fetch them so the editor shows
    // the current attachments - otherwise saving would wipe what never loaded.
    if (!attachments.length && row?.hasImage && row?.id) {
      api
        .get(`${API_BASE_URL}/invoices/${row.id}`)
        .then((res) => {
          if (!res.data?.success) return;
          const files = attachmentsOf(res.data.invoice);
          if (!files.length) return;
          setInvoiceAttachments(files);
          initialAttachmentsRef.current = files;
          setFormValues((current) =>
            current.id === row.id ? { ...current, attachments: files } : current
          );
          initialFormValuesRef.current = { ...initialFormValuesRef.current, attachments: files };
        })
        .catch(() => {
          /* attachments are optional; the rest of the form still works */
        });
    }
  };

  const editInvoiceCard = async (invoice) => {
    try {
      const params = new URLSearchParams({ page: "1", limit: "100" });
      if (selectedModelKey && selectedModelKey !== "__unassigned__") {
        params.append("filterField", "modelId");
        params.append("filterValue", selectedModelKey);
      }
      if (selectedPhaseId) {
        params.append("filterField", "phaseId");
        params.append("filterValue", selectedPhaseId);
      } else {
        params.append("filterField", "phase");
        params.append("filterValue", selectedPhase === "Unassigned" ? "" : selectedPhase);
      }
      params.append("filterField", "invoice");
      params.append("filterValue", invoice.invoice);
      const response = await api.get(`${API_BASE_URL}/invoices?${params.toString()}`, { __vectorNoCache: true });
      if (!response.data?.success) {
        throw new Error(response.data?.message || "Failed to load invoice lines for editing.");
      }
      const invoiceRows = response.data.allRows || response.data.invoices || [];
      if (!invoiceRows.length) throw new Error("No invoice lines were found for editing.");
      const attachmentIds = invoiceRows.map((line) => line.id).filter(Boolean);
      const attachmentResponse = await api.get(
        `${API_BASE_URL}/invoices/images?ids=${encodeURIComponent(attachmentIds.join(","))}`,
        { __vectorNoCache: true }
      );
      if (!attachmentResponse.data?.success) {
        throw new Error(attachmentResponse.data?.message || "Failed to load invoice attachments.");
      }
      const attachments = mergeAttachments(
        ...Object.values(attachmentResponse.data.attachments || {})
      );
      openEditModal(invoiceRows[0], invoiceRows, attachments);
    } catch (error) {
      await swalError("Edit failed", extractErrorMessage(error, "Unable to open this invoice for editing."));
    }
  };
 
  const requestClose = async (skipConfirmation = false) => {
    if (closing) return;
    const dirty =
      JSON.stringify(formValues) !== JSON.stringify(initialFormValuesRef.current) ||
      JSON.stringify(itemDrafts) !== JSON.stringify(initialItemDraftsRef.current) ||
      JSON.stringify(invoiceAttachments) !== JSON.stringify(initialAttachmentsRef.current);
    if (skipConfirmation !== true && dirty) {
      const result = await swalConfirm({
        title: "Discard unsaved changes?",
        text: "Your invoice changes will be lost unless you save them.",
        confirmText: "Discard changes",
      });
      if (!result.isConfirmed) return;
    }
    setClosing(true);
    setTimeout(() => {
      setModalOpen(false);
      setClosing(false);
      setFormValues(emptyInvoiceForm);
      setItemDrafts([]);
      setInvoiceAttachments([]);
      setFormError("");
      setIsEditMode(false);
    }, 220);
  };
 
  const handleFormChange = (event) => {
    const { name, value } = event.target;
    // Editing clears a stale "cannot save yet" banner instead of leaving it
    // sitting above fields that are already correct.
    setFormError("");
    // The files belong to one invoice number, so a new number starts without
    // them instead of silently inheriting the previous invoice's files.
    if (name === "invoice" && value.trim() !== String(formValues.invoice || "").trim()) {
      setInvoiceAttachments([]);
    }
    setFormValues((prev) => ({ ...prev, [name]: value }));
  };

  const phaseOptions = useMemo(() => boqPhases.map((item) => ({
    value: `${item.modelId}::${item.phaseId}`,
    label: item.modelName ? `${item.modelName}  ${item.phaseName}` : item.phaseName,
  })), [boqPhases]);

  const phaseSelectValue = formValues.modelId && formValues.phaseId
    ? `${formValues.modelId}::${formValues.phaseId}` : "";

  const poOptions = useMemo(() => [...new Map(invoicePoLines
    .filter((line) => line.po)
    .map((line) => [line.po, { value: line.po, label: line.po }])).values()], [invoicePoLines]);

  // Item codes belong to the PO picked inside each item block, so the option
  // list is derived per item rather than from the (now unused) header PO.
const itemCodeOptionsForPo = useCallback((po) => invoicePoLines
    .filter((line) => line.po === po && line.code)
    .map((line) => ({ value: line.code, label: line.desc ? `${line.code}  ${line.desc}` : line.code })),
  [invoicePoLines]);

  const handlePhaseSelect = (value) => {
    const phase = boqPhases.find((item) => `${item.modelId}::${item.phaseId}` === value);
    setFormError("");
    setInvoicePoLines([]);
    setInvoicePoLinesError("");
    setFormValues((prev) => ({ ...prev, modelId: phase?.modelId || "", phaseId: phase?.phaseId || "",
      phase: phase?.phaseName || "" }));
    // Existing items point at PO lines of the previous phase.
    setItemDrafts([]);
  };

  const handlePageSizeChange = (nextPageSize) => {
    setPageSize(nextPageSize);
    setPage(1);
  };
 
  // ---------- View modal open/close ----------
  const openView = (row) => {
    setViewRow(row);
    setViewClosing(false);
    setViewOpen(true);
    setMenuOpen(false);

    // List rows only advertise that files exist; pull them for the preview.
    if (row?.hasImage && row?.id) {
      api
        .get(`${API_BASE_URL}/invoices/${row.id}`)
        .then((res) => {
          if (!res.data?.success) return;
          const files = attachmentsOf(res.data.invoice);
          if (!files.length) return;
          setViewRow((current) =>
            current && current.id === row.id ? { ...current, attachments: files } : current
          );
        })
        .catch(() => {
          /* attachments are optional; the rest of the modal still works */
        });
    }
  };
 
  const requestCloseView = () => {
    if (viewClosing) return;
    setViewClosing(true);
    setTimeout(() => {
      setViewOpen(false);
      setViewClosing(false);
      setViewRow(null);
    }, 200);
  };
 
  // Edit-from-view hands off to the existing, fully-featured Add/Edit
  // form modal instead of duplicating that logic in a second form.
  const startEditFromView = () => {
    const row = viewRow;
    setViewOpen(false);
    setViewClosing(false);
    setViewRow(null);
    if (row) openEditModal(row);
  };
 
  useEffect(() => {
    if (!viewOpen) return;
    const handleKey = (e) => {
      if (e.key === "Escape") requestCloseView();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewOpen]);
 
  // ---------- Save/Update Invoice record to the backend, then refresh the table ----------
  // ---------- Item blocks (one per invoice line, added on demand) ----------

  const addItemDraft = () => {
    setItemDrafts((previous) => [...previous, nextInvoiceLineForm(formValues)]);
    // Use setTimeout to ensure DOM has updated after state change
    setTimeout(() => {
      // Prefer scrolling the form container directly for reliability
      const form = formRef.current;
      const item = lastItemRef.current;
      if (form && item) {
        const formRect = form.getBoundingClientRect();
        const itemRect = item.getBoundingClientRect();
        const scrollTop = itemRect.top - formRect.top + form.scrollTop - 20; // 20px offset
        form.scrollTo({ top: scrollTop, behavior: "smooth" });
      } else if (item) {
        item.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    }, 50);
  };

  const removeItemDraft = async (index) => {
    const draft = itemDrafts[index];
    const label = [draft?.code, draft?.desc].filter(Boolean).join(" - ");
    const result = await swalConfirm({
      title: "Remove this item?",
      text: `Item ${index + 1}${label ? ` (${label})` : ""} will be removed from this form.`,
      confirmText: "Remove item",
    });
    if (!result.isConfirmed) return;
    setItemDrafts((previous) => previous.filter((_, position) => position !== index));
  };

  // The field name is passed explicitly: the inputs use indexed `name`
  // attributes (qtyInv-0) which must not leak into the stored draft.
  const handleItemChange = (index, field, value) => {
    setFormError("");
    setItemDrafts((previous) =>
      previous.map((draft, position) => (position === index ? { ...draft, [field]: value } : draft))
    );
  };

  // Item Code and Description are driven by the PO line picked in the block.
  const handleItemPoSelect = (index, po) => {
    setFormError("");
    setItemDrafts((previous) =>
      previous.map((draft, position) =>
        position === index ? { ...draft, po, code: "", desc: "" } : draft
      )
    );
  };

  const handleItemDraftCodeSelect = (index, code) => {
    const item = invoicePoLines.find(
      (line) => line.po === itemDrafts[index]?.po && line.code === code
    );
    setItemDrafts((previous) =>
      previous.map((draft, position) =>
        position === index ? { ...draft, code, desc: item?.desc || "" } : draft
      )
    );
  };

  // A save attempt that cannot go through has to say why, in a popup: the
  // inline error sits at the top of a long scrolling form, so it is easy to
  // never see and the click looks like it did nothing.
  const reportSaveBlocked = (message) => {
    setFormError(message);
    Swal.fire({
      title: "Cannot save yet",
      text: message,
      icon: "warning",
      confirmButtonText: "OK",
      confirmButtonColor: "var(--accent)",
      customClass: { popup: "swal-vector-popup" },
    });
  };

  const handleSave = async (startAnother = false) => {
    if (saving) return;

    // Editing keeps the Add form's shape: header above, one block per line below.
    // A block that was loaded from the server is updated; a block added with
    // "Add item" is posted as a new line of the same invoice.
    if (isEditMode) {
      if (!itemDrafts.length) {
        reportSaveBlocked('Add at least one item with the "Add item" button in the header.');
        return;
      }

      const header = {
        invoice: formValues.invoice,
        date: formValues.date,
        modelId: formValues.modelId,
        phaseId: formValues.phaseId,
        phase: formValues.phase,
      };
      const lines = itemDrafts.map((draft) => ({ ...draft, ...header }));
      for (let index = 0; index < lines.length; index += 1) {
        const error = validateInvoiceForm(lines[index]);
        if (error) {
          reportSaveBlocked(`Item ${index + 1}: ${error}`);
          return;
        }
      }

      setSaving(true);
      setFormError("");
      try {
        let added = 0;
        for (const line of lines) {
          // A block added with "Add item" is another line of the invoice already
          // on screen, so it is not the start of a new invoice number.
          const payload = line.id
            ? line
            : { ...line, existingInvoice: true, submissionId: submissionIdRef.current };
          const res = line.id
            ? await api.put(`${API_BASE_URL}/invoices/${line.id}`, payload)
            : await api.post(`${API_BASE_URL}/invoices`, payload);
          if (!res.data.success) throw new Error(res.data.message || "Failed to save Invoice");
          if (!line.id) added += 1;
        }

        // The files belong to the invoice number, not to a single line.
        if (invoiceAttachments.length) {
          const headerRes = await api.post(`${API_BASE_URL}/invoices/header`, {
            invoice: formValues.invoice,
            date: formValues.date,
            phase: formValues.phase,
            attachments: invoiceAttachments,
          });
          if (!headerRes.data.success) {
            throw new Error(headerRes.data.message || "Failed to save invoice attachments");
          }
        }

        setSaving(false);
        requestClose(true);
        await swalSuccess(
          "Invoice Updated",
          added
            ? `The invoice was updated and ${added} new line${added === 1 ? "" : "s"} added.`
            : "The Invoice has been updated successfully."
        );
        await refreshData({ silent: true, targetPage: page });
      } catch (err) {
        setSaving(false);
        reportSaveBlocked(extractErrorMessage(err, "Something went wrong while saving. Please try again."));
      }
      return;
    }

    if (!itemDrafts.length) {
      reportSaveBlocked('Add at least one item with the "Add item" button in the header.');
      return;
    }

    // Every line carries the invoice header plus its own item fields.  The
    // header is merged last, on purpose: a draft created before the header was
    // filled in holds empty `invoice`/`date`/`phase` keys, and letting those win
    // wiped the header out of every line.
    const header = {
      invoice: formValues.invoice,
      date: formValues.date,
      modelId: formValues.modelId,
      phaseId: formValues.phaseId,
      phase: formValues.phase,
    };
    const lines = itemDrafts.map((draft) => ({ ...draft, ...header }));
    for (let index = 0; index < lines.length; index += 1) {
      const error = validateInvoiceForm(lines[index]);
      if (error) {
        reportSaveBlocked(`Item ${index + 1}: ${error}`);
        return;
      }
    }

    // An invoice number belongs to exactly one invoice. New items go inside an
    // existing invoice by opening it and using "Add item", so a number that is
    // already taken is refused here instead of being filed a second time. The
    // server re-checks this, because the cards may predate another user's save.
    const takenNumber = knownInvoiceNumbers(phaseCards).get(
      normalizeInvoiceKey(formValues.invoice)
    );
    if (takenNumber) {
      reportSaveBlocked(
        `Invoice No ${takenNumber} already exists. Open it from the invoice card and add the new items there.`
      );
      return;
    }

    const duplicateItem = findDuplicateItemBlock(lines);
    if (duplicateItem) {
      reportSaveBlocked(duplicateItem);
      return;
    }

    setSaving(true);
    setFormError("");

    try {
      for (const line of lines) {
        const res = await api.post(`${API_BASE_URL}/invoices`, {
          ...line,
          submissionId: submissionIdRef.current,
        });
        if (!res.data.success) throw new Error(res.data.message || "Failed to save Invoice");
      }

      // The invoice's files are stored once against its number, not on each
      // of its item lines.
      if (invoiceAttachments.length) {
        const headerRes = await api.post(`${API_BASE_URL}/invoices/header`, {
          invoice: formValues.invoice,
          date: formValues.date,
          phase: formValues.phase,
          attachments: invoiceAttachments,
        });
        if (!headerRes.data.success) {
          throw new Error(headerRes.data.message || "Failed to save invoice attachments");
        }
      }

      setSaving(false);

      if (startAnother) {
        const nextValues = nextInvoiceLineForm(formValues);
        initialFormValuesRef.current = nextValues;
        setFormValues(nextValues);
        setItemDrafts([]);
        setInvoiceAttachments([]);
      } else {
        requestClose(true);
      }

      await swalSuccess(
        "Invoice Saved",
        `${lines.length} invoice line${lines.length === 1 ? "" : "s"} saved successfully.`
      );

      // A new invoice number (or a different phase) is not part of the open
      // table, so the view steps back to the phase cards where it now lives.
      const sameScope =
        !selectedInvoice ||
        (String(formValues.invoice).trim().toLowerCase() ===
          String(selectedInvoice).trim().toLowerCase() &&
          String(formValues.phase).trim().toLowerCase() ===
            String(selectedPhase).trim().toLowerCase());

      if (!sameScope) {
        setSelectedInvoice(null);
        setSelectedPhase(null);
        setSelectedPhaseId(null);
        resetFilters();
        await fetchPhaseCards();
        return;
      }

      await refreshData({ silent: true, targetPage: page });
    } catch (err) {
      setSaving(false);
      reportSaveBlocked(extractErrorMessage(err, "Something went wrong while saving. Please try again."));
    }
  };
 
  // ---------- Single-row delete ----------
  const handleDeleteClick = async (row) => {
    const id = getRowId(row);
    if (!id) return;
 
    const result = await swalConfirm({
      title: "Delete this invoice?",
      text: "Are you sure you want to delete this Invoice? This action cannot be undone.",
    });
    if (!result.isConfirmed) return;
 
    setDeletingId(id);
    try {
      const res = await api.delete(`${API_BASE_URL}/invoices/${id}`);
      if (!res.data.success) {
        throw new Error(res.data.message || "Failed to delete Invoice");
      }
      await refreshData({ silent: true, targetPage: rows.length === 1 && page > 1 ? page - 1 : page });
      swalSuccess("Invoice Deleted", "The record has been removed successfully.");
    } catch (err) {
      swalError("Delete failed", extractErrorMessage(err, "Something went wrong while deleting."));
    } finally {
      setDeletingId(null);
    }
  };
 
  // ---------- Bulk select / delete (mirrors Daily Production) ----------
  const toggleSelectMode = () => {
    setSelectMode((prev) => !prev);
    setSelectedIds(new Set());
    setMenuOpen(false);
  };
 
  const toggleSelectOne = (id) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };
 
  const currentPageIds = useMemo(
    () => filteredRows.map(getRowId).filter(Boolean),
    [filteredRows]
  );
 
  const toggleSelectAll = () => {
    if (selectedIds.size === currentPageIds.length && currentPageIds.length > 0) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(currentPageIds));
    }
  };
 
  const allSelected = currentPageIds.length > 0 && selectedIds.size === currentPageIds.length;
 
  const handleDeleteSelected = async () => {
    if (selectedIds.size === 0) return;
 
    const result = await swalConfirm({
      title: "Delete selected Invoices?",
      text: `Delete ${selectedIds.size} selected Invoice(s)? This cannot be undone.`,
    });
    if (!result.isConfirmed) return;
 
    setBulkDeleting(true);
    try {
      const res = await api.post(`${API_BASE_URL}/invoices/bulk-delete`, {
        ids: Array.from(selectedIds),
      });
      if (!res.data.success) {
        throw new Error(res.data.message || "Failed to delete Invoices");
      }
      const deletedCount = selectedIds.size;
      setSelectMode(false);
      setSelectedIds(new Set());
      setMenuOpen(false);
      await refreshData({ silent: true, targetPage: rows.length === deletedCount && page > 1 ? page - 1 : page });
      swalSuccess("Invoices Deleted", `${deletedCount} record(s) removed.`);
    } catch (err) {
      swalError("Delete failed", extractErrorMessage(err, "Something went wrong while deleting."));
    } finally {
      setBulkDeleting(false);
    }
  };
 
  // ---------- Table columns: prepend a checkbox column while in select mode ----------
  const tableColumns = useMemo(() => {
    if (!selectMode) return columns;
 
    const selectColumn = {
      key: "__select",
      label: "",
      render: (row) => {
        const id = getRowId(row);
        return (
          <input
            type="checkbox"
            className="invoices-row-checkbox"
            checked={selectedIds.has(id)}
            onChange={() => toggleSelectOne(id)}
            onClick={(e) => e.stopPropagation()}
            aria-label="Select row"
          />
        );
      },
    };
 
    return [selectColumn, ...columns];
  }, [selectMode, selectedIds]);
 
  const selectedPhaseCard = useMemo(
    () =>
      phaseCards.find(
        (card) =>
          card.modelKey === selectedModelKey &&
          (selectedPhaseId
            ? String(card.phaseId || "") === String(selectedPhaseId)
            : String(card.phase).toLowerCase() === String(selectedPhase || "").toLowerCase())
      ) || null,
    [phaseCards, selectedModelKey, selectedPhaseId, selectedPhase]
  );

  // ---- Edit Invoices: every invoice of the phase in one popup, like Edit BOQ ----
  const [bulkEditOpen, setBulkEditOpen] = useState(false);

  // The invoice number stays read-only here, as in the single-invoice edit: the
  // server checks a renamed number line by line, so renaming one invoice across
  // several lines at once would collide with itself.
  const invoiceBulkHeaderFields = useMemo(
    () => [
      { key: "invoice", label: "Invoice No", readOnly: true },
      { key: "date", label: "Invoice Date", type: "date", required: true },
    ],
    []
  );

  const invoiceBulkLineFields = useMemo(
    () => [
      { key: "po", label: "PO No", readOnly: true },
      { key: "code", label: "Item Code", readOnly: true },
      { key: "desc", label: "Item Description", required: true, wide: true },
      { key: "qtyInv", label: "Qty Invoiced", type: "number", required: true },
      { key: "qtyRecv", label: "Qty Received", type: "number", required: true },
      { key: "verifiedBy", label: "Verified By", required: true },
    ],
    []
  );

  const loadInvoiceBulkGroups = useCallback(async () => {
    const params = new URLSearchParams({ page: "1", limit: "100" });
    if (selectedModelKey && selectedModelKey !== "__unassigned__") {
      params.append("filterField", "modelId");
      params.append("filterValue", selectedModelKey);
    }
    if (selectedPhaseId) {
      params.append("filterField", "phaseId");
      params.append("filterValue", selectedPhaseId);
    } else {
      params.append("filterField", "phase");
      params.append("filterValue", selectedPhase === "Unassigned" ? "" : selectedPhase || "");
    }
    // Inside an invoice the popup edits that invoice alone; on the phase level, every invoice.
    if (selectedInvoice) {
      params.append("filterField", "invoice");
      params.append("filterValue", selectedInvoice);
    }
    const response = await api.get(`${API_BASE_URL}/invoices?${params.toString()}`, { __vectorNoCache: true });
    if (!response.data?.success) throw new Error(response.data?.message || "Failed to load invoice lines.");
    const rows = response.data.allRows || response.data.invoices || [];
    const groups = new Map();
    rows.forEach((row) => {
      const key = normalizeInvoiceKey(row.invoice) || "(no invoice number)";
      if (!groups.has(key)) {
        groups.set(key, {
          key,
          title: `Invoice ${row.invoice || "-"}`,
          subtitle: row.date ? formatDate(row.date) : "",
          header: { invoice: row.invoice ?? "", date: String(row.date || "").slice(0, 10) },
          lines: [],
        });
      }
      groups.get(key).lines.push({
        id: row.id,
        po: row.po ?? "",
        code: row.code ?? "",
        desc: row.desc ?? "",
        qtyInv: row.qtyInv ?? "",
        qtyRecv: row.qtyRecv ?? "",
        verifiedBy: row.verifiedBy ?? "",
        _original: row,
      });
    });
    return [...groups.values()].sort((a, b) =>
      String(a.header.invoice).localeCompare(String(b.header.invoice), undefined, { numeric: true })
    );
  }, [selectedModelKey, selectedPhaseId, selectedPhase, selectedInvoice]);

  const validateInvoiceBulkGroup = useCallback((group) => {
    for (let index = 0; index < group.lines.length; index += 1) {
      const line = group.lines[index];
      const error = validateInvoiceForm({
        ...line,
        ...group.header,
        phase: line._original?.phase || selectedPhase || "-",
      });
      if (error) return `${line.code ? `Item ${line.code}` : `Item ${index + 1}`}: ${error}`;
    }
    return "";
  }, [selectedPhase]);

  const saveInvoiceBulkGroup = useCallback(async (draft) => {
    const date = draft.header.date;
    for (const line of draft.lines) {
      const stored = line._original || {};
      const payload = {};
      if (date !== String(stored.date || "").slice(0, 10)) payload.date = date;
      ["desc", "qtyInv", "qtyRecv", "verifiedBy"].forEach((key) => {
        if (String(line[key] ?? "").trim() !== String(stored[key] ?? "").trim()) payload[key] = String(line[key] ?? "").trim();
      });
      if (!Object.keys(payload).length) continue;
      // eslint-disable-next-line no-await-in-loop
      const res = await api.put(`${API_BASE_URL}/invoices/${line.id}`, payload);
      if (!res.data?.success) throw new Error(res.data?.message || "Failed to update Invoice");
      // The next save of this card compares against what is now stored.
      line._original = res.data.invoice || { ...stored, ...payload };
    }
  }, []);

  const handleInvoiceBulkSaved = useCallback(async () => {
    await refreshData({ silent: true, targetPage: page });
  }, [refreshData, page]);

  const visibleModelCards = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return models;
    return models.filter((model) =>
      String(model.name || "").toLowerCase().includes(q) ||
      phaseCards.some((phase) =>
        phase.modelId === model.id && (
        String(phase.phase || "").toLowerCase().includes(q) ||
        (phase.invoices || []).some((invoice) =>
          String(invoice.invoice || "").toLowerCase().includes(q) ||
          String(invoice.po || "").toLowerCase().includes(q)
        )
        )
      )
    );
  }, [models, phaseCards, query]);
  const { pageItems: pagedModelCards, pagerProps: modelCardPager } = useCardPagination(visibleModelCards, query.trim());

  const modelPhaseCards = useMemo(
    () => phaseCards.filter((card) => card.modelKey === selectedModelKey),
    [phaseCards, selectedModelKey]
  );

  const visiblePhaseCards = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return modelPhaseCards;
    return modelPhaseCards.filter((card) => {
      if (String(card.phase || "").toLowerCase().includes(q)) return true;
      return (card.invoices || []).some(
        (inv) =>
          String(inv.invoice || "").toLowerCase().includes(q) ||
          String(inv.po || "").toLowerCase().includes(q)
      );
    });
  }, [modelPhaseCards, query]);
  const { pageItems: pagedPhaseCards, pagerProps: phaseCardPager } = useCardPagination(visiblePhaseCards, `${selectedModelKey}|${query.trim()}`);

  const visibleInvoiceCards = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || !selectedPhaseCard) return selectedPhaseCard?.invoices || [];
    return (selectedPhaseCard.invoices || []).filter(
      (inv) =>
        String(inv.invoice || "").toLowerCase().includes(q) ||
        String(inv.po || "").toLowerCase().includes(q)
    );
  }, [selectedPhaseCard, query]);
  const { pageItems: pagedInvoiceCards, pagerProps: invoiceCardPager } = useCardPagination(visibleInvoiceCards, `${selectedPhase}|${query.trim()}`);

  // Flag an already-taken number while the user is still typing, so the clash
  // surfaces before the rest of the form is filled in. Edit mode is exempt: it
  // is deliberately working on a number that already exists.
  const invoiceNumberHint = useMemo(() => {
    if (isEditMode) return "";
    const taken = knownInvoiceNumbers(phaseCards).get(
      normalizeInvoiceKey(formValues.invoice)
    );
    return taken
      ? `Invoice No ${taken} already exists. Open it from the invoice card to add more items.`
      : "";
  }, [isEditMode, formValues.invoice, phaseCards]);
 
  const viewTitle = !selectedModelKey
    ? "Invoices"
    : !selectedPhase
      ? selectedModelName
      : !selectedInvoice
        ? selectedPhase
        : `${selectedPhase} · ${selectedInvoice}`;
 
  return (
    <div className="invoices-page">
      <div className="invoices-toolbar">
        <div className="invoices-toolbar-left">
          {selectedModelKey && (
            <button
              type="button"
              className="invoices-back-btn"
              onClick={selectedInvoice ? backFromInvoice : selectedPhase ? backFromPhase : backFromModel}
            >
              <ArrowLeft size={16} /> Back
            </button>
          )}
          <h2 className="model-heading invoices-heading">{viewTitle}</h2>
        </div>
        <div className="invoices-toolbar-actions">
          {selectMode ? (
            <>
              <button type="button" className="invoices-add-btn" onClick={toggleSelectAll}>
                <Check size={16} /> {allSelected ? "Deselect All" : "Select All"}
              </button>
              <button
                type="button"
                className="invoices-add-btn"
                onClick={handleDeleteSelected}
                disabled={selectedIds.size === 0 || bulkDeleting}
              >
                <Trash2 size={16} />
                {bulkDeleting ? "Deleting..." : `Delete (${selectedIds.size})`}
              </button>
              <button type="button" className="invoices-add-btn" onClick={toggleSelectMode}>
                <X size={16} /> Cancel
              </button>
            </>
          ) : (
            <>
              {/* Adding an invoice must work from any drill-down level. */}
              <button type="button" className="invoices-add-btn" onClick={openAddModal}>
                <Plus size={18} />
                Add Invoice
              </button>
              {selectedPhase && selectedPhaseCard?.invoices?.length > 0 && (
                <button type="button" className="invoices-add-btn" onClick={() => setBulkEditOpen(true)}>
                  <Pencil size={16} /> {selectedInvoice ? "Edit Invoice" : "Edit Invoices"}
                </button>
              )}
              {selectedInvoice && (
                <button type="button" className="invoices-delete-btn" onClick={toggleSelectMode}>
                  <Trash2 size={16} /> Delete
                </button>
              )}
            </>
          )}
        </div>
 
        <div className="invoices-kebab-wrapper" ref={menuRef}>
          <button
            type="button"
            className="invoices-kebab-btn"
            onClick={() => setMenuOpen((prev) => !prev)}
            aria-label="More actions"
          >
            <MoreVertical size={20} />
          </button>
 
          {menuOpen && (
            <div className="invoices-kebab-menu">
              {selectMode ? (
                <>
                  <button type="button" className="invoices-menu-item" onClick={toggleSelectAll}>
                    <Check size={16} /> {allSelected ? "Deselect All" : "Select All"}
                  </button>
                  <button
                    type="button"
                    className="invoices-menu-item"
                    onClick={handleDeleteSelected}
                    disabled={selectedIds.size === 0 || bulkDeleting}
                  >
                    <Trash2 size={16} />
                    {bulkDeleting ? "Deleting..." : `Delete (${selectedIds.size})`}
                  </button>
                  <button type="button" className="invoices-menu-item" onClick={toggleSelectMode}>
                    <X size={16} /> Cancel
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="invoices-menu-item" onClick={openAddModal}>
                    <Plus size={16} /> Add Invoice
                  </button>
                  {selectedPhase && selectedPhaseCard?.invoices?.length > 0 && (
                    <button
                      type="button"
                      className="invoices-menu-item"
                      onClick={() => {
                        setMenuOpen(false);
                        setBulkEditOpen(true);
                      }}
                    >
                      <Pencil size={16} /> {selectedInvoice ? "Edit Invoice" : "Edit Invoices"}
                    </button>
                  )}
                  {selectedInvoice && (
                    <button type="button" className="invoices-menu-item" onClick={toggleSelectMode}>
                      <Trash2 size={16} /> Delete
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
 
      {!selectedModelKey ? (
        cardsLoading ? (
          <div className="invoices-loading">
            <Loader2 size={28} className="spin" />
            <span>Loading model cards...</span>
          </div>
        ) : cardsError ? (
          <div className="invoices-load-error">
            <div className="invoices-load-error-actions">
              <span>{cardsError}</span>
              <button type="button" className="invoices-btn-secondary" onClick={fetchPhaseCards}>
                <RefreshCw size={14} /> Retry
              </button>
            </div>
          </div>
        ) : models.length === 0 ? (
          <div className="invoices-empty-state">
            <span>No Invoices yet. Click "Add Invoice" to create the first record.</span>
          </div>
        ) : visibleModelCards.length === 0 ? (
          <div className="invoices-empty-state">
            <span>No models, phases or invoices match "{query.trim()}".</span>
          </div>
        ) : (
          <>
            <div className="model-grid">
              {pagedModelCards.map((card) => (
                <button
                  key={card.id}
                  type="button"
                  className="model-card invoices-card"
                  onClick={() => openModel(card)}
                >
                  <div className="model-card-heading-row">
                    <div className="model-card-icon"><Layers size={18} /></div>
                    <span className="model-card-name">{card.name}</span>
                  </div>
                  {card.date && (
                    <span className="model-card-time">
                      {new Date(card.date).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}
                    </span>
                  )}
                </button>
              ))}
            </div>
            <CardPagination {...modelCardPager} />
          </>
        )
      ) : !selectedPhase ? (
        cardsLoading ? (
          <div className="invoices-loading">
            <Loader2 size={28} className="spin" />
            <span>Loading phase cards...</span>
          </div>
        ) : cardsError ? (
          <div className="invoices-load-error">
            <div className="invoices-load-error-actions">
              <span>{cardsError}</span>
              <button type="button" className="invoices-btn-secondary" onClick={fetchPhaseCards}>
                <RefreshCw size={14} />
                Retry
              </button>
            </div>
          </div>
        ) : phaseCards.length === 0 ? (
          <div className="invoices-empty-state">
            <span>No Invoices yet. Click "Add Invoice" to create the first record.</span>
          </div>
        ) : visiblePhaseCards.length === 0 ? (
          <div className="invoices-empty-state">
            <span>No phases, invoices or PO numbers match "{query.trim()}".</span>
          </div>
        ) : (
          <>
          <div className="model-grid">
            {pagedPhaseCards.map((card) => (
              <button
                key={`${card.modelKey}:${card.phaseId || card.phase}`}
                type="button"
                className="model-card invoices-card"
                onClick={() => openPhase(card)}
              >
                <CardDownloadButton
                  category="Invoice"
                  match={(item) => inPhaseNamed(item, card.phase, card.modelId, card.phaseId)}
                  label={`Download ${card.phase} invoice files`}
                  emptyText={`No invoice files have been uploaded in ${card.phase}.`}
                  folderName={`${card.phase} invoices`}
                />
                <div className="model-card-heading-row">
                  <div className="model-card-icon">
                    <GitBranch size={18} />
                  </div>
                  <span className="model-card-name">{card.phase}</span>
                </div>
                {card.date && <span className="model-card-time">{formatDate(card.date)}</span>}
                <span className="invoices-card-meta">
                  {card.rowCount} line{card.rowCount === 1 ? "" : "s"} · {card.invoices.length}{" "}
                  invoice{card.invoices.length === 1 ? "" : "s"}
                </span>
              </button>
            ))}
          </div>
          <CardPagination {...phaseCardPager} />
          </>
        )
      ) : !selectedInvoice ? (
        selectedPhaseCard && selectedPhaseCard.invoices.length > 0 ? (
          visibleInvoiceCards.length === 0 ? (
            <div className="invoices-empty-state">
              <span>No invoices in {selectedPhase} match "{query.trim()}".</span>
            </div>
          ) : (
            <>
            <div className="model-grid">
              {pagedInvoiceCards.map((invoice) => (
              <button
                key={invoice.invoice}
                type="button"
                className="model-card invoices-card"
                onClick={() => openInvoice(invoice.invoice)}
              >
                <span
                  className="model-card-edit"
                  role="button"
                  tabIndex={0}
                  aria-label={`Edit invoice ${invoice.invoice}`}
                  title={`Edit invoice ${invoice.invoice}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    editInvoiceCard(invoice);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      event.stopPropagation();
                      editInvoiceCard(invoice);
                    }
                  }}
                >
                  <Pencil size={14} />
                </span>
                <CardDownloadButton
                  category="Invoice"
                  match={(item) => isReference(item, invoice.invoice, selectedPhase, selectedPhaseCard?.modelId, selectedPhaseCard?.phaseId)}
                  label={`Download invoice ${invoice.invoice} files`}
                  emptyText={`No files have been uploaded for invoice ${invoice.invoice}.`}
                  folderName={`Invoice ${invoice.invoice}`}
                />
                <div className="model-card-heading-row">
                  <div className="model-card-icon">
                    <FileText size={18} />
                  </div>
                  <span className="model-card-name">{invoice.invoice}</span>
                </div>
                {invoice.date && <span className="model-card-time">{formatDate(invoice.date)}</span>}
                {invoice.supplier && <span className="invoices-card-supplier">{invoice.supplier}</span>}
                <span className="invoices-card-meta">
                  {invoice.rowCount} line{invoice.rowCount === 1 ? "" : "s"}
                  {invoice.po ? ` · PO ${invoice.po}` : ""}
                </span>
              </button>
              ))}
            </div>
            <CardPagination {...invoiceCardPager} />
            </>
          )
        ) : (
          <div className="invoices-empty-state">
            <span>No invoices found for phase {selectedPhase}.</span>
          </div>
        )
      ) : (
      <>
      <div className="panel">
        <div className="table-controls-row">
          <div className="table-controls-primary">
            <FilterModal rows={rows} options={filterOptions} fields={INVOICE_FILTER_FIELDS} value={rowFilters} onChange={setRowFilters} />
            <DateRangeFilter
              fromDate={fromDate}
              toDate={toDate}
              onChangeFrom={setFromDate}
              onChangeTo={setToDate}
              onApply={(nextFrom, nextTo) => {
                setAppliedFromDate(nextFrom);
                setAppliedToDate(nextTo);
              }}
              onClear={() => {
                setFromDate("");
                setToDate("");
                setAppliedFromDate("");
                setAppliedToDate("");
              }}
              error={dateRangeError}
              startLabel="From Invoice Date"
              endLabel="To Invoice Date"
            />
          </div>
          <div className="table-controls-right">
            {/* Every matching line (allRows), not just this table page, so the
                file count does not change with the rows-per-page setting. */}
            <ImageStrip
              rows={exportRows.length ? exportRows : filteredRows}
              endpoint={`${API_BASE_URL}/invoices/images`}
              updateEndpoint={`${API_BASE_URL}/invoices`}
              attachmentsEndpoint={`${API_BASE_URL}/invoices/attachments`}
              labelOf={(row) => `${row.invoice || "Invoice"} · ${row.code || ""}`.trim()}
              scopeLabel="Invoice"
              onChanged={() => refreshData({ silent: true, targetPage: page })}
              onError={setRowsError}
            />
            <ExportPdfButton
              mode="table"
              title="Invoices"
              columns={columns}
              rows={exportTableRows}
            />
          </div>
        </div>
 
        {rowsLoading ? (
          <div className="invoices-loading">
            <Loader2 size={28} className="spin" />
            <span>Loading Invoices...</span>
          </div>
        ) : rowsError ? (
          <div className="invoices-load-error">
            <div className="invoices-load-error-actions">
              <span>{rowsError}</span>
              <button
                type="button"
                className="invoices-btn-secondary"
                onClick={() => fetchInvoices({ targetPage: page })}
              >
                <RefreshCw size={14} />
                Retry
              </button>
            </div>
          </div>
        ) : rows.length === 0 ? (
          <div className="invoices-empty-state">
            <span>
              {isDateRangeActive || query.trim() || countActiveFilters(rowFilters) > 0
                ? "No invoices match the current search, filters or invoice date range."
                : 'No Invoices yet. Click "Add Invoice" to create the first record.'}
            </span>
          </div>
        ) : (
          <DataTable
          columns={tableColumns}
          rows={filteredRows}
          onSortChange={setTableSort}
          onViewDetails={selectMode ? undefined : openView}
            onEdit={selectMode ? undefined : openEditModal}
            onDelete={selectMode ? undefined : handleDeleteClick}
            deletingId={deletingId}
          />
        )}
      </div>
 
      {!rowsLoading && !rowsError && rows.length > 0 && (
        <ListPagination
          page={page}
          pageSize={pageSize}
          totalPages={totalPages}
          totalCount={totalCount}
          rowCount={rows.length}
          onPageChange={setPage}
          onPageSizeChange={handlePageSizeChange}
        />
      )}
      </>
      )}
 
      {/* Search from the card screens also lists every matching invoice line
          (item code, description, PO no...): all phases on the first screen,
          the open phase on its invoice cards. View opens the invoice. */}
      {!selectedInvoice && (
        <GlobalSearchResults
          key={`${selectedModelKey || "all-models"}|${selectedPhaseId || selectedPhase || "all-phases"}`}
          query={query}
          noun="invoice lines"
          columns={columns}
          load={async (q) => {
            const params = new URLSearchParams({ q, page: "1", limit: "100" });
            if (selectedModelKey && selectedModelKey !== "__unassigned__") {
              params.append("filterField", "modelId");
              params.append("filterValue", selectedModelKey);
            }
            if (selectedPhase) {
              params.append("filterField", "phase");
              params.append("filterValue", selectedPhase);
            }
            if (selectedPhaseId) {
              params.append("filterField", "phaseId");
              params.append("filterValue", selectedPhaseId);
            }
            const res = await api.get(`${API_BASE_URL}/invoices?${params.toString()}`, { __vectorNoCache: true });
            if (!res.data.success) throw new Error(res.data.message || "Search failed");
            return { rows: res.data.invoices || [], total: res.data.pagination?.totalCount };
          }}
          onOpen={(row) => {
            const phaseCard = phaseCards.find((card) =>
              row.phaseId
                ? card.phaseId === row.phaseId && card.modelId === row.modelId
                : card.phase.toLowerCase() === String(row.phase || "").toLowerCase() &&
                  (!row.modelId || card.modelId === row.modelId)
            );
            if (phaseCard) {
              const modelCard = models.find((card) => card.id === phaseCard.modelId);
              if (modelCard) openModel(modelCard);
              openPhase(phaseCard);
            }
            openInvoice(row.invoice);
          }}
        />
      )}

      <PhaseBulkEditor
        open={bulkEditOpen}
        title={selectedInvoice ? `Edit Invoice ${selectedInvoice}` : "Edit Invoices"}
        subtitle={[selectedModelName, selectedPhase].filter(Boolean).join(" · ")}
        groupNoun="invoice"
        load={loadInvoiceBulkGroups}
        headerFields={invoiceBulkHeaderFields}
        lineFields={invoiceBulkLineFields}
        lineLabel={(line, index) => `Item ${index + 1}${line.code ? ` · ${line.code}` : ""}${line.po ? ` · PO ${line.po}` : ""}`}
        validate={validateInvoiceBulkGroup}
        saveGroup={saveInvoiceBulkGroup}
        onClose={() => setBulkEditOpen(false)}
        onSaved={handleInvoiceBulkSaved}
      />

      {/* ---------- Add/Edit Invoice Modal ---------- */}
      {modalOpen && createPortal(
        <div
          className={`modal-overlay${closing ? " closing" : ""}`}
          onClick={requestClose}
        >
          <div
            className={`modal-container invoice-entry-modal${closing ? " closing" : ""}`}
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label={isEditMode ? "Edit Invoice" : "Add Invoice"}
          >
            <div className="modal-header">
              <h2>{isEditMode ? "Edit Invoice" : "Add Invoice"}</h2>
              <div className="modal-header-actions">
                {/* In the header, so adding a line never needs a scroll. */}
                <button
                  type="button"
                  className="invoices-add-item-btn"
                  onClick={addItemDraft}
                  disabled={saving}
                  title="Add another item to this invoice"
                >
                  <Plus size={15} /> Add item
                </button>
                <button type="button" className="modal-close" onClick={requestClose} aria-label="Close">
                  <X size={22} />
                </button>
              </div>
            </div>
 
            <form
              ref={formRef}
              className="invoices-form"
              onSubmit={(e) => {
                e.preventDefault();
                handleSave();
              }}
            >
              {formError && <div className="invoices-form-error">{formError}</div>}

              {/* ---- Invoice header: shared by every item below ---- */}
              <div className="invoices-form-grid invoices-header-grid">
              <label className="invoices-field">
                <span>Invoice No <span className="invoices-required-asterisk">*</span></span>
                <input
                  name="invoice"
                  value={formValues.invoice}
                  onChange={handleFormChange}
                  placeholder="e.g. INV-2201"
                  readOnly={isEditMode}
                  aria-invalid={invoiceNumberHint ? "true" : undefined}
                />
                {invoiceNumberHint && (
                  <small className="invoices-field-helper error">{invoiceNumberHint}</small>
                )}
              </label>

                <label className="invoices-field">
                  <span>Invoice Date <span className="invoices-required-asterisk">*</span></span>
                  <DatePicker value={formValues.date} onChange={(date) => setFormValues((prev) => ({ ...prev, date }))} ariaLabel="Select invoice date" />
                </label>

                <label className="invoices-field">
                  <span>Phase <span className="invoices-required-asterisk">*</span></span>
                  <SearchableSelect
                    options={phaseOptions}
                    value={phaseSelectValue}
                    onChange={handlePhaseSelect}
                    placeholder="Select Phase"
                    loading={boqPhasesLoading}
                    emptyMessage={boqPhasesError || "No phases found in BOQ"}
                    disabled={isEditMode}
                  />
                </label>
              </div>

              {/* ---- Items: one card per line, the same in Add and Edit ---- */}
              <>
                  <div className="invoices-items-bar">
                    <span className="invoices-items-bar-label">
                      Items
                      <span className="invoices-items-count">{itemDrafts.length}</span>
                    </span>
                  </div>

                  {itemDrafts.length === 0 && (
                    <div className="invoices-items-empty">No items yet — use the &ldquo;Add item&rdquo; button in the header above.</div>
                  )}

                  {itemDrafts.map((draft, index) => (
                    <section
                      className="boq-item-card"
                      key={`item-${index}`}
                      ref={index === itemDrafts.length - 1 ? lastItemRef : null}
                    >
                      <div className="boq-item-card-header">
                        <span className="boq-item-number">
                          Item {index + 1}
                          {draft.code ? ` · ${draft.code}` : ""}
                        </span>
                        <div className="boq-item-card-actions">
                          {/* A line that already exists is only removed from
                              the table, never silently dropped by the form. */}
                          {!(isEditMode && draft.id) && (
                            <button
                              type="button"
                              className="icon-btn boq-item-remove"
                              onClick={() => removeItemDraft(index)}
                              aria-label={`Remove item ${index + 1}`}
                              title="Remove this item"
                            >
                              <Trash2 size={15} />
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="invoices-form-grid">
                        <label className="invoices-field">
                          <span>PO No <span className="invoices-required-asterisk">*</span></span>
                          <SearchableSelect
                            options={poOptions}
                            value={draft.po}
                            onChange={(po) => handleItemPoSelect(index, po)}
                            placeholder={formValues.phaseId ? "Select PO No" : "Select Phase first"}
                            disabled={!formValues.phaseId}
                            loading={invoicePoLinesLoading}
                            emptyMessage={invoicePoLinesError || "No PO numbers found for this phase"}
                          />
                        </label>

                        <label className="invoices-field">
                          <span>Item Code <span className="invoices-required-asterisk">*</span></span>
                          <SearchableSelect
                            options={itemCodeOptionsForPo(draft.po)}
                            value={draft.code}
                            onChange={(code) => handleItemDraftCodeSelect(index, code)}
                            placeholder={draft.po ? "Select Item Code" : "Select PO No first"}
                            disabled={!draft.po}
                            loading={invoicePoLinesLoading}
                            emptyMessage={invoicePoLinesError || "No item codes found for this PO"}
                          />
                        </label>

                        <label className="invoices-field invoices-field-span2">
                          <span>Item Description <span className="invoices-required-asterisk">*</span></span>
                          <input
                            name={`desc-${index}`}
                            value={draft.desc}
                            readOnly
                            disabled
                            placeholder="Auto-filled from selected item code"
                          />
                        </label>

                        <label className="invoices-field">
                          <span>Qty Invoiced <span className="invoices-required-asterisk">*</span></span>
                          <input
                            name={`qtyInv-${index}`}
                            type="number"
                            min="0"
                            value={draft.qtyInv}
                            onChange={(event) => handleItemChange(index, "qtyInv", event.target.value)}
                            placeholder="e.g. 100"
                          />
                        </label>

                        <label className="invoices-field">
                          <span>Qty Received <span className="invoices-required-asterisk">*</span></span>
                          <input
                            name={`qtyRecv-${index}`}
                            type="number"
                            min="0"
                            value={draft.qtyRecv}
                            onChange={(event) => handleItemChange(index, "qtyRecv", event.target.value)}
                            placeholder="e.g. 100"
                          />
                        </label>

                        <label className="invoices-field">
                          <span>Verified By <span className="invoices-required-asterisk">*</span></span>
                          <input
                            name={`verifiedBy-${index}`}
                            value={draft.verifiedBy}
                            onChange={(event) => handleItemChange(index, "verifiedBy", event.target.value)}
                            placeholder="e.g. A. Sharma"
                          />
                        </label>
                      </div>
                    </section>
                  ))}

                  {/* One attachments section for the whole invoice number, not
                      one per item line. */}
                  <div className="invoices-level-attachments">
                    <AttachmentsEditor
                      files={invoiceAttachments}
                      onChange={setInvoiceAttachments}
                      label="Attach invoice files"
                      uploadEndpoint={`${API_BASE_URL}/invoices/attachments/upload`}
                      compact
                      disabled={saving}
                    />
                  </div>
              </>
            </form>
 
            <div className="modal-footer">
              <button type="button" className="invoices-btn-secondary" onClick={requestClose} disabled={saving}>
                Cancel
              </button>
              {/* Not disabled by an "is the form complete" check: a greyed-out
                  button just does nothing when a field is missing. handleSave
                  reports what is missing instead. */}
              <button
                type="button"
                className="invoices-btn-primary"
                onClick={() => handleSave(false)}
                disabled={saving}
              >
                {saving ? <Loader2 size={16} className="spin" /> : <Save size={16} />}
                {saving ? "Saving..." : isEditMode ? "Update" : "Save & Close"}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
 
      {/* ---------- View Invoice Modal (read-only, + hand-off to Edit) ---------- */}
      {viewOpen && viewRow && createPortal(
        <div
          className={`invoices-details-overlay${viewClosing ? " closing" : ""}`}
          onClick={requestCloseView}
        >
          <div
            className={`invoices-details-container${viewClosing ? " closing" : ""}`}
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Invoice Details"
          >
            <div className="invoices-details-header">
              <h2>Invoice Details</h2>
              <div className="invoices-details-header-actions">
                <button
                  type="button"
                  className="invoices-details-edit-btn"
                  onClick={startEditFromView}
                  aria-label="Edit Invoice"
                >
                  <Pencil size={15} />
                  Edit
                </button>
                <button
                  type="button"
                  className="invoices-details-close"
                  onClick={requestCloseView}
                  aria-label="Close"
                >
                  <X size={22} />
                </button>
              </div>
            </div>
 
            <div className="invoices-details-body">
              <section className="invoices-details-section">
                <h3>Invoice Details</h3>
                <div className="invoices-details-grid">
                  {DETAIL_FIELDS.map((field) => (
                    <React.Fragment key={field.key}>
                      <div className="invoices-details-label">{field.label}</div>
                      <div className="invoices-details-value">
                        {formatDetailValue(field, viewRow)}
                      </div>
                    </React.Fragment>
                  ))}
                </div>
              </section>

              {attachmentsOf(viewRow).length > 0 && (
                <section className="invoices-details-section">
                  <h3>Attachments</h3>
                  <AttachmentsEditor compact readOnly files={attachmentsOf(viewRow)} />
                </section>
              )}
            </div>
 
            <div className="invoices-details-footer">
              <button type="button" className="invoices-btn-secondary" onClick={requestCloseView}>
                Close
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
 
