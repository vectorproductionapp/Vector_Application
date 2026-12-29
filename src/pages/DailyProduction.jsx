
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import useDashboardDeepLink from "../components/useDashboardDeepLink";
import { useModelSelection } from "../context/ModelSelectionContext";

import { createPortal } from "react-dom";
import api from "../components/Api";
import { useRealtime } from "../components/RealtimeProvider";
import { formatDate } from "../utils/date";
import { sortRows } from "../utils/tableSort";
import DatePicker from "../components/DatePicker";

import Swal from "sweetalert2";

import { useHeaderSearch } from "../context/HeaderSearch";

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
  FileDown,
  FileText,
  Expand,
  Minimize2,

} from "lucide-react";
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import { SearchableSelect } from "../components/SearchBar";
import DateRangeFilter from "../components/DateRangeFilter";
import FilterModal, { countActiveFilters, toFilterParams } from "../components/FilterModal";

import ExportPdfButton from "../components/ExportPdfButton";
import { exportQcReportToPdf, exportTableToExcel, prepareQcReportPdf } from "../utils/exportPdf";
import { QC_INSPECTION_ITEMS, VECTOR_PDF_LOGO_URL, isQcInspectionComplete } from "../utils/qcInspection";

import DataTable from "../components/DataTable";
import ListPagination from "../components/ListPagination";

import StatusDropdown from "../components/StatusDropdown";
import { useAuth } from "../context/Auth";
import { useThemeColors } from "../context/ThemeContext";

import "./DailyProduction.css";

const API_BASE_URL = process.env.REACT_APP_API_BASE_URL || "";
const VECTOR_LOGO_URL = `${process.env.PUBLIC_URL || ""}/images/vector.png`;
const PAGE_SIZE = 10;

// The QC report dialog is raised to z-index 120000 (.production-qc-overlay),
// but a SearchableSelect panel portals to <body> at the default 5300 - so its
// option list would open behind the dialog backdrop. Same reason DatePicker
// takes a popoverZIndex prop. Matches the QC status-dropdown override at
// .production-qc-status-list.
const QC_OVERLAY_Z = 130000;

const ASSEMBLY_STAGE_OPTIONS = ["In Production", "Semi Finished", "Completed"];

const QC_STATUS_OPTIONS = ["Passed", "Under Inspection", "Pending", "Failed"];

const PACKAGING_STATUS_OPTIONS = ["Pending", "In Progress", "Packed"];


const createEmptyQcInspection = (verifiedBy = "") => ({
  // Left blank on purpose. Units are inspected long after they are built, so the
  // date has to be chosen rather than assumed - pre-filling today would silently
  // date an old device's QC report to the day it was typed in. The field is
  // required, so the report cannot be completed without a real date.
  inspectionDate: "",
  // Picked from the production incharges.
  checkedBy: "",
  // The person who did the QC verifies the report.
  verifiedBy,
  authorizedBy: "",
  checks: Object.fromEntries(QC_INSPECTION_ITEMS.map((item) => [item.key, ""])),
});

// `qcBy` is the unit's "QC Done By". When given it always wins for Verified By,
// so a report reopened after QC Done By was changed shows the new name. The
// read-only view passes nothing and keeps what was saved.
// ---- One QC report per serial number (Add form, a block with 2+ serials) ----
// `draft.qcBySerial` = { SERIAL: { qc, qcInspection, qcFailureHistory, qcBy, qcById } }.
// The block's own qc / qcInspection summarise it: Passed while any serial
// passed (so packing can be chosen; failed serials are never packed), and the
// backend gives every serial its own result.
function blockSerials(draft) {
  return (draft?.serialNumbers || []).map((s) => String(s || "").trim().toUpperCase()).filter(Boolean);
}
function isMultiSerialBlock(draft) {
  return blockSerials(draft).length > 1;
}
function serialQcResults(draft) {
  const map = draft?.qcBySerial || {};
  return blockSerials(draft).map((serial) => ({ serial, result: map[serial] || null }));
}
function summariseSerialQc(draft) {
  const results = serialQcResults(draft).map((r) => r.result).filter(Boolean);
  const passed = results.find((r) => r.qc === "Passed");
  const failed = results.some((r) => r.qc === "Failed");
  const next = {
    ...draft,
    qc: passed ? "Passed" : failed ? "Failed" : draft.qc,
    qcInspection: passed ? passed.qcInspection : {},
    qcFailureHistory: results.flatMap((r) => normalizeQcFailureHistory(r.qcFailureHistory)),
  };
  if (!passed) {
    next.packagingStatus = "";
    next.packagedBy = "";
    next.packagedById = "";
  }
  return next;
}

// Who assembled the unit: its own Assembled By, else the first assembler of
// its serial numbers (the add form records one per serial).
function assemblerOf(record) {
  const direct = String(record?.assembledBy || "").trim();
  if (direct) return direct;
  const first = Object.values(record?.assembledByMap || {}).find((entry) => String(entry?.assembledBy || "").trim());
  return String(first?.assembledBy || "").trim();
}

// `assembledBy` fills an empty Checked By: the person who assembled the unit
// checks it first; anyone can still be picked instead.
function normalizeQcInspection(report, qcBy = "", assembledBy = "") {
  const source = report && typeof report === "object" ? report : {};
  const empty = createEmptyQcInspection(qcBy);
  return {
    ...empty,
    ...source,
    checkedBy: String(source.checkedBy || "").trim() || String(assembledBy || "").trim(),
    verifiedBy: String(qcBy || "").trim() || source.verifiedBy || "",
    checks: { ...empty.checks, ...(source.checks || {}) },
  };
}

// Keeps a saved QC report's Verified By in step with a new QC Done By. A unit
// without a report is left alone, since there is nothing to verify yet.
function syncQcVerifiedBy(record, qcBy) {
  const report = record?.qcInspection;
  if (!report || typeof report !== "object" || !Object.keys(report).length) return record;
  return { ...record, qcInspection: { ...report, verifiedBy: qcBy || "" } };
}


function validateQcInspection(report) {
  const missingFields = [
    ["inspectionDate", "QC Inspection Date"],
    ["checkedBy", "Checked By"],
    ["verifiedBy", "Verified By"],
  ].filter(([key]) => !String(report?.[key] || "").trim());
  if (missingFields.length) return `Please fill in: ${missingFields.map(([, label]) => label).join(", ")}.`;
  const incomplete = QC_INSPECTION_ITEMS.filter((item) => !report?.checks?.[item.key]);
  if (incomplete.length) return `Complete all QC checks (${incomplete.length} remaining).`;
  return null;
}

function normalizeQcFailureHistory(history) {
  return Array.isArray(history) ? history.filter((entry) => entry && typeof entry === "object") : [];
}

function getFailedQcItems(report) {
  return QC_INSPECTION_ITEMS.filter((item) => report?.checks?.[item.key] === "Failed");
}

function getFailureEntryItems(entry) {
  const listedKeys = Array.isArray(entry?.failedChecks)
    ? entry.failedChecks.map((item) => typeof item === "string" ? item : item?.key).filter(Boolean)
    : [];
  const keys = listedKeys.length
    ? listedKeys
    : QC_INSPECTION_ITEMS.filter((item) => entry?.checks?.[item.key] === "Failed").map((item) => item.key);
  return keys.map((key) => QC_INSPECTION_ITEMS.find((item) => item.key === key)).filter(Boolean);
}

function buildQcFailureEntry(report) {
  const failedAt = new Date().toISOString();
  return {
    id: failedAt,
    failedAt,
    inspectionDate: report.inspectionDate,
    checkedBy: String(report.checkedBy || "").trim(),
    verifiedBy: String(report.verifiedBy || "").trim(),
    authorizedBy: String(report.authorizedBy || "").trim(),
    failedChecks: getFailedQcItems(report).map((item) => item.key),
    checks: { ...(report.checks || {}) },
  };
}

function formatQcFailureDate(value) {
  if (!value) return "Date and time unavailable";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return String(value);
  return parsed.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

// ---------- Inlined SweetAlert2 theme (previously lived in

// ../utils/swalTheme, pulled in here directly so this page has no

// dependency on that extra file). Same rounded-popup, fade+scale,

// auto-closing-on-success look, styled via the .swal-vector-popup /

// .swal-pop-in / .swal-pop-out classes already defined in

// DailyProduction.css. ----------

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
  { key: "date", label: "Date", isDate: true },
  { key: "phase", label: "Phase" },
  { key: "model", label: "Model" },
  { key: "qty", label: "Quantity" },
  { key: "serial", label: "Serial Number", mono: true },
  // In Production / Semi Finished / Completed - the unit's assembly stage.
  { key: "stage", label: "Assembly Status" },
  { key: "assembledBy", label: "Assembled By" },
  { key: "qc", label: "QC Status" },
  { key: "packagingStatus", label: "Packaging Status" },
  // Packaged By hidden from the table (and so from Export Excel) on request;
  // it stays in the View popup and the Filter dialog. Uncomment to show it.
  // { key: "packagedBy", label: "Packaged By" },
  { key: "stockStatus", label: "Stock Status" },
  { key: "remarks", label: "Remarks" },
];
// Fields the PageFilter dropdown offers and the dashboard deep link may set.
// Listed explicitly instead of being derived from `columns`, because the
// assembly `stage` and the `qc` status are read on the row and shown in the
// detail popup but are NOT visible table columns. Deriving from `columns`
// silently dropped them, so a KPI card arriving with `?field=qc&value=Passed`
// or `?field=stage&value=In Production` failed validation and the table opened
// unfiltered.
const PRODUCTION_FILTER_FIELDS = [
  { key: "model", label: "Model" },
  { key: "phase", label: "Phase" },
  { key: "stage", label: "Assembly Status" },
  { key: "assembledBy", label: "Assembled By" },
  { key: "qc", label: "QC Status" },
  { key: "qcBy", label: "QC Done By" },
  { key: "packagingStatus", label: "Packaging Status" },
  { key: "packagedBy", label: "Packaged By" },
  { key: "stockStatus", label: "Stock Status" },
];

// Status cards, mirroring the dashboard KPI row. Each one applies the filter the
// dashboard deep-link already used for the same card, so clicking here and
// clicking there land on identical rows. The stage/QC spellings are the values
// the backend stores and counts on.
const STATUS_CARDS = [
  { key: "inProduction", label: "In Production", field: "stage", value: "In Production" },
  { key: "semiFinished", label: "Semi Finished", field: "stage", value: "Semi Finished" },
  { key: "qcInspection", label: "Under QC Inspection", field: "qc", value: "Under Inspection" },
  { key: "qcPassed", label: "QC Passed", field: "qc", value: "Passed" },
  { key: "qcFailed", label: "QC Failed", field: "qc", value: "Failed" },
];

// Fields shown in the View modal (mirrors PODetails' PO_DETAIL_FIELDS).

const DETAIL_FIELDS = [

  { key: "date", label: "Date", isDate: true },

  { key: "model", label: "Model" },

  { key: "phase", label: "Phase" },

  { key: "stage", label: "Assembly Status" },

  { key: "assembledBy", label: "Assembled By" },


  { key: "serial", label: "Serial Number" },

  { key: "qty", label: "Quantity" },

  { key: "qc", label: "QC Status" },

  { key: "qcBy", label: "QC Done By" },

  { key: "packagingStatus", label: "Packaging Status" },

  { key: "packagedBy", label: "Packaged By" },

  { key: "stockStatus", label: "Stock Status" },

  { key: "remarks", label: "Remarks" },

  { key: "qcReport", label: "QC Report" },

];

const emptyAssemblyForm = {

  id: null,

  modelId: "",

  model: "",

  phaseId: "",

  phase: "",

  stage: "",

  assembledBy: "",
  assembledById: "",


  serial: "",
  serialNumbers: [""],


  date: "",

  qty: "",

  qc: "",

  qcBy: "",
  qcById: "",

  packagingStatus: "",

  packagedBy: "",
  packagedById: "",

  qcInspection: {},
  qcFailureHistory: [],

  remarks: "",

};

const ASSEMBLY_UPDATE_FIELDS = [  "modelId", "model", "phaseId", "phase", "stage", "assembledBy", "assembledById",
  "serial", "date", "qty", "remarks", "qc", "qcBy", "qcById",
  "packagingStatus", "packagedBy", "packagedById", "qcInspection",
  "qcFailureHistory",
];

// One unit inside the multi-item Add form.  Date, Model and Phase are shared by
// every block, so they stay in the header and are not repeated here.
const nextAssemblyItem = () => ({
  stage: "",
  assembledBy: "",
  assembledById: "",
  // One assembler per serial number: { "<serial>": { assembledBy, assembledById } }.
  assembledByMap: {},
  serial: "",
  serialNumbers: [""],
  qty: "",
  qc: "",
  qcBy: "",
  qcById: "",
  packagingStatus: "",
  packagedBy: "",
  packagedById: "",
  qcInspection: {},
  qcFailureHistory: [],
  remarks: "",
});

function assemblyValuesMatch(currentValue, originalValue) {
  if (
    (currentValue && typeof currentValue === "object") ||
    (originalValue && typeof originalValue === "object")
  ) {
    return JSON.stringify(currentValue ?? {}) === JSON.stringify(originalValue ?? {});
  }
  return String(currentValue ?? "") === String(originalValue ?? "");
}

function buildAssemblyUpdatePayload(currentValues, originalValues) {
  return Object.fromEntries(
    ASSEMBLY_UPDATE_FIELDS
      .filter((field) => !assemblyValuesMatch(currentValues[field], originalValues?.[field]))
      .map((field) => [field, currentValues[field]])
  );
}

const REQUIRED_FIELDS = [

  { name: "modelId", label: "Model" },

  { name: "phaseId", label: "Phase" },

  { name: "stage", label: "Assembly Status" },

  { name: "assembledBy", label: "Assembled By" },

  { name: "qty", label: "Quantity" },


  { name: "serial", label: "Serial Number" },

  { name: "date", label: "Date" },

  // { name: "qc", label: "QC Status" },

  // { name: "qcBy", label: "QC Done By" },

  // { name: "packagingStatus", label: "Packaging Status" }

];

function validateAssemblyForm(values, { validateSerialList = true } = {}) {

  const missing = REQUIRED_FIELDS.filter(

    ({ name }) => !String(values[name] ?? "").trim()

  );

  if (missing.length) {

    return `Please fill in: ${missing.map((field) => field.label).join(", ")}.`;

  }

  if (!Number.isFinite(Number(values.qty)) || Number(values.qty) <= 0) {

    return "Quantity must be greater than zero.";

  }
  if (values.qc && values.stage !== "Completed") {
    return "Complete assembly before updating QC.";
  }
  if (values.qc === "Passed" && !isQcInspectionComplete(values.qcInspection)) {
    return "Complete the QC inspection report before marking QC as Passed.";
  }
  if ((values.qc === "Passed" || values.qc === "Failed") && isMultiSerialBlock(values)) {
    const missing = serialQcResults(values).filter((r) => !r.result).map((r) => r.serial);
    if (missing.length) {
      return `Complete the QC report for serial number${missing.length === 1 ? "" : "s"} ${missing.join(", ")}.`;
    }
  }
  if (
    values.packagingStatus &&
    (values.qc !== "Passed" || !isQcInspectionComplete(values.qcInspection))
  ) {
    return "Complete and pass the QC inspection before selecting Packaging Status.";
  }
  if (validateSerialList) {
    const quantity = Number(values.qty);
    const serialNumbers = Array.isArray(values.serialNumbers) ? values.serialNumbers : [];
    if (serialNumbers.length !== quantity || serialNumbers.some((serial) => !String(serial).trim())) {
      return `Please enter ${quantity} Serial Number${quantity === 1 ? "" : "s"}.`;
    }
    if (new Set(serialNumbers.map((serial) => String(serial).trim().toLowerCase())).size !== serialNumbers.length) {
      return "Duplicate Serial Numbers are not allowed.";
    }
    // One serial number is completed by one person, so each serial needs its
    // own assembler when the per-serial map is in use.
    const assembledByMap = values.assembledByMap;
    if (assembledByMap && typeof assembledByMap === "object") {
      const withoutAssembler = serialNumbers.filter((serial) => {
        const entry = assembledByMap[serial] || assembledByMap[String(serial).trim()];
        return !(entry && (entry.assembledById || entry.assembledBy));
      });
      if (withoutAssembler.length) {
        return `Select Assembled By for every Serial Number (missing: ${withoutAssembler.join(", ")}).`;
      }
    }
  }

  return null;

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



export default function DailyProduction() {
  const { role, name: currentUserName, userId: currentUserId } = useAuth();
  const { selectedModel, setSelectedModel } = useModelSelection();
  const chartTheme = useThemeColors();
  const isRegularUser = role === "user";
  const isProductionIncharge = role === "production_incharge";
  const canManageProduction = role === "admin" || role === "coadmin" || role === "production_incharge";
  const addActionLabel = isProductionIncharge ? "Assign Task" : "Add Assembly Unit";

  // One search box, rendered in the global header next to the profile menu.
  const [query] = useHeaderSearch("daily-production", "Search Assembly Units...");

  // One entry per filterable field; a missing key means "All" for that field.
  const [rowFilters, setRowFilters] = useState(() => (selectedModel ? { model: selectedModel } : {}));

  useEffect(() => {
    setRowFilters((current) => {
      if (current.model === selectedModel) return current;
      const next = { ...current };
      if (selectedModel) next.model = selectedModel;
      else delete next.model;
      return next;
    });
  }, [selectedModel]);

  const handleRowFiltersChange = (nextFilters) => {
    setRowFilters(nextFilters);
    setSelectedModel(nextFilters.model || "");
  };
  const handleModelFilterChange = (value) => {
    setSelectedModel(value || "");
    setRowFilters((current) => {
      const next = { ...current };
      if (value) next.model = value;
      else delete next.model;
      return next;
    });
  };

  // A dashboard KPI card can deep-link here with `?field=<key>&value=<v>` to
  // open the table already narrowed (e.g. QC Failed -> qc=Failed). The field is
  // checked against PRODUCTION_FILTER_FIELDS so a hand-written URL cannot set a
  // filter the PageFilter dropdown does not offer.
  // The filter the dashboard card applied. While it is still in force the page
  // shows just that card's name in place of the five status tiles.
  const [dashboardFocus, setDashboardFocus] = useState(null);
  const arrivedFromDashboard = useDashboardDeepLink(
    PRODUCTION_FILTER_FIELDS,
    (patch) => {
      const [field, value] = Object.entries(patch)[0] || [];
      if (field) setDashboardFocus({ field, value });
      if (Object.prototype.hasOwnProperty.call(patch, "model")) {
        setSelectedModel(patch.model || "");
      }
      setRowFilters((prev) => ({ ...prev, ...patch }));
    }
  );
  const dashboardHeading = arrivedFromDashboard && dashboardFocus
    && rowFilters[dashboardFocus.field] === dashboardFocus.value
    ? (STATUS_CARDS.find((card) => card.field === dashboardFocus.field && card.value === dashboardFocus.value)?.label
      || (dashboardFocus.value === "Passed / Failed" ? "QC Passed & Failed (first-pass yield)" : dashboardFocus.value))
    : "";

  // A status card filters on `stage` or `qc`. Only one value of each can be
  // active, so picking a card replaces that field outright rather than stacking
  // two values the endpoint could never match together. Clicking the active card
  // again clears it, so the card toggles.
  const toggleStatusCard = useCallback((field, value) => {
    setRowFilters((prev) => {
      const next = { ...prev };
      if (next[field] === value) delete next[field];
      else next[field] = value;
      return next;
    });
  }, []);
  const [filterOptions, setFilterOptions] = useState({});
  // Quantities per production/QC bucket for the status cards, computed by the
  // endpoint over the search + date range (ignoring the cards' own filters).
  const [statusSummary, setStatusSummary] = useState({});

  // ---------- Production date range filter ----------
  // Draft values live in the pickers; Apply promotes them to the applied values
  // the request is built from.
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [appliedFromDate, setAppliedFromDate] = useState("");
  const [appliedToDate, setAppliedToDate] = useState("");
  const [dateRangeError, setDateRangeError] = useState("");

  useEffect(() => {
    setDateRangeError(
      fromDate && toDate && toDate < fromDate ? "End Date cannot be earlier than Start Date." : ""
    );
  }, [fromDate, toDate]);

  const isDateRangeActive = Boolean(appliedFromDate || appliedToDate);

  const [rows, setRows] = useState([]);
  // Every unit matching the active search/filters/date range, not just the page
  // on screen. Used only by the export so a filtered export is complete.
  // Search/filter params of the table's last load (without paging), reused
  // by Export Excel to fetch every matching unit only when it is needed.
  const assemblyQueryRef = useRef("");
  const [productionStats, setProductionStats] = useState(null);
  const [expandedGraph, setExpandedGraph] = useState(null);
  const [graphYear, setGraphYear] = useState("all");
  const [graphMonth, setGraphMonth] = useState("all");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE);
  const [totalPages, setTotalPages] = useState(1);
  const [totalCount, setTotalCount] = useState(0);

  // ---------- Assembly list loading/error state ----------

  const [rowsLoading, setRowsLoading] = useState(false);

  const [rowsError, setRowsError] = useState("");

  const [modalOpen, setModalOpen] = useState(false);

  const [isEditMode, setIsEditMode] = useState(false);
  // In Add mode the form is a list of unit blocks; in Edit mode there is one.
  const [itemDrafts, setItemDrafts] = useState([nextAssemblyItem()]);
  const lastItemRef = useRef(null);
  const formRef = useRef(null);

  const [closing, setClosing] = useState(false);

  const [formValues, setFormValues] = useState(emptyAssemblyForm);

  const [editOriginalValues, setEditOriginalValues] = useState(null);

  const [formError, setFormError] = useState("");

  const [qcInspectionTarget, setQcInspectionTarget] = useState(null);
  const [qcInspectionDraft, setQcInspectionDraft] = useState(createEmptyQcInspection());
  const [qcInspectionError, setQcInspectionError] = useState("");
  // Serials the open QC report applies to (Add form, multi-serial block).
  const [qcSerialSelection, setQcSerialSelection] = useState([]);
  const [qcInspectionSaving, setQcInspectionSaving] = useState(false);

  const [saving, setSaving] = useState(false);

  // ---------- View modal (read-only detail popup, same shape as

  // PODetails' details popup, with an Edit button that hands off to the

  // existing Add/Edit form modal) ----------

  const [viewRow, setViewRow] = useState(null);

  const [viewOpen, setViewOpen] = useState(false);

  const [viewClosing, setViewClosing] = useState(false);

  // ---------- Bulk select / delete (same pattern as PO Details) ----------

  const [selectMode, setSelectMode] = useState(false);

  const [selectedIds, setSelectedIds] = useState(new Set());

  const [bulkDeleting, setBulkDeleting] = useState(false);

  const [deletingId, setDeletingId] = useState(null);

  const [menuOpen, setMenuOpen] = useState(false);

  const menuRef = useRef(null);

  // ---------- Model dropdown state ----------

  const [models, setModels] = useState([]);

  const [modelsLoading, setModelsLoading] = useState(false);

  const [modelsError, setModelsError] = useState("");

  const [productionUsers, setProductionUsers] = useState([]);

  const [usersLoading, setUsersLoading] = useState(false);

  const [usersError, setUsersError] = useState("");

  // ---------- Phase dropdown state (depends on selected model) ----------

  const [phases, setPhases] = useState([]);

  const [phasesLoading, setPhasesLoading] = useState(false);

  const [phasesError, setPhasesError] = useState("");

  useEffect(() => {

    const handleClickOutside = (e) => {

      if (menuRef.current && !menuRef.current.contains(e.target)) {

        setMenuOpen(false);

      }

    };

    document.addEventListener("mousedown", handleClickOutside);

    return () => document.removeEventListener("mousedown", handleClickOutside);

  }, []);

  // ---------- Fetch Assembly records from the backend (initial load + post-save refresh) ----------

  const fetchAssemblyUnits = useCallback(async ({ silent = false, targetPage } = {}) => {

    if (!silent) setRowsLoading(false);

    setRowsError("");

    try {

      const pageToFetch = targetPage ?? page;

      // Search and the toolbar filters run on the server. Filtering here instead used to
      // match only the rows the API had just paged back, so a search or a
      // dropdown selection silently missed every other page.
      const params = new URLSearchParams();
      params.set("page", String(pageToFetch));
      params.set("limit", String(pageSize));
      const search = query.trim();
      if (search) params.set("q", search);
      toFilterParams(rowFilters, PRODUCTION_FILTER_FIELDS).forEach((value, key) => params.append(key, value));

      // Production Date range.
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

      // The table needs only this page; every matching unit (`allRows`) is
      // fetched when the user exports, not on every load.
      const exportQuery = new URLSearchParams(params);
      exportQuery.delete("page");
      exportQuery.delete("limit");
      assemblyQueryRef.current = exportQuery.toString();
      params.set("includeAllRows", "0");

      const res = await api.get(`${API_BASE_URL}/assembly?${params.toString()}`);

      if (!res.data.success) {

        throw new Error(res.data.message || "Failed to load Assembly Units");

      }

      setRows(res.data.assemblyUnits || []);
      setFilterOptions(res.data.filterOptions || {});
      // Older backends omit the card counts; fall back to zeros rather than
      // undefined so the cards render instead of showing "undefined units".
      setStatusSummary(res.data.summary || {});
      const pagination = res.data.pagination;
      if (pagination) {
        setTotalPages(pagination.totalPages || 1);
        setTotalCount(pagination.totalCount || 0);
        if (pagination.page !== pageToFetch) setPage(pagination.page);
      }

    } catch (err) {

      setRowsError(extractErrorMessage(err, "Failed to load Assembly Units."));

    } finally {

      if (!silent) setRowsLoading(false);

    }

  }, [page, pageSize, query, rowFilters, isDateRangeActive, appliedFromDate, appliedToDate]);

  // Changing a filter has to restart at page 1, otherwise narrowing the result
  // set leaves the user parked on a page that no longer exists.
  const filterKey = `${query.trim()}|${JSON.stringify(rowFilters)}|${appliedFromDate}:${appliedToDate}`;
  const prevFilterKeyRef = useRef(filterKey);

  useEffect(() => {

    const filtersChanged = prevFilterKeyRef.current !== filterKey;
    prevFilterKeyRef.current = filterKey;
    if (filtersChanged && page !== 1) {
      setPage(1);
      return;
    }

    fetchAssemblyUnits({ targetPage: filtersChanged ? 1 : page });

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pageSize, filterKey]);

  // A dashboard KPI card deep-links here with `?field=<key>&value=<v>`, which
  // useDashboardDeepLink above already applies and then strips from the URL. This
  // effect only covers the raw `filterField`/`filterValue` pairs, so it merges
  // rather than replaces, and reads the live location instead of a stale copy.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const filterFields = params.getAll("filterField");
    const filterValues = params.getAll("filterValue");
    const urlFilters = {};
    filterFields.forEach((field, index) => {
      const value = filterValues[index];
      if (field && value && PRODUCTION_FILTER_FIELDS.some((option) => option.key === field)) {
        urlFilters[field] = value;
      }
    });
    if (Object.keys(urlFilters).length > 0) {
      setRowFilters((prev) => ({ ...prev, ...urlFilters }));
    }
  }, []);

  // Assembly and sale writes can both change the derived stock status, so an
  // open table refreshes itself instead of polling. Skipped while a form, QC
  // inspection, or bulk delete is running - those flows refresh when finished.
  useRealtime(["assembly_units", "sales"], () => fetchAssemblyUnits({ silent: true }), {
    guard: () => !(modalOpen || saving || qcInspectionSaving || bulkDeleting),
  });

  // ---------- Fetch Models from the existing Model Management backend ----------

  const fetchModels = useCallback(async () => {

    setModelsLoading(true);

    setModelsError("");

    try {

      const res = await api.get(`${API_BASE_URL}/models`);

      if (!res.data.success) {

        throw new Error(res.data.message || "Failed to load Models");

      }

      setModels(res.data.models || []);

    } catch (err) {

      setModelsError(extractErrorMessage(err, "Failed to load Models"));

    } finally {

      setModelsLoading(false);

    }

  }, []);

  useEffect(() => {

    fetchModels();

  }, [fetchModels]);

  const fetchProductionUsers = useCallback(async () => {
    setUsersLoading(true);
    setUsersError("");
    try {
      const res = await api.get(`${API_BASE_URL}/production-users`);
      if (!res.data.success) throw new Error(res.data.message || "Failed to load users");
      setProductionUsers(res.data.users || []);
    } catch (err) {
      setUsersError(extractErrorMessage(err, "Failed to load users"));
      setProductionUsers([]);
    } finally {
      setUsersLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canManageProduction) fetchProductionUsers();
  }, [canManageProduction, fetchProductionUsers]);

  useEffect(() => {

    if (!modalOpen) return;

    fetchModels();

  }, [modalOpen, fetchModels]);

  // ---------- Fetch Phases for a given Model ----------

  const fetchPhases = useCallback(async (modelId) => {

    setPhasesLoading(true);

    setPhasesError("");

    setPhases([]);

    try {

      const res = await api.get(`${API_BASE_URL}/models/${modelId}/phases`);

      if (!res.data.success) {

        throw new Error(res.data.message || "Failed to load Phases");

      }

      setPhases(res.data.phases || []);

    } catch (err) {

      setPhasesError(extractErrorMessage(err, "Failed to load Phases"));

      setPhases([]);

    } finally {

      setPhasesLoading(false);

    }

  }, []);

  const modelOptions = useMemo(

    () => models.map((m) => ({ value: m.id, label: m.name })),

    [models]

  );

  const phaseOptions = useMemo(

    () => phases.map((p) => ({ value: p.id, label: p.name })),

    [phases]

  );

  const userOptions = useMemo(() => {
    const options = productionUsers.map((user) => ({ value: user.id, label: user.name }));
    // A regular user cannot load the user list, so the edit form would show
    // "Select User" for Assembled / QC Done / Packaged By. Offer the people
    // already on the unit, so their names are shown (the fields stay locked).
    if (isRegularUser) {
      [["assembledById", "assembledBy"], ["qcById", "qcBy"], ["packagedById", "packagedBy"]].forEach(([idField, nameField]) => {
        const id = formValues[idField];
        const name = formValues[nameField];
        if (id && name && !options.some((option) => option.value === id)) options.push({ value: id, label: name });
      });
    }
    return options;
  }, [productionUsers, isRegularUser, formValues]);

  const handleUserSelect = (field) => (value) => {
    const selectedUser = productionUsers.find((user) => user.id === value);
    setFormValues((prev) => {
      const next = {
        ...prev,
        [field]: selectedUser?.name || "",
        [`${field}Id`]: selectedUser?.id || "",
      };
      return field === "qcBy" ? syncQcVerifiedBy(next, next.qcBy) : next;
    });
  };

  const handleModelSelect = (modelId) => {

    const found = models.find((m) => m.id === modelId);

    setFormValues((prev) => ({

      ...prev,

      modelId: found ? found.id : "",

      model: found ? found.name : "",

      phaseId: "",

      phase: "",

    }));

    setPhases([]);

    setPhasesError("");

    if (found) {

      fetchPhases(found.id);

    }

  };

  const handlePhaseSelect = (phaseId) => {

    const found = phases.find((p) => p.id === phaseId);

    setFormValues((prev) => ({

      ...prev,

      phaseId: found ? found.id : "",

      phase: found ? found.name : "",

    }));

  };

  // The API already applied the search and PageFilter to every unit before it cut
  // the page, so the server response is authoritative.
  const filteredRows = useMemo(() => rows, [rows]);

  // Which column header the user sorted by. DataTable owns the interaction and
  // reports it back, so the export can be written in the order on screen.
  const [tableSort, setTableSort] = useState(null);

  // Export Excel: every unit matching the current search/filters, in the
  // order on screen.
  const exportAllAssemblyRows = async () => {
    const params = new URLSearchParams(assemblyQueryRef.current);
    params.set("page", "1");
    params.set("limit", "1");
    params.set("includeAllRows", "1");
    const res = await api.get(`${API_BASE_URL}/assembly?${params.toString()}`, { __vectorBackground: true });
    const allRows = res.data.allRows || res.data.assemblyUnits || [];
    exportTableToExcel({ title: "Daily Production", columns, rows: sortRows(allRows, columns, tableSort) });
  };

  const openAddModal = () => {

    setIsEditMode(false);
    setEditOriginalValues(null);

    setFormValues(emptyAssemblyForm);

    // One item block to start with, added from the header button.
    setItemDrafts([nextAssemblyItem()]);

    setFormError("");

    setClosing(false);

    setPhases([]);

    setPhasesError("");

    setModalOpen(true);

    setMenuOpen(false);

  };

  const openEditModal = (row) => {

    setIsEditMode(true);
    if (isRegularUser) {
      const editable = new Set();
      if (isAssignedToMe(row, "assembledById", "assembledBy")) editable.add("stage");
      if (isAssignedToMe(row, "qcById", "qcBy")) editable.add("qc");
      if (isAssignedToMe(row, "packagedById", "packagedBy")) editable.add("packagingStatus");
      setUserEditableFields(editable);
    }

    const nextFormValues = {

      id: row.id,

      modelId: row.modelId || "",

      model: row.model || "",

      phaseId: row.phaseId || "",

      phase: row.phase || "",

      stage: row.stage || "",
      assembledBy: row.assembledBy || "",
      assembledById: row.assembledById || productionUsers.find((user) => user.name === row.assembledBy)?.id || "",

      unitNumber: row.unitNumber || "",

      serial: row.serial || "",
      serialNumbers: [row.serial || ""],

      technicianName: row.technicianName || "",

      date: row.date || "",

      qty: row.qty || "",

      qc: row.qc || "",

      qcBy: row.qcBy || "",
      qcById: row.qcById || productionUsers.find((user) => user.name === row.qcBy)?.id || "",

      packagingStatus: row.packagingStatus || "",

      packagedBy: row.packagedBy || "",
      packagedById: row.packagedById || productionUsers.find((user) => user.name === row.packagedBy)?.id || "",

      qcInspection: row.qcInspection || {},
      qcFailureHistory: normalizeQcFailureHistory(row.qcFailureHistory),

      remarks: row.remarks || "",

    };

    setFormValues(nextFormValues);
    setEditOriginalValues(nextFormValues);

    setFormError("");

    setClosing(false);

    if (row.modelId) {

      fetchPhases(row.modelId);

    } else {

      setPhases([]);

    }

    setPhasesError("");

    setModalOpen(true);

  };

  const requestClose = async (skipConfirmation = false) => {

    if (closing) return;

    const initialValues = isEditMode ? editOriginalValues : emptyAssemblyForm;
    if (skipConfirmation !== true && JSON.stringify(formValues) !== JSON.stringify(initialValues)) {
      const result = await swalConfirm({
        title: "Discard unsaved changes?",
        text: "Your assembly-unit changes will be lost unless you save them.",
        confirmText: "Discard changes",
      });
      if (!result.isConfirmed) return;
    }

    setClosing(true);

    setTimeout(() => {

      setModalOpen(false);

      setClosing(false);

      setFormValues(emptyAssemblyForm);

      setFormError("");

      setPhases([]);

      setPhasesError("");

      setIsEditMode(false);
      setEditOriginalValues(null);

      setQcInspectionTarget(null);
      setQcInspectionError("");

    }, 220);

  };

  const handleFormChange = (event) => {

    const { name, value } = event.target;

    if (name === "qc" && (value === "Passed" || value === "Failed")) {
      setQcInspectionDraft(normalizeQcInspection(formValues.qcInspection, formValues.qcBy || currentUserName, assemblerOf(formValues)));
      setQcInspectionError("");
      setQcInspectionTarget({ type: "form", previousQc: formValues.qc });
    }

    setFormValues((prev) => {
      const next = { ...prev, [name]: value };
      if (name === "qty" && !isEditMode) {
        const quantity = Math.max(0, Number(value) || 0);
        next.serialNumbers = [...(prev.serialNumbers || [])].slice(0, quantity);
        while (next.serialNumbers.length < quantity) next.serialNumbers.push("");
        next.serial = next.serialNumbers[0] || "";
      }
      if (name === "stage" && value !== "Completed") {
        next.qc = "";
        next.qcBy = "";
        next.qcById = "";
        next.qcInspection = {};
        next.packagingStatus = "";
        next.packagedBy = "";
        next.packagedById = "";
      }
      if (name === "qc" && value !== "Passed") {
        next.qcInspection = {};
        next.packagingStatus = "";
        next.packagedBy = "";
        next.packagedById = "";
      }
      return next;
    });

  };

  const handleSerialNumberChange = (index, value) => {
    setFormValues((prev) => {
      const serialNumbers = [...(prev.serialNumbers || [])];
      serialNumbers[index] = value.toUpperCase();
      return { ...prev, serialNumbers, serial: serialNumbers[0] || "" };
    });
  };

  // ---------- Add-form item blocks ----------

  const updateItemDraft = (index, mutator) =>
    setItemDrafts((current) =>
      current.map((draft, position) => (position === index ? mutator(draft) : draft))
    );

  const addItemDraft = () => {
    setItemDrafts((current) => [...current, nextAssemblyItem()]);
    // The form is the scroll container, so bring the new block into view.
    // Use setTimeout to ensure DOM has updated after state change
    setTimeout(() => {
      const form = formRef.current;
      const item = lastItemRef.current;
      if (form && item) {
        const formRect = form.getBoundingClientRect();
        const itemRect = item.getBoundingClientRect();
        const scrollTop = itemRect.top - formRect.top + form.scrollTop - 20;
        form.scrollTo({ top: scrollTop, behavior: "smooth" });
      } else if (item) {
        item.scrollIntoView({ block: "start", behavior: "smooth" });
      }
    }, 50);
  };

  const removeItemDraft = async (index) => {
    const draft = itemDrafts[index];
    const result = await swalConfirm({
      title: "Remove this item?",
      text: `Item ${index + 1}${draft?.serial ? ` (${draft.serial})` : ""} will be removed from this form.`,
      confirmText: "Remove item",
    });
    if (!result.isConfirmed) return;
    setItemDrafts((current) => current.filter((_, position) => position !== index));
  };

  // Opens the QC report for an item block. With several serials it starts on
  // the serials still without a report (all of them at first), pre-filled
  // from the block's last report so the rest are quick to confirm.
  const openItemQcReport = (index, draft, previousQc) => {
    const serials = blockSerials(draft);
    let selection = [];
    let base = draft?.qcInspection;
    let assembler = assemblerOf(draft);
    if (serials.length > 1) {
      const pending = serialQcResults(draft).filter((r) => !r.result).map((r) => r.serial);
      selection = pending.length ? pending : serials;
      base = draft?.qcLastReport || draft?.qcInspection;
      assembler = (draft?.assembledByMap || {})[selection[0]]?.assembledBy || assembler;
    }
    setQcSerialSelection(selection);
    setQcInspectionDraft(normalizeQcInspection(base, draft?.qcBy || currentUserName, assembler));
    setQcInspectionError("");
    setQcInspectionTarget({ type: "form", index, previousQc });
  };

  const handleItemField = (index, field, value) => {
    setFormError("");
    if (field === "qc" && (value === "Passed" || value === "Failed")) {
      const current = itemDrafts[index];
      openItemQcReport(index, current, current?.qc);
    }
    updateItemDraft(index, (draft) => {
      const next = { ...draft, [field]: value };
      // Changing the quantity resizes the serial list to match it.
      if (field === "qty") {
        const quantity = Math.max(0, Number(value) || 0);
        next.serialNumbers = [...(draft.serialNumbers || [])].slice(0, quantity);
        while (next.serialNumbers.length < quantity) next.serialNumbers.push("");
        next.serial = next.serialNumbers[0] || "";
      }
      // The QC and packaging steps only exist once assembly is complete.
      if (field === "stage" && value !== "Completed") {
        next.qc = "";
        next.qcBy = "";
        next.qcById = "";
        next.qcInspection = {};
        next.packagingStatus = "";
        next.packagedBy = "";
        next.packagedById = "";
      }
      if (field === "qc" && value !== "Passed" && value !== "Failed") {
        next.qcBySerial = {};
        next.qcLastReport = null;
      }
      if (field === "qc" && value !== "Passed" && !(value === "Failed" && isMultiSerialBlock(draft))) {
        next.qcInspection = {};
        next.packagingStatus = "";
        next.packagedBy = "";
        next.packagedById = "";
      }
      return next;
    });
  };

  const handleItemUser = (index, field) => (value) => {
    const selectedUser = productionUsers.find((user) => user.id === value);
    handleItemField(index, field, selectedUser?.name || "");
    updateItemDraft(index, (draft) => {
      const next = { ...draft, [`${field}Id`]: selectedUser?.id || "" };
      return field === "qcBy" ? syncQcVerifiedBy(next, selectedUser?.name || "") : next;
    });
  };

  const handleItemSerialChange = (index, serialIndex, value) => {
    setFormError("");
    updateItemDraft(index, (draft) => {
      const serialNumbers = [...(draft.serialNumbers || [])];
      const previous = serialNumbers[serialIndex] || "";
      serialNumbers[serialIndex] = value.toUpperCase();
      // The assembler is attached to the serial number, so the entry moves
      // with it when the serial is retyped.
      const assembledByMap = { ...(draft.assembledByMap || {}) };
      if (previous && assembledByMap[previous]) {
        delete assembledByMap[previous];
      }
      const qcBySerial = { ...(draft.qcBySerial || {}) };
      delete qcBySerial[previous.trim().toUpperCase()];
      return { ...draft, serialNumbers, assembledByMap, qcBySerial, serial: serialNumbers[0] || "" };
    });
  };

  const handleItemAssembler = (index, serialIndex, userId) => {
    setFormError("");
    const selectedUser = productionUsers.find((user) => user.id === userId);
    updateItemDraft(index, (draft) => {
      const serialNumbers = [...(draft.serialNumbers || [])];
      const serial = serialNumbers[serialIndex] || "";
      const assembledByMap = { ...(draft.assembledByMap || {}) };
      if (serial) {
        if (selectedUser) {
          assembledByMap[serial] = { assembledBy: selectedUser.name, assembledById: selectedUser.id };
        } else {
          delete assembledByMap[serial];
        }
      }
      // The record itself carries the first serial's assembler, which is what
      // the backend requires on every serial's document.
      const primary = assembledByMap[serialNumbers[0] || ""];
      return {
        ...draft,
        assembledByMap,
        assembledBy: primary?.assembledBy || "",
        assembledById: primary?.assembledById || "",
      };
    });
  };

  // The QC report dialog writes to whichever unit is being edited: the form
  // itself in Edit mode, or one item block in Add mode.
  const updateUnitUnderQc = (mutator) => {
    const index = qcInspectionTarget?.index;
    if (!isEditMode && index != null) {
      updateItemDraft(index, mutator);
      return;
    }
    setFormValues((current) => mutator(current));
  };

  const handleQcInspectionFieldChange = (event) => {
    const { name, value } = event.target;
    setQcInspectionDraft((current) => ({ ...current, [name]: value }));
    setQcInspectionError("");
  };

  // Sign-off fields that are chosen from the user list rather than typed. The
  // draft stores the display *name* (that is what gets persisted and printed on
  // the report), so the id coming out of the select is resolved back to a name.
  // Reports saved before this field was a dropdown hold a plain typed name, so
  // that name is carried through as an extra option instead of being dropped.
  const handleQcInspectionUserSelect = (field) => (value) => {
    const selectedUser = productionUsers.find((user) => user.id === value);
    setQcInspectionDraft((current) => ({
      ...current,
      [field]: selectedUser?.name || value || "",
    }));
    setQcInspectionError("");
  };

  const handleQcCheckChange = (key, value) => {
    setQcInspectionDraft((current) => ({
      ...current,
      checks: { ...current.checks, [key]: value },
    }));
    setQcInspectionError("");
  };

  const cancelQcInspection = () => {
    if (qcInspectionSaving) return;
    // A block with per-serial reports keeps the ones already done.
    const multiDraft = !isEditMode && qcInspectionTarget?.index != null ? itemDrafts[qcInspectionTarget.index] : null;
    if (multiDraft && isMultiSerialBlock(multiDraft) && Object.keys(multiDraft.qcBySerial || {}).length) {
      updateItemDraft(qcInspectionTarget.index, summariseSerialQc);
      setQcInspectionTarget(null);
      setQcInspectionError("");
      return;
    }
    if (qcInspectionTarget?.type === "form") {
      updateUnitUnderQc((current) => {
        const keepExistingPackaging = qcInspectionTarget.previousQc === "Passed" &&
          isQcInspectionComplete(current.qcInspection);
        return {
          ...current,
          qc: qcInspectionTarget.previousQc || "",
          packagingStatus: keepExistingPackaging ? current.packagingStatus : "",
          packagedBy: keepExistingPackaging ? current.packagedBy : "",
          packagedById: keepExistingPackaging ? current.packagedById : "",
        };
      });
    }
    setQcInspectionTarget(null);
    setQcInspectionError("");
  };

  const completeQcInspection = async () => {
    const error = validateQcInspection(qcInspectionDraft);
    if (error) {
      setQcInspectionError(error);
      return;
    }

    const failedItems = getFailedQcItems(qcInspectionDraft);
    const completedReport = {
      ...qcInspectionDraft,
      completedAt: new Date().toISOString(),
    };

    // The person who verifies the report is the one who did the QC, so
    // "Verified By" fills the unit's "QC Done By".
    const verifiedByName = String(qcInspectionDraft.verifiedBy || "").trim();
    const verifiedByUser = productionUsers.find((user) => user.name === verifiedByName);
    const qcDoneBy = verifiedByName
      ? { qcBy: verifiedByName, qcById: verifiedByUser?.id || "" }
      : {};

    // Add form, block with several serials: this report is the result of
    // the ticked serials only; the others keep theirs or are still to do.
    const multiIndex = !isEditMode ? qcInspectionTarget?.index : null;
    const multiDraft = multiIndex != null ? itemDrafts[multiIndex] : null;
    if (qcInspectionTarget?.type === "form" && multiDraft && isMultiSerialBlock(multiDraft)) {
      const selected = qcSerialSelection.filter((serial) => blockSerials(multiDraft).includes(serial));
      if (!selected.length) {
        setQcInspectionError("Tick at least one serial number this report is for.");
        return;
      }
      const failureEntry = failedItems.length ? buildQcFailureEntry(qcInspectionDraft) : null;
      const qcBySerial = { ...(multiDraft.qcBySerial || {}) };
      selected.forEach((serial) => {
        const previous = qcBySerial[serial] || {};
        qcBySerial[serial] = {
          qc: failureEntry ? "Failed" : "Passed",
          qcInspection: failureEntry ? {} : completedReport,
          qcFailureHistory: failureEntry
            ? [...normalizeQcFailureHistory(previous.qcFailureHistory), failureEntry]
            : normalizeQcFailureHistory(previous.qcFailureHistory),
          ...qcDoneBy,
        };
      });
      const nextDraft = summariseSerialQc({
        ...multiDraft,
        ...qcDoneBy,
        qcBySerial,
        qcLastReport: { ...qcInspectionDraft },
      });
      updateItemDraft(multiIndex, () => nextDraft);
      const pending = serialQcResults(nextDraft).filter((r) => !r.result).map((r) => r.serial);
      if (pending.length) {
        // Straight on to the next serials, pre-filled from this report.
        setQcSerialSelection(pending);
        setQcInspectionDraft(normalizeQcInspection(
          qcInspectionDraft, nextDraft.qcBy || currentUserName,
          (nextDraft.assembledByMap || {})[pending[0]]?.assembledBy || assemblerOf(nextDraft),
        ));
        setQcInspectionError("");
        setQcInspectionTarget({ type: "form", index: multiIndex, previousQc: nextDraft.qc });
        return;
      }
      setQcInspectionTarget(null);
      setQcInspectionError("");
      const results = serialQcResults(nextDraft);
      const passedCount = results.filter((r) => r.result?.qc === "Passed").length;
      await swalSuccess(
        "QC Reports Completed",
        `${passedCount} of ${results.length} serial numbers passed. Save the Assembly Unit to keep the reports.`
      );
      return;
    }

    if (qcInspectionTarget?.type === "form") {
      if (failedItems.length) {
        const failureEntry = buildQcFailureEntry(qcInspectionDraft);
        updateUnitUnderQc((current) => ({
          ...current,
          ...qcDoneBy,
          qc: "Failed",
          qcInspection: {},
          qcFailureHistory: [
            ...normalizeQcFailureHistory(current.qcFailureHistory),
            failureEntry,
          ],
          packagingStatus: "",
          packagedBy: "",
          packagedById: "",
        }));
        setQcInspectionTarget(null);
        setQcInspectionError("");
        await swalSuccess(
          "QC Failure Recorded",
          `${failedItems.length} failed check${failedItems.length === 1 ? "" : "s"} added to the history. Save the Assembly Unit to persist it.`
        );
        return;
      }
      updateUnitUnderQc((current) => ({
        ...current,
        ...qcDoneBy,
        qc: "Passed",
        qcInspection: completedReport,
      }));
      setQcInspectionTarget(null);
      setQcInspectionError("");
      return;
    }

    const row = qcInspectionTarget?.row;
    if (!row?.id) return;
    setQcInspectionSaving(true);
    try {
      const response = failedItems.length
        ? await api.post(`${API_BASE_URL}/assembly/${row.id}/qc-failures`, {
            qcInspection: qcInspectionDraft,
          })
        : await api.put(`${API_BASE_URL}/assembly/${row.id}`, {
            qc: "Passed",
            qcInspection: completedReport,
            // A regular user may only send their own status fields, and is
            // already the unit's QC Done By.
            ...(isRegularUser ? {} : qcDoneBy),
          });
      if (!response.data.success) throw new Error(response.data.message || "Failed to save QC inspection");
      const updatedRow = response.data.assemblyUnit;
      setRows((current) => current.map((item) => item.id === row.id ? { ...item, ...updatedRow } : item));
      setQcInspectionTarget(null);
      setQcInspectionError("");
      await swalSuccess(
        failedItems.length ? "QC Failure Logged" : "QC Inspection Completed",
        failedItems.length
          ? `${failedItems.length} failed check${failedItems.length === 1 ? "" : "s"} saved with the current date and time.`
          : "QC passed. Packaging Status is now available."
      );
    } catch (err) {
      setQcInspectionError(extractErrorMessage(err, "The QC inspection could not be saved."));
    } finally {
      setQcInspectionSaving(false);
    }
  };

  const downloadQcReportFor = async (record, setError = setFormError) => {
    if (!isQcInspectionComplete(record?.qcInspection)) {
      setError("Complete the QC inspection report before downloading the PDF.");
      return;
    }
    try {
      await exportQcReportToPdf({
        model: record.model,
        serial: record.serial,
        logoUrl: VECTOR_PDF_LOGO_URL,
        inspection: {
          ...record.qcInspection,
          items: QC_INSPECTION_ITEMS.map((item) => ({
            ...item,
            status: record.qcInspection.checks?.[item.key] || "",
          })),
        },
      });
    } catch (error) {
      setError(error?.message || "The QC report PDF could not be generated.");
    }
  };

  // ---------- Regular users: edit only their own statuses ----------
  // A regular user opens the same View -> Edit form as everyone else, but may
  // change only the statuses of the unit they are assigned to: Assembly
  // Status as its Assembled By, QC Status as its QC Done By, Packaging Status
  // as its Packaged By. Every other field is locked, and saving sends only
  // those fields; the backend enforces the same rule (USER_STATUS_FIELDS).
  const isAssignedToMe = useCallback((row, idField, nameField) => {
    const assignedId = String(row?.[idField] || "").trim();
    if (assignedId) return Boolean(currentUserId) && assignedId === String(currentUserId);
    const assignedName = String(row?.[nameField] || "").trim().toLowerCase();
    return Boolean(assignedName) && assignedName === String(currentUserName || "").trim().toLowerCase();
  }, [currentUserId, currentUserName]);

  const [userEditableFields, setUserEditableFields] = useState(() => new Set());
  const userEditable = (field) => !isRegularUser || userEditableFields.has(field);

  // ---------- View modal open/close ----------

  const openView = (row) => {

    setViewRow(row);

    setViewClosing(false);

    setViewOpen(true);

    setMenuOpen(false);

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

  const openQcReportView = (row) => {
    if (
      !isQcInspectionComplete(row?.qcInspection) &&
      normalizeQcFailureHistory(row?.qcFailureHistory).length === 0
    ) return;
    setQcInspectionDraft(normalizeQcInspection(row.qcInspection));
    setQcInspectionError("");
    setQcInspectionTarget({ type: "view", row });
  };

  // Edit-from-view hands off to the existing, fully-featured Add/Edit

  // form modal (same cascading Model -> Phase logic, same field

  // validation) instead of duplicating that logic in a second form.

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

  // ---------- Save/Update Assembly record to the backend, then refresh the table ----------

  // Serials from `serials` already recorded on another unit. In Edit mode the
  // unit's own unchanged serial is skipped, so the unit can still be saved.
  // The lookups run in parallel and skip the GET cache so a unit saved a moment
  // ago is seen.
  const findTakenSerials = async (serials) => {
    const originalSerial = String(editOriginalValues?.serial || "").trim().toUpperCase();
    const wanted = [...new Set(serials.map((serial) => String(serial || "").trim().toUpperCase()).filter(Boolean))]
      .filter((serial) => !(isEditMode && serial === originalSerial));
    const results = await Promise.all(wanted.map(async (serial) => {
      const lookup = await api.get(`${API_BASE_URL}/assembly`, {
        params: { q: serial, page: 1, limit: 100, _fresh: Date.now() },
        __vectorSuppressLoader: true,
      });
      const matches = [...(lookup.data?.assemblyUnits || []), ...(lookup.data?.allRows || [])];
      return matches.some((unit) => (
        String(unit.serial || "").trim().toUpperCase() === serial && unit.id !== formValues.id
      )) ? serial : null;
    }));
    return results.filter(Boolean);
  };

  // Warns as soon as a serial that is already in use is typed, rather than
  // only when Save is pressed.
  const checkSerialOnBlur = async (value) => {
    const serial = String(value || "").trim();
    if (!serial) return;
    try {
      const taken = await findTakenSerials([serial]);
      if (taken.length) {
        reportSaveBlocked(`Serial number already exists: ${taken.join(", ")}. Each serial number can be used only once.`);
      }
    } catch {
      // The check on Save still runs; a failed lookup here must not block typing.
    }
  };

  const handleSave = async (addAnother = false) => {

    if (saving) return;

    // Edit mode keeps its single-record form.  Add mode is a list of unit
    // blocks: each one is saved as its own Assembly Unit, sharing the header's
    // Date / Model / Phase.
    const units = isEditMode
      ? [formValues]
      : itemDrafts.map((draft) => ({ ...formValues, ...draft }));

    if (!isEditMode && !itemDrafts.length) {
      setFormError('Add at least one unit with the "Add item" button in the header.');
      return;
    }

    for (let index = 0; index < units.length; index += 1) {
      const error = validateAssemblyForm(units[index], { validateSerialList: !isEditMode });
      if (error) {
        reportSaveBlocked(isEditMode ? error : `Item ${index + 1}: ${error}`);
        return;
      }
    }

    // Each block is posted separately, so the server only sees one block's
    // serials at a time. Catch a serial typed in two blocks before the first
    // one is saved. Serials already recorded are rejected by the server.
    const seenSerials = new Set();
    const repeatedSerials = new Set();
    units.forEach((unit) => {
      const serials = Array.isArray(unit.serialNumbers) && unit.serialNumbers.length
        ? unit.serialNumbers
        : [unit.serial];
      serials.map((serial) => String(serial || "").trim().toUpperCase()).filter(Boolean).forEach((serial) => {
        if (seenSerials.has(serial)) repeatedSerials.add(serial);
        seenSerials.add(serial);
      });
    });
    if (repeatedSerials.size) {
      reportSaveBlocked(`Duplicate serial number: ${[...repeatedSerials].join(", ")}. Each serial number can be used only once.`);
      return;
    }

    setSaving(true);

    setFormError("");

    try {
      // A serial already recorded on another unit is refused here as well as
      // by the server. In Edit mode only a changed serial is checked, so a unit
      // can still be edited while its unchanged serial is looked up.
      const takenSerials = await findTakenSerials([...seenSerials]);
      if (takenSerials.length) {
        setSaving(false);
        reportSaveBlocked(`Serial number already exists: ${takenSerials.join(", ")}. Each serial number can be used only once.`);
        return;
      }

      let res;

      if (isEditMode) {
        let payload = buildAssemblyUpdatePayload(formValues, editOriginalValues);
        if (isRegularUser) {
          // Only the statuses assigned to this user (plus the QC report that
          // must accompany a Passed QC) are sent; anything else is dropped.
          payload = Object.fromEntries(Object.entries(payload).filter(([field]) => (
            userEditableFields.has(field)
            || (field === "qcInspection" && userEditableFields.has("qc") && formValues.qc === "Passed")
          )));
        }
        if (Object.keys(payload).length === 0) {
          setSaving(false);
          setFormError("No changes to update.");
          return;
        }
        res = await api.put(`${API_BASE_URL}/assembly/${formValues.id}`, payload);
      } else {
        // One request per block, so a later failure cannot lose earlier units.
        res = { data: { success: true } };
        for (const unit of units) {
          res = await api.post(`${API_BASE_URL}/assembly`, unit);
          if (!res.data.success) {
            throw new Error(res.data.message || "Failed to save Assembly Unit");
          }
        }
      }

      if (!res.data.success) {

        throw new Error(res.data.message || "Failed to save Assembly Unit");

      }

      setSaving(false);

      requestClose(true);

      await swalSuccess(

        isEditMode ? "Assembly Unit Updated" : isProductionIncharge ? "Production Task Assigned" : "Assembly Unit Saved",

        `The Assembly Unit has been ${isEditMode ? "updated" : "saved"} successfully.`

      );

      await fetchAssemblyUnits({ silent: true, targetPage: page });

    } catch (err) {

      setSaving(false);

      setFormError(extractErrorMessage(err, "Something went wrong while saving. Please try again."));

    }

  };

  // ---------- Single-row delete ----------

  const handleDeleteClick = async (row) => {

    const id = getRowId(row);

    if (!id) return;

    const result = await swalConfirm({

      title: "Delete this record?",

      text: "Are you sure you want to delete this Assembly Unit? This action cannot be undone.",

    });

    if (!result.isConfirmed) return;

    setDeletingId(id);

    try {

      const res = await api.delete(`${API_BASE_URL}/assembly/${id}`);

      if (!res.data.success) {

        throw new Error(res.data.message || "Failed to delete Assembly Unit");

      }

      await fetchAssemblyUnits({ silent: true, targetPage: rows.length === 1 && page > 1 ? page - 1 : page });

      swalSuccess("Assembly Unit Deleted", "The record has been removed successfully.");

    } catch (err) {

      swalError("Delete failed", extractErrorMessage(err, "Something went wrong while deleting."));

    } finally {

      setDeletingId(null);

    }

  };

  // ---------- Bulk select / delete (mirrors PO Details) ----------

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

      title: "Delete selected Assembly Units?",

      text: `Delete ${selectedIds.size} selected Assembly Unit(s)? This cannot be undone.`,

    });

    if (!result.isConfirmed) return;

    setBulkDeleting(true);

    try {

      const res = await api.post(`${API_BASE_URL}/assembly/bulk-delete`, {

        ids: Array.from(selectedIds),

      });

      if (!res.data.success) {

        throw new Error(res.data.message || "Failed to delete Assembly Units");

      }

      const deletedCount = selectedIds.size;

      setSelectMode(false);

      setSelectedIds(new Set());

      setMenuOpen(false);

      await fetchAssemblyUnits({ silent: true, targetPage: rows.length === deletedCount && page > 1 ? page - 1 : page });

      swalSuccess("Assembly Units Deleted", `${deletedCount} record(s) removed.`);

    } catch (err) {

      swalError("Delete failed", extractErrorMessage(err, "Something went wrong while deleting."));

    } finally {

      setBulkDeleting(false);

    }

  };

  // ---------- Table columns: prepend a checkbox column while in select mode ----------

  const tableColumns = useMemo(() => {
    // Every role sees statuses as plain text; the table is for reading only.
    const roleColumns = columns;

    if (!selectMode) return roleColumns;

    const selectColumn = {

      key: "__select",

      label: "",

      // Checkbox column - there is no value behind it to sort by.
      sortable: false,

      render: (row) => {

        const id = getRowId(row);

        return (
<input

            type="checkbox"

            className="production-row-checkbox"

            checked={selectedIds.has(id)}

            onChange={() => toggleSelectOne(id)}

            onClick={(e) => e.stopPropagation()}

            aria-label="Select row"

          />

        );

      },

    };

    return [selectColumn, ...roleColumns];

  }, [selectMode, selectedIds]);

  const phaseDisabled = !formValues.modelId;
  const qcEnabled = formValues.stage === "Completed";
  const packagingEnabled = qcEnabled && formValues.qc === "Passed" && isQcInspectionComplete(formValues.qcInspection);
  const qcReportReadOnly = qcInspectionTarget?.type === "view";
  // In Add mode the serials live in the item block the report belongs to.
  const qcUnitSerial =
    qcInspectionTarget?.index != null
      ? (itemDrafts[qcInspectionTarget.index]?.serial || "")
      : formValues.serial;
  const qcFailureHistory = normalizeQcFailureHistory(
    qcInspectionTarget?.type === "form"
      ? formValues.qcFailureHistory
      : qcInspectionTarget?.row?.qcFailureHistory
  );
  const qcFailureOnlyView = qcReportReadOnly && !isQcInspectionComplete(qcInspectionTarget?.row?.qcInspection);
  // Add form, block with 2+ serials: the report has a serial picker.
  const qcPopupBlock = !isEditMode && qcInspectionTarget?.type === "form" && qcInspectionTarget?.index != null
    ? itemDrafts[qcInspectionTarget.index]
    : null;
  const qcPopupSerials = qcPopupBlock && isMultiSerialBlock(qcPopupBlock) ? serialQcResults(qcPopupBlock) : [];
  const toggleQcSerial = (serial) => {
    setQcSerialSelection((current) => (current.includes(serial) ? current.filter((s) => s !== serial) : [...current, serial]));
    setQcInspectionError("");
  };
  const qcDraftFailureCount = getFailedQcItems(qcInspectionDraft).length;

  // "Verified By" is picked from the user list. Its stored value is a name, so
  // the trigger needs the matching user id, and a name typed before the field
  // became a dropdown is kept selectable so existing reports still display it.
  const qcVerifiedByName = String(qcInspectionDraft?.verifiedBy || "").trim();
  const qcVerifiedByValue = qcVerifiedByName
    ? productionUsers.find((user) => user.name === qcVerifiedByName)?.id || qcVerifiedByName
    : "";
  const qcVerifiedByOptions = useMemo(() => {
    if (!qcVerifiedByName || userOptions.some((option) => option.label === qcVerifiedByName)) {
      return userOptions;
    }
    return [...userOptions, { value: qcVerifiedByName, label: qcVerifiedByName }];
  }, [userOptions, qcVerifiedByName]);

  // "Checked By" offers the same users and production incharges as "Verified
  // By". A name saved before this was a dropdown stays selectable so old
  // reports still show it.
  const qcCheckedByName = String(qcInspectionDraft?.checkedBy || "").trim();
  const qcCheckedByValue = qcCheckedByName
    ? productionUsers.find((user) => user.name === qcCheckedByName)?.id || qcCheckedByName
    : "";
  const qcCheckedByOptions = useMemo(() => {
    if (!qcCheckedByName || userOptions.some((option) => option.label === qcCheckedByName)) {
      return userOptions;
    }
    return [...userOptions, { value: qcCheckedByName, label: qcCheckedByName }];
  }, [userOptions, qcCheckedByName]);

  const phaseEmptyMessage = phasesError

    ? phasesError

    : "No Phases Available for this model.";

  // The button is enabled once the required assembly fields are complete.

  // catching missing fields after the user clicks Save.

  // A save that cannot go through says why in a popup: the inline error sits at
  // the top of a long scrolling form, so it is easy to miss.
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

  // Only a save in progress disables the button. An incomplete form stays
  // clickable so handleSave can say what is missing (or which serial already
  // exists) instead of the button silently doing nothing.
  const saveDisabled = saving;

  useEffect(() => {
    api.get(`${API_BASE_URL}/dashboard`, { __vectorBackground: true })
      .then((response) => setProductionStats(response.data))
      .catch(() => {});
  }, []);

  useEffect(() => {
    prepareQcReportPdf(VECTOR_PDF_LOGO_URL).catch(() => {});
  }, []);

  const productionMonths = useMemo(() => {
    const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const assembled = names.map((month) => ({ month, units: 0 }));
    const qc = names.map((month) => ({ month, Passed: 0, Failed: 0, Pending: 0, "Under Inspection": 0 }));
    const packaged = names.map((month) => ({ month, Packed: 0, Pending: 0, "In Progress": 0 }));
    const matches = (period) => (graphYear === "all" || String(period).startsWith(graphYear)) && (graphMonth === "all" || String(period).slice(5, 7) === graphMonth);
    (productionStats?.assembledByMonth || []).forEach((item) => { if (!matches(item.period)) return; const i = Number(String(item.period).slice(5, 7)) - 1; if (i >= 0 && i < 12) assembled[i].units += Number(item.units || 0); });
    (productionStats?.qcByMonthStatus || []).forEach((item) => { if (!matches(item.period)) return; const i = Number(String(item.period).slice(5, 7)) - 1; if (i >= 0 && i < 12 && item.status in qc[i]) qc[i][item.status] += Number(item.units || 0); });
    (productionStats?.packagedByMonthStatus || []).forEach((item) => { if (!matches(item.period)) return; const i = Number(String(item.period).slice(5, 7)) - 1; if (i >= 0 && i < 12 && item.status in packaged[i]) packaged[i][item.status] += Number(item.units || 0); });
    return { assembled, qc, packaged };
  }, [productionStats, graphYear, graphMonth]);
  const graphYears = useMemo(() => Array.from(new Set(["2025", ...[
    ...(productionStats?.assembledByMonth || []),
    ...(productionStats?.qcByMonthStatus || []),
    ...(productionStats?.packagedByMonthStatus || []),
  ].map((item) => String(item.period || "").slice(0, 4)).filter((year) => /^\d{4}$/.test(year))])).sort().reverse(), [productionStats]);
  const graphMonths = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const graphFilters = <div className="production-graph-filters"><label>Year <select value={graphYear} onChange={(event) => setGraphYear(event.target.value)}><option value="all">All years</option>{graphYears.map((year) => <option key={year} value={year}>{year}</option>)}</select></label><label>Month <select value={graphMonth} onChange={(event) => setGraphMonth(event.target.value)}><option value="all">All months</option>{graphMonths.map((month, index) => <option key={month} value={String(index + 1).padStart(2, "0")}>{month}</option>)}</select></label><button type="button" onClick={() => { setGraphYear("all"); setGraphMonth("all"); }}>Clear</button></div>;

  return (
<div className={`production-page${isRegularUser ? " production-user-view" : ""}`}>
<section className="production-graphs">
  <div className={`production-graph${expandedGraph === "assembled" ? " production-graph-expanded" : ""}`}><div className="production-graph-heading"><h3>Monthly Units Assembled</h3><div>{graphFilters}<button className="production-graph-expand" type="button" onClick={() => setExpandedGraph(expandedGraph === "assembled" ? null : "assembled")} aria-label="Expand assembled units graph">{expandedGraph === "assembled" ? <Minimize2 size={16} /> : <Expand size={16} />}</button></div></div><ResponsiveContainer width="100%" height={expandedGraph === "assembled" ? 620 : 220}><LineChart data={productionMonths.assembled}><CartesianGrid stroke={chartTheme.grid} vertical={false} /><XAxis dataKey="month" tick={{ fill: chartTheme.axis }} /><YAxis allowDecimals={false} tick={{ fill: chartTheme.axis }} /><Tooltip contentStyle={chartTheme.tooltip} /><Line dataKey="units" name="Assembled units" stroke={chartTheme.accent} strokeWidth={3} /></LineChart></ResponsiveContainer></div>
  <div className={`production-graph${expandedGraph === "qc" ? " production-graph-expanded" : ""}`}><div className="production-graph-heading"><h3>Monthly QC Status</h3><div>{graphFilters}<button className="production-graph-expand" type="button" onClick={() => setExpandedGraph(expandedGraph === "qc" ? null : "qc")} aria-label="Expand QC graph">{expandedGraph === "qc" ? <Minimize2 size={16} /> : <Expand size={16} />}</button></div></div><ResponsiveContainer width="100%" height={expandedGraph === "qc" ? 620 : 220}><BarChart data={productionMonths.qc}><CartesianGrid stroke={chartTheme.grid} vertical={false} /><XAxis dataKey="month" tick={{ fill: chartTheme.axis }} /><YAxis allowDecimals={false} tick={{ fill: chartTheme.axis }} /><Tooltip contentStyle={chartTheme.tooltip} itemSorter={(item) => ["Passed", "Failed", "Under Inspection", "Pending"].indexOf(item.dataKey)} /><Legend /><Bar dataKey="Passed" stackId="qc" fill={chartTheme.success} /><Bar dataKey="Failed" stackId="qc" fill={chartTheme.danger} /><Bar dataKey="Under Inspection" stackId="qc" fill={chartTheme.warning} /><Bar dataKey="Pending" stackId="qc" fill={chartTheme.muted} /></BarChart></ResponsiveContainer></div>
  <div className={`production-graph${expandedGraph === "packaged" ? " production-graph-expanded" : ""}`}><div className="production-graph-heading"><h3>Monthly Packaging Status</h3><div>{graphFilters}<button className="production-graph-expand" type="button" onClick={() => setExpandedGraph(expandedGraph === "packaged" ? null : "packaged")} aria-label="Expand packaging graph">{expandedGraph === "packaged" ? <Minimize2 size={16} /> : <Expand size={16} />}</button></div></div><ResponsiveContainer width="100%" height={expandedGraph === "packaged" ? 620 : 220}><BarChart data={productionMonths.packaged}><CartesianGrid stroke={chartTheme.grid} vertical={false} /><XAxis dataKey="month" tick={{ fill: chartTheme.axis }} /><YAxis allowDecimals={false} tick={{ fill: chartTheme.axis }} /><Tooltip contentStyle={chartTheme.tooltip} itemSorter={(item) => ["Packed", "Pending", "In Progress"].indexOf(item.dataKey)} /><Legend /><Bar dataKey="Packed" stackId="pack" fill={chartTheme.success} /><Bar dataKey="Pending" stackId="pack" fill={chartTheme.muted} /><Bar dataKey="In Progress" stackId="pack" fill={chartTheme.warning} /></BarChart></ResponsiveContainer></div>
</section>
<div className="production-toolbar">
        <div className="production-toolbar-actions">
          <label className="production-model-filter">
            <span>Model</span>
            <SearchableSelect
              value={rowFilters.model || ""}
              onChange={handleModelFilterChange}
              options={[
                { value: "", label: "All models" },
                ...(filterOptions.model || []).map((model) => ({ value: model, label: model })),
              ]}
              placeholder="All models"
            />
          </label>

          {selectMode ? (
<>
<button type="button" className="production-add-btn" onClick={toggleSelectAll}>
<Check size={16} /> {allSelected ? "Deselect All" : "Select All"}
</button>
<button

                type="button"

                className="production-add-btn"

                onClick={handleDeleteSelected}

                disabled={selectedIds.size === 0 || bulkDeleting}
>
<Trash2 size={16} />

                {bulkDeleting ? "Deleting..." : `Delete (${selectedIds.size})`}
</button>
<button type="button" className="production-add-btn" onClick={toggleSelectMode}>
<X size={16} /> Cancel
</button>
</>

          ) : (
<>
<button type="button" className="production-add-btn" onClick={openAddModal}>
<Plus size={18} />

                {addActionLabel}
</button>
<button type="button" className="production-delete-btn" onClick={toggleSelectMode}>
<Trash2 size={16} /> Delete
</button>
</>

          )}
</div>

        <div className="production-kebab-wrapper" ref={menuRef}>
<button

            type="button"

            className="production-kebab-btn"

            onClick={() => setMenuOpen((prev) => !prev)}

            aria-label="More actions"
>
<MoreVertical size={20} />
</button>

          {menuOpen && (
<div className="production-kebab-menu">

              {selectMode ? (
<>
<button type="button" className="production-menu-item" onClick={toggleSelectAll}>
<Check size={16} /> {allSelected ? "Deselect All" : "Select All"}
</button>
<button

                    type="button"

                    className="production-menu-item"

                    onClick={handleDeleteSelected}

                    disabled={selectedIds.size === 0 || bulkDeleting}
>
<Trash2 size={16} />

                    {bulkDeleting ? "Deleting..." : `Delete (${selectedIds.size})`}
</button>
<button type="button" className="production-menu-item" onClick={toggleSelectMode}>
<X size={16} /> Cancel
</button>
</>

              ) : (
<>
<button type="button" className="production-menu-item" onClick={openAddModal}>
<Plus size={16} /> {addActionLabel}
</button>
<button type="button" className="production-menu-item" onClick={toggleSelectMode}>
<Trash2 size={16} /> Delete
</button>
</>

              )}
</div>

          )}
</div>
</div>

{/* Status cards double as the drill-down for the dashboard KPI row: clicking one
            applies the same filter the deep link uses, so both routes agree. */}
        {/* Hidden for the User role: their list holds only units assigned to
            them, so the counts read as company figures that are mostly 0. */}
        {dashboardHeading ? (
          <h2 className="dp-focus-heading">{dashboardHeading}</h2>
        ) : isRegularUser ? null : (
        <div className="dp-status-cards">
          {STATUS_CARDS.map((card) => {
            const active = rowFilters[card.field] === card.value;
            const count = Number(statusSummary[card.key]) || 0;
            return (
              <button
                key={card.key}
                type="button"
                className={`dp-status-card${active ? " is-active" : ""}`}
                onClick={() => toggleStatusCard(card.field, card.value)}
                aria-pressed={active}
              >
                <span className="dp-status-card-label">{card.label}</span>
                <span className="dp-status-card-value">{count} units</span>
                <span className="dp-status-card-detail">
                  {active ? "Showing these units" : "Click to list these units"}
                </span>
              </button>
            );
          })}
        </div>
        )}

<div className="panel">
        <div className="table-controls-row">
          <div className="table-controls-primary">
            <FilterModal rows={rows} options={filterOptions} fields={PRODUCTION_FILTER_FIELDS} value={rowFilters} onChange={handleRowFiltersChange} />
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
              startLabel="From Date"
              endLabel="To Date"
            />
          </div>
<ExportPdfButton

            mode="table"

            title="Daily Production"

            columns={columns}

            rows={rows}

            onExport={exportAllAssemblyRows}

          />
</div>

        {rowsLoading ? (
<div className="production-loading">
<Loader2 size={28} className="spin" />
<span>Loading Assembly Units...</span>
</div>

        ) : rowsError ? (
<div className="production-load-error">
<div className="production-load-error-actions">
<span>{rowsError}</span>
<button

                type="button"

                className="production-btn-secondary"

                onClick={() => fetchAssemblyUnits({ targetPage: page })}
>
<RefreshCw size={14} />

                Retry
</button>
</div>
</div>

) : rows.length === 0 ? (
          <div className="production-empty-state">
            <span>
              {isDateRangeActive || query.trim() || countActiveFilters(rowFilters) > 0
                ? "No assembly units match the current search, filters or date range."
                : isRegularUser
                  ? "No production tasks are currently assigned to you."
                  : 'No Assembly Units yet. Click "Add Assembly Unit" to create the first record.'}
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
          onPageSizeChange={(nextPageSize) => {
            setPageSize(nextPageSize);
            setPage(1);
          }}
        />
      )}

      {/* ---------- Add/Edit Assembly Unit Modal ---------- */}

      {modalOpen && createPortal(
<div

          className={`modal-overlay${closing ? " closing" : ""}`}

          onClick={requestClose}
>
<div

            className={`modal-container${closing ? " closing" : ""}`}

            onClick={(e) => e.stopPropagation()}

            role="dialog"

            aria-modal="true"

            aria-label={isEditMode ? "Edit Assembly Unit" : isProductionIncharge ? "Assign Production Task" : "Add Assembly Unit"}
>
          <div className="modal-header">
            <h2>{isEditMode ? "Edit Assembly Unit" : isProductionIncharge ? "Assign Production Task" : "Add Assembly Unit"}</h2>
            <div className="modal-header-actions">
              {/* In the header, so adding another unit never needs a scroll. */}
              {!isEditMode && (
                <button
                  type="button"
                  className="production-add-item-btn"
                  onClick={addItemDraft}
                  disabled={saving}
                  title="Add another unit to this batch"
                >
                  <Plus size={15} /> Add item
                </button>
              )}
              <button type="button" className="modal-close" onClick={requestClose} aria-label="Close">
                <X size={22} />
              </button>
            </div>
          </div>

            <form
              ref={formRef}
              className={`production-form${isEditMode && isRegularUser ? " production-form-user-limited" : ""}`}

              onSubmit={(e) => {

                e.preventDefault();

                handleSave();

              }}
>

              {formError && <div className="production-form-error">{formError}</div>}

              <div className="production-form-grid production-header-grid">
                <label className="production-field">
<span>Date <span className="production-required-asterisk">*</span></span>
<DatePicker value={formValues.date} onChange={(date) => setFormValues((prev) => ({ ...prev, date }))} ariaLabel="Select assembly date" />
</label>

<label className="production-field">
<span>Model <span className="production-required-asterisk">*</span></span>
<SearchableSelect

                    options={modelOptions}

                    value={formValues.modelId}

                    onChange={handleModelSelect}

                    placeholder="Select Model"

                    loading={modelsLoading}

                    emptyMessage={modelsError || "No Models found"}

                  />
</label>

                <label className="production-field">
<span>Phase <span className="production-required-asterisk">*</span></span>
<SearchableSelect

                    options={phaseOptions}

                    value={formValues.phaseId}

                    onChange={handlePhaseSelect}

                    placeholder={phaseDisabled ? "Select Model first" : "Select Phase"}

                    disabled={phaseDisabled}

                    loading={phasesLoading}

                    emptyMessage={phaseEmptyMessage}

                  />

                  {!phaseDisabled && !phasesLoading && phases.length === 0 && (
<span className="production-field-helper error">

                      No Phases Available for this model.
</span>

                  )}
                </label>
              </div>

              {/* Edit mode keeps the single-record form; Add mode is a list of
                  unit blocks that share the header above. */}
              {isEditMode ? (
                <div className="production-form-grid production-edit-grid">
                  <label className={`production-field${userEditable("stage") ? " is-user-editable" : ""}`}>
<span>Assembly Status <span className="production-required-asterisk">*</span></span>
<StatusDropdown

                    name="stage"

                    value={formValues.stage}

                    options={ASSEMBLY_STAGE_OPTIONS}

                    onChange={handleFormChange}

                    placeholder="Select Stage"

                  />
</label>

                <label className="production-field">
<span>Assembled By <span className="production-required-asterisk">*</span></span>
<SearchableSelect
                    options={userOptions}
                    value={formValues.assembledById}
                    onChange={handleUserSelect("assembledBy")}
                    placeholder="Select User"
                    loading={usersLoading}
                    emptyMessage={usersError || "No users found"}
                  />
</label>

                <label className="production-field production-serial-field">
<span>Serial Numbers <span className="production-required-asterisk">*</span></span>
<div className="production-serial-input-list">
  {(formValues.serialNumbers || []).map((serial, index) => (
    <input key={index} value={serial} onChange={(event) => handleSerialNumberChange(index, event.target.value)} onBlur={(event) => checkSerialOnBlur(event.target.value)} placeholder={`Serial No ${index + 1}`} />
  ))}
</div>
</label>




                <label className="production-field">
<span>Quantity <span className="production-required-asterisk">*</span></span>
<input

                    type="number"

                    min="1"

                    name="qty"

                    value={formValues.qty}

                    onChange={handleFormChange}

                    placeholder="e.g. 1"

                    required

                    disabled
                  />
                  <small className="production-field-helper">Quantity is fixed once the unit is recorded.</small>
                </label>

                <label className={`production-field${userEditable("qc") ? " is-user-editable" : ""}`}>
<span>QC Status</span>
<StatusDropdown

                    name="qc"

                    value={formValues.qc}

                    options={QC_STATUS_OPTIONS}

                    onChange={handleFormChange}

                    placeholder={qcEnabled ? "Select QC Status" : "Complete assembly first"}
                    disabled={!qcEnabled}

                  />
                  {(formValues.qc === "Passed" ||
                    formValues.qc === "Failed" ||
                    normalizeQcFailureHistory(formValues.qcFailureHistory).length > 0) && (
                    <button
                      type="button"
                      className={`production-qc-report-trigger${isQcInspectionComplete(formValues.qcInspection) ? " complete" : ""}`}
                      onClick={() => {
                        setQcInspectionDraft(normalizeQcInspection(formValues.qcInspection, formValues.qcBy || currentUserName, assemblerOf(formValues)));
                        setQcInspectionError("");
                        setQcInspectionTarget({ type: "form", previousQc: formValues.qc });
                      }}
                    >
                      {isQcInspectionComplete(formValues.qcInspection) ? <Check size={14} /> : null}
                      {isQcInspectionComplete(formValues.qcInspection)
                        ? "QC report completed"
                        : normalizeQcFailureHistory(formValues.qcFailureHistory).length
                          ? `Retry QC / View ${normalizeQcFailureHistory(formValues.qcFailureHistory).length} failure log${normalizeQcFailureHistory(formValues.qcFailureHistory).length === 1 ? "" : "s"}`
                          : "Complete QC report"}
                    </button>
                  )}
</label>

<label className="production-field">
<span>QC Done By</span>
<SearchableSelect
                    options={userOptions}
                    value={formValues.qcById}
                    onChange={handleUserSelect("qcBy")}
                    placeholder={qcEnabled ? "Select User" : "Complete assembly first"}
                    disabled={!qcEnabled}
                    loading={usersLoading}
                    emptyMessage={usersError || "No users found"}
                  />
</label>

                <label className={`production-field${userEditable("packagingStatus") ? " is-user-editable" : ""}`}>
<span>Packaging Status</span>
<StatusDropdown

                    name="packagingStatus"

                    value={formValues.packagingStatus}

                    options={PACKAGING_STATUS_OPTIONS}

                    onChange={handleFormChange}

                    placeholder={packagingEnabled ? "Select Packaging Status" : "Complete QC inspection first"}
                    disabled={!packagingEnabled}

                  />
</label>

<label className="production-field">
<span>Packaged By</span>
<SearchableSelect
                    options={userOptions}
                    value={formValues.packagedById}
                    onChange={handleUserSelect("packagedBy")}
                    placeholder={packagingEnabled ? "Select User" : "Complete QC inspection first"}
                    disabled={!packagingEnabled}
                    loading={usersLoading}
                    emptyMessage={usersError || "No users found"}
                  />
</label>

                <label className="production-field production-field-span2">
<span>Remarks</span>
<input

                    name="remarks"

                    value={formValues.remarks}

                    onChange={handleFormChange}

                    placeholder="Enter remarks"

                  />
                </label>
              </div>
              ) : (
                <>
                  <div className="production-items-bar">
                    <span className="production-items-bar-label">
                      Items
                      <span className="production-items-count">{itemDrafts.length}</span>
                    </span>
                  </div>

                  {itemDrafts.length === 0 && (
                    <div className="production-items-empty">
                      No items yet — use the &ldquo;Add item&rdquo; button in the header above.
                    </div>
                  )}

                  {itemDrafts.map((draft, index) => {
                    // Same stage-gating the Edit modal uses, but resolved per item
                    // block: in Add mode the unit fields live on the draft, not on
                    // the header, so the shared qcEnabled/packagingEnabled flags
                    // above are always false here.
                    const itemQcEnabled = draft.stage === "Completed";
                    const itemPackagingEnabled =
                      itemQcEnabled && draft.qc === "Passed" && isQcInspectionComplete(draft.qcInspection);
                    return (
                      <section
                        className="production-item-card"
                        key={`item-${index}`}
                        ref={index === itemDrafts.length - 1 ? lastItemRef : null}
                      >
                        <div className="production-item-card-header">
                          <span className="production-item-number">
                            Item {index + 1}
                            {draft.serialNumbers?.filter(Boolean).length
                              ? ` (${draft.serialNumbers.filter(Boolean).length} serial${draft.serialNumbers.filter(Boolean).length === 1 ? "" : "s"})`
                              : ""}
                          </span>
                          {itemDrafts.length > 1 && (
                            <button
                              type="button"
                              className="production-item-remove"
                              onClick={() => removeItemDraft(index)}
                              disabled={saving}
                              aria-label={`Remove item ${index + 1}`}
                            >
                              <Trash2 size={15} />
                            </button>
                          )}
                        </div>

                        <div className="production-form-grid">
                          <label className="production-field">
                            <span>Assembly Status <span className="production-required-asterisk">*</span></span>
                            <StatusDropdown
                              name={`stage-${index}`}
                              value={draft.stage}
                              options={ASSEMBLY_STAGE_OPTIONS}
                              onChange={(event) => handleItemField(index, "stage", event.target.value)}
                              placeholder="Select Stage"
                            />
                          </label>

                          {/* No single "Assembled By" here: the person is picked
                              per serial number in the block below. */}
                          <label className="production-field">
                            <span>Quantity <span className="production-required-asterisk">*</span></span>
                            <input
                              type="number"
                              min="1"
                              name={`qty-${index}`}
                              value={draft.qty}
                              onChange={(event) => handleItemField(index, "qty", event.target.value)}
                              placeholder="e.g. 1"
                            />
                          </label>

                          <div className="production-field production-serial-field production-field-span2">
                            <div className="production-serial-columns">
                              <span>
                                Serial Number <span className="production-required-asterisk">*</span>
                              </span>
                              <span>
                                Assembled By <span className="production-required-asterisk">*</span>
                              </span>
                            </div>
                            <div className="production-serial-input-list">
                              {(draft.serialNumbers || []).map((serial, serialIndex) => {
                                const assembler = serial
                                  ? (draft.assembledByMap || {})[serial]
                                  : null;
                                return (
                                  <div className="production-serial-row" key={serialIndex}>
                                    <input
                                      value={serial}
                                      onChange={(event) =>
                                        handleItemSerialChange(index, serialIndex, event.target.value)
                                      }
                                      onBlur={(event) => checkSerialOnBlur(event.target.value)}
                                      placeholder={`Serial No ${serialIndex + 1}`}
                                    />
                                    <SearchableSelect
                                      options={userOptions}
                                      value={assembler?.assembledById || ""}
                                      onChange={(userId) => handleItemAssembler(index, serialIndex, userId)}
                                      placeholder={`Assembled by ${serialIndex + 1}`}
                                      loading={usersLoading}
                                      emptyMessage={usersError || "No users found"}
                                      disabled={saving}
                                    />
                                  </div>
                                );
                              })}
                            </div>
                            {/* <span className="production-field-helper">
                              {/* One serial number is completed by one person. */}
                            {/* </span> */} 
                          </div>

                          <label className="production-field">
                            <span>QC Status</span>
                            <StatusDropdown
                              name={`qc-${index}`}
                              value={draft.qc}
                              options={QC_STATUS_OPTIONS}
                              onChange={(event) => handleItemField(index, "qc", event.target.value)}
                              placeholder={itemQcEnabled ? "Select QC Status" : "Complete assembly first"}
                              disabled={!itemQcEnabled}
                            />
                            {(draft.qc === "Passed" ||
                              draft.qc === "Failed" ||
                              normalizeQcFailureHistory(draft.qcFailureHistory).length > 0) && (
                              <button
                                type="button"
                                className={`production-qc-report-trigger${
                                  isQcInspectionComplete(draft.qcInspection) ? " complete" : ""
                                }`}
                                onClick={() => openItemQcReport(index, draft, draft.qc)}
                              >
                                {isQcInspectionComplete(draft.qcInspection) ? <Check size={14} /> : null}
                                {isMultiSerialBlock(draft)
                                  ? (() => {
                                      const results = serialQcResults(draft);
                                      const done = results.filter((r) => r.result).length;
                                      return done === results.length ? "QC reports completed" : `Complete QC reports (${done} of ${results.length} done)`;
                                    })()
                                  : isQcInspectionComplete(draft.qcInspection)
                                  ? "QC report completed"
                                  : normalizeQcFailureHistory(draft.qcFailureHistory).length
                                    ? `Retry QC / View ${
                                        normalizeQcFailureHistory(draft.qcFailureHistory).length
                                      } failure log${
                                        normalizeQcFailureHistory(draft.qcFailureHistory).length === 1
                                          ? ""
                                          : "s"
                                      }`
                                    : "Complete QC report"}
                              </button>
                            )}
                            {isMultiSerialBlock(draft) && (draft.qc === "Passed" || draft.qc === "Failed") && (
                              <ul className="production-qc-serial-summary">
                                {serialQcResults(draft).map(({ serial, result }) => (
                                  <li key={serial}>
                                    <span>{serial}</span>
                                    <b className={`is-${(result?.qc || "pending").toLowerCase()}`}>{result?.qc || "Pending"}</b>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </label>

                          <label className="production-field">
                            <span>QC Done By</span>
                            <SearchableSelect
                              options={userOptions}
                              value={draft.qcById}
                              onChange={handleItemUser(index, "qcBy")}
                              placeholder={itemQcEnabled ? "Select User" : "Complete assembly first"}
                              disabled={!itemQcEnabled}

                              loading={usersLoading}
                              emptyMessage={usersError || "No users found"}
                            />
                          </label>

                          <label className="production-field">
                            <span>Packaging Status</span>
                            <StatusDropdown
                              name={`packagingStatus-${index}`}
                              value={draft.packagingStatus}
                              options={PACKAGING_STATUS_OPTIONS}
                              onChange={(event) => handleItemField(index, "packagingStatus", event.target.value)}
                              placeholder={itemPackagingEnabled ? "Select Packaging Status" : "Complete QC inspection first"}
                              disabled={!itemPackagingEnabled}

                            />
                          </label>

                          <label className="production-field">
                            <span>Packaged By</span>
                            <SearchableSelect
                              options={userOptions}
                              value={draft.packagedById}
                              onChange={handleItemUser(index, "packagedBy")}
                              placeholder={itemPackagingEnabled ? "Select User" : "Complete QC inspection first"}
                              disabled={!itemPackagingEnabled}

                              loading={usersLoading}
                              emptyMessage={usersError || "No users found"}
                            />
                          </label>

                          <label className="production-field production-field-span2">
                            <span>Remarks</span>
                            <input
                              name={`remarks-${index}`}
                              value={draft.remarks}
                              onChange={(event) => handleItemField(index, "remarks", event.target.value)}
                              placeholder="Enter remarks"
                            />
                          </label>
                        </div>
                      </section>
                    );
                  })}
                </>
              )}
            </form>

            <div className="modal-footer">
              <button type="button" className="production-btn-secondary" onClick={requestClose} disabled={saving}>

                Cancel
              </button>
              <button

                type="button"

                className="production-btn-primary"

                onClick={() => handleSave(false)}

                disabled={saveDisabled}
              >

                {saving ? <Loader2 size={16} className="spin" /> : <Save size={16} />}

                {saving ? "Saving..." : isEditMode ? "Update" : "Save"}
              </button>
            </div>
</div>
</div>

        , document.body
      )}

      {qcInspectionTarget && createPortal(
        <div className="production-qc-overlay" onClick={cancelQcInspection}>
          <section
            className="production-qc-dialog"
            onClick={(event) => event.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby="production-qc-title"
          >
            <header className="production-qc-header">
              <div className="production-qc-heading">
                <img className="production-qc-logo" src={VECTOR_LOGO_URL} alt="Vector" />
                <div>
                  <span className="production-qc-kicker">Format no: VIPL/F/23</span>
                  <h2 id="production-qc-title">QC Report for Power Conditioner</h2>
                  <p>
                    {qcFailureOnlyView
                      ? "QC failure history with the recorded date and time."
                      : qcReportReadOnly
                        ? "Completed quality-control inspection report and earlier failure history."
                        : "Failed checks are saved to history. Packaging unlocks only after every item passes."}
                  </p>
                </div>
              </div>
              <button type="button" className="production-qc-close" onClick={cancelQcInspection} aria-label="Close QC report">
                <X size={20} />
              </button>
            </header>

            <div className="production-qc-body">
              {!qcFailureOnlyView && <>
                {qcPopupSerials.length > 0 && (
                  <section className="production-qc-serials" aria-label="Serial numbers in this report">
                    <div className="production-qc-serials-head">
                      <div>
                        <strong>Serial numbers in this report</strong>
                        <span>Tick the units this result is for. Untick any that need their own report; it opens next, pre-filled.</span>
                      </div>
                      <button
                        type="button"
                        className="production-qc-mark-all"
                        onClick={() => setQcSerialSelection(
                          qcSerialSelection.length === qcPopupSerials.length ? [] : qcPopupSerials.map((r) => r.serial)
                        )}
                      >
                        <Check size={15} /> {qcSerialSelection.length === qcPopupSerials.length ? "Clear all" : "Select all"}
                      </button>
                    </div>
                    <div className="production-qc-serial-list">
                      {qcPopupSerials.map(({ serial, result }) => (
                        <label key={serial} className={`production-qc-serial${qcSerialSelection.includes(serial) ? " is-selected" : ""}`}>
                          <input type="checkbox" checked={qcSerialSelection.includes(serial)} onChange={() => toggleQcSerial(serial)} />
                          <span className="production-qc-serial-no">{serial}</span>
                          <span className={`production-qc-serial-state is-${(result?.qc || "pending").toLowerCase()}`}>
                            {result?.qc || "Pending"}
                          </span>
                        </label>
                      ))}
                    </div>
                  </section>
                )}
                <div className="production-qc-meta-grid">
                  <label><span>Make</span><input value="Vector" readOnly /></label>
                <label><span>Model</span><input value={(qcInspectionTarget.type === "form" ? formValues.model : qcInspectionTarget.row?.model) || ""} readOnly /></label>
                <label><span>Serial No.</span><input value={(qcPopupSerials.length ? qcSerialSelection.join(", ") : qcInspectionTarget.type === "form" ? (qcUnitSerial || formValues.serial) : qcInspectionTarget.row?.serial) || ""} readOnly /></label>
                  <label>
                    <span>QC Inspection Date <b>*</b></span>
                    {/* The calendar portals to <body>, so it has to clear the QC
                        dialog's own 120000 overlay or it opens behind it. */}
                    <DatePicker value={qcInspectionDraft.inspectionDate || ""} onChange={(inspectionDate) => setQcInspectionDraft((current) => ({ ...current, inspectionDate }))} disabled={qcReportReadOnly} ariaLabel="Select QC inspection date" popoverZIndex={130000} />
                  </label>
                </div>

                <div className="production-qc-table-heading">
                  <div>
                    <strong>Inspection checklist</strong>
                    <span>Complete every item. Any Failed item will create a dated failure log.</span>
                  </div>
                  {!qcReportReadOnly && <button
                    type="button"
                    className="production-qc-mark-all"
                    onClick={() => setQcInspectionDraft((current) => ({
                      ...current,
                      checks: Object.fromEntries(QC_INSPECTION_ITEMS.map((item) => [item.key, "Passed"])),
                    }))}
                  >
                    <Check size={15} /> Mark all Passed
                  </button>}
                </div>

                <div className="production-qc-table-wrap">
                  <table className="production-qc-table">
                    <thead><tr><th>S.No</th><th>Description</th><th>Method of Check</th><th>Status</th></tr></thead>
                    <tbody>
                      {QC_INSPECTION_ITEMS.map((item) => (
                        <tr key={item.key}>
                          <td>{item.number}</td>
                          <td>{item.description}</td>
                          <td>{item.method}</td>
                          <td>
                            {qcReportReadOnly ? (
                              <span className="production-qc-readonly-status"><Check size={14} /> {qcInspectionDraft.checks?.[item.key] || "Not Provided"}</span>
                            ) : <StatusDropdown
                              name={item.key}
                              value={qcInspectionDraft.checks?.[item.key] || ""}
                              options={["Passed", "Failed"]}
                              onChange={(event) => handleQcCheckChange(item.key, event.target.value)}
                              placeholder="Select"
                              menuClassName="production-qc-status-list"
                            />}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="production-qc-signoff-grid">
                  <label><span>Checked By <b>*</b></span><SearchableSelect options={qcCheckedByOptions} value={qcCheckedByValue} onChange={handleQcInspectionUserSelect("checkedBy")} placeholder="Select User" loading={usersLoading} emptyMessage={usersError || "No users found"} disabled={qcReportReadOnly} panelZIndex={QC_OVERLAY_Z} /></label>
                  <label><span>Verified By <b>*</b></span><SearchableSelect options={qcVerifiedByOptions} value={qcVerifiedByValue} onChange={handleQcInspectionUserSelect("verifiedBy")} placeholder="Select User" loading={usersLoading} emptyMessage={usersError || "No users found"} disabled={qcReportReadOnly} panelZIndex={QC_OVERLAY_Z} /></label>
                  <label><span>Authorized By</span><input name="authorizedBy" value={qcInspectionDraft.authorizedBy || ""} onChange={handleQcInspectionFieldChange} placeholder="Optional" readOnly={qcReportReadOnly} /></label>
                </div>
              </>}

              <section className="production-qc-failure-history" aria-label="QC failure history">
                <div className="production-qc-failure-history-heading">
                  <div>
                    <strong>QC Failure History</strong>
                    <span>Each failed attempt is kept with its exact recorded date and time.</span>
                  </div>
                  <span className="production-qc-failure-count">{qcFailureHistory.length}</span>
                </div>
                {qcFailureHistory.length === 0 ? (
                  <div className="production-qc-failure-empty">No QC failures have been recorded for this unit.</div>
                ) : (
                  <div className="production-qc-failure-list">
                    {[...qcFailureHistory].reverse().map((entry, index) => {
                      const failedChecks = getFailureEntryItems(entry);
                      return (
                        <article className="production-qc-failure-entry" key={entry.id || entry.failedAt || index}>
                          <div className="production-qc-failure-entry-header">
                            <div>
                              <strong>Failed attempt {qcFailureHistory.length - index}</strong>
                              <span>{formatQcFailureDate(entry.failedAt)}</span>
                            </div>
                            <span>{failedChecks.length} failed check{failedChecks.length === 1 ? "" : "s"}</span>
                          </div>
                          <dl className="production-qc-failure-meta">
                            <div><dt>Inspection Date</dt><dd>{entry.inspectionDate || "Not Provided"}</dd></div>
                            <div><dt>Checked By</dt><dd>{entry.checkedBy || "Not Provided"}</dd></div>
                            <div><dt>Verified By</dt><dd>{entry.verifiedBy || "Not Provided"}</dd></div>
                            <div><dt>Authorized By</dt><dd>{entry.authorizedBy || "Not Provided"}</dd></div>
                          </dl>
                          <div className="production-qc-failed-checks">
                            {failedChecks.map((item) => (
                              <div key={item.key}>
                                <b>{item.number}</b>
                                <span>{item.description}</span>
                                <small>{item.method}</small>
                              </div>
                            ))}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>

              {qcInspectionError && <div className="production-qc-error" role="alert">{qcInspectionError}</div>}
            </div>

            <footer className="production-qc-footer">
              {qcReportReadOnly ? <>
                <button type="button" className="production-btn-secondary" onClick={cancelQcInspection}>Close</button>
              </> : <>
                <button type="button" className="production-btn-secondary" onClick={cancelQcInspection} disabled={qcInspectionSaving}>Cancel</button>
                <button type="button" className="production-btn-primary" onClick={completeQcInspection} disabled={qcInspectionSaving}>
                {qcInspectionSaving ? <Loader2 size={16} className="spin" /> : <Check size={16} />}
                {qcInspectionSaving
                  ? "Saving..."
                  : qcDraftFailureCount
                    ? `Save Failure Log (${qcDraftFailureCount})`
                    : "Complete QC & Continue"}
                </button>
              </>}
            </footer>
          </section>
        </div>,
        document.body
      )}

      {/* ---------- View Assembly Unit Modal (read-only, + hand-off to Edit) ---------- */}

      {viewOpen && viewRow && createPortal(
<div

          className={`production-details-overlay${viewClosing ? " closing" : ""}`}

          onClick={requestCloseView}
>
<div

            className={`production-details-container${viewClosing ? " closing" : ""}`}

            onClick={(e) => e.stopPropagation()}

            role="dialog"

            aria-modal="true"

            aria-label="Assembly Unit Details"
>
<div className="production-details-header">
<h2>Assembly Unit Details</h2>
<div className="production-details-header-actions">
{(canManageProduction || isRegularUser) && <button

                  type="button"

                  className="production-details-edit-btn"

                  onClick={startEditFromView}

                  aria-label="Edit Assembly Unit"
>
<Pencil size={15} />

                  Edit
</button>}
<button

                  type="button"

                  className="production-details-close"

                  onClick={requestCloseView}

                  aria-label="Close"
>
<X size={22} />
</button>
</div>
</div>

            <div className="production-details-body">
<section className="production-details-section">
<h3>Assembly Details</h3>
<div className="production-details-grid">

                  {DETAIL_FIELDS.map((field) => (
<React.Fragment key={field.key}>
<div className="production-details-label">{field.label}</div>
<div className="production-details-value">

                        {field.key === "qcReport" ? (
                          isQcInspectionComplete(viewRow.qcInspection) ? (
                            <div className="production-details-qc-actions">
                              <button type="button" className="production-details-qc-report-btn" onClick={() => openQcReportView(viewRow)}>
                                <FileText size={14} /> View QC Report
                              </button>
                              <button
                                type="button"
                                className="production-details-qc-download-btn"
                                onClick={() => downloadQcReportFor(viewRow, (message) => swalError("Download failed", message))}
                              >
                                <FileDown size={14} /> Download
                              </button>
                            </div>
                          ) : normalizeQcFailureHistory(viewRow.qcFailureHistory).length ? (
                            <button type="button" className="production-details-qc-report-btn" onClick={() => openQcReportView(viewRow)}>
                              <FileText size={14} /> View Failure Logs ({normalizeQcFailureHistory(viewRow.qcFailureHistory).length})
                            </button>
                          ) : <span className="production-details-qc-unavailable">Not Available</span>
                        ) : formatDetailValue(field, viewRow)}
</div>
</React.Fragment>

                  ))}
</div>
</section>
</div>

            <div className="production-details-footer">
<button type="button" className="production-btn-secondary" onClick={requestCloseView}>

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
