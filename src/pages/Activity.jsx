import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity as ActivityIcon, AlertOctagon, Download, FilePlus2, KeyRound, Loader2, LogIn, Mail, Pencil, RefreshCw,
  RotateCcw, ShieldAlert, ShieldCheck, Trash2,
} from "lucide-react";
import api from "../components/Api";
import DatePicker from "../components/DatePicker";
import { SearchableSelect } from "../components/SearchBar";
import ListPagination from "../components/ListPagination";
import { useRealtime } from "../components/RealtimeProvider";
import { useHeaderSearch } from "../context/HeaderSearch";
import "./Activity.css";

/**
 * Activity (admin only): every save, edit, delete, sign-in and scheduled
 * email in the app, newest first, grouped by day. Filters and paging (10 a
 * page by default) run on the server. Entries come from backend/activity_log.py.
 */
const PAGE_SIZE = 10;
const ROLE_LABELS = { admin: "Admin", coadmin: "Co-admin", production_incharge: "Production incharge", user: "User", system: "System" };
const ACTION_TONE = {
  create: "success", update: "info", renew: "info", delete: "danger", bulk_delete: "danger",
  login: "neutral", login_failed: "danger", password_change: "warning", password_reset: "warning",
  denied: "danger", export: "neutral", email: "accent",
};
const ACTION_LABEL = {
  create: "Created", update: "Updated", renew: "Renewed", delete: "Deleted", bulk_delete: "Deleted",
  login: "Sign-in", login_failed: "Failed sign-in", password_change: "Password", password_reset: "Password reset",
  denied: "Denied", export: "Export", email: "Email",
};
// Any save anywhere refreshes the first page.
const LIVE_SCOPES = [
  "po_details", "invoices", "assembly_units", "sales", "defectives", "stock_register", "standby",
  "rm_test_reports", "rejected_materials", "supplier_ratings", "calibration", "models", "phases", "boq",
];

const pad = (n) => String(n).padStart(2, "0");
const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return isoDay(d); };
const errorText = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

function dayHeading(iso) {
  const d = new Date(iso);
  const key = isoDay(d);
  const date = d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
  if (key === daysAgo(0)) return `Today · ${date}`;
  if (key === daysAgo(1)) return `Yesterday · ${date}`;
  return date;
}
const timeOf = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const fullTime = (iso) => new Date(iso).toLocaleString(undefined, {
  day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
});



const humanKey = (key) => key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ").replace(/^./, (c) => c.toUpperCase());

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// Today's cards. Every action is counted in exactly one of the cards after
// "Activities today", so they add up to it.
const STAT_CARDS = [
  { key: "total", label: "Activities today", icon: ActivityIcon },
  { key: "created", label: "Created", icon: FilePlus2 },
  { key: "updated", label: "Updated", icon: Pencil },
  { key: "deletes", label: "Deleted", icon: Trash2, tone: "danger" },
  { key: "logins", label: "Sign-ins", icon: LogIn },
  { key: "failedLogins", label: "Failed sign-ins", icon: ShieldAlert, tone: "danger" },
  { key: "other", label: "Other", icon: Mail, hint: "Emails, exports, password changes" },
];

// ---- One line per entry: "<name> · <what happened>" -----------------------
const VERBS = { create: "Created", update: "Updated", renew: "Renewed", delete: "Deleted", export: "Exported" };
// Internal ids and housekeeping fields never appear in the sentence.
const HIDDEN_FIELD = /(^id$|Id$|^ids?$|^category$|^selected$|^supplierMail$|^keepAttachments$|^notify)/;
// The fields that name a record come first.
const FIELD_ORDER = [
  "customer", "customerName", "serial", "serialNo", "serialNumber", "deviceName", "invoice", "invoiceNumber",
  "po", "poNumber", "supplier", "model", "modelName", "phase", "phaseName", "code", "itemCode", "name",
  "email", "location", "rating", "status",
];
const short = (value) => {
  const text = String(value);
  return text.length > 40 ? `${text.slice(0, 39)}…` : text;
};

function fieldSentence(details) {
  const fields = Object.entries(details || {})
    .filter(([key, value]) => !HIDDEN_FIELD.test(key) && value !== "" && value !== null && typeof value !== "boolean")
    .sort(([a], [b]) => {
      const ia = FIELD_ORDER.indexOf(a);
      const ib = FIELD_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    })
    .slice(0, 3);
  return fields.map(([key, value]) => `${humanKey(key)}: ${short(value)}`).join(", ");
}

function describe(entry) {
  const { action, module, summary, actor } = entry;
  if (action === "login") return "Signed in";
  if (action === "login_failed") return `Failed sign-in attempt${actor.email ? ` for ${actor.email}` : ""}`;
  if (action === "password_change") return "Changed their password";
  if (action === "password_reset") return "Reset a password";
  if (action === "denied") return `Was refused permission in ${module}`;
  if (action === "email" || action === "bulk_delete") return summary;
  const fields = fieldSentence(entry.details);
  if (fields) return `${VERBS[action] || summary} ${module} with ${fields}`;
  return summary || `${VERBS[action] || action} ${module}`;
}

const ACTION_ICON = {
  login: LogIn, login_failed: ShieldAlert, denied: ShieldAlert, delete: Trash2, bulk_delete: Trash2,
  email: Mail, export: Download, password_change: KeyRound, password_reset: KeyRound,
};
const isFailure = (action) => action === "login_failed" || action === "denied";

function Entry({ entry }) {
  const { actor } = entry;
  const Icon = ACTION_ICON[entry.action] || ShieldCheck;
  const failed = isFailure(entry.action);
  const who = actor.role === "system" ? "system" : actor.name || actor.email || "Unknown";
  return (
    <li className="act-item">
      <span className={`act-dot${failed ? " is-failed" : ""}`} aria-hidden="true" />
      <div className="act-card-row">
        <span className={`act-icon act-icon--${ACTION_TONE[entry.action] || "neutral"}`} aria-hidden="true"><Icon size={18} /></span>
        <div className="act-body">
          <p className="act-line" title={`${ROLE_LABELS[actor.role] || actor.role || ""} · ${entry.module}`}>
            <strong>{who}</strong>
            <span className="act-sep"> · </span>
            {describe(entry)}
          </p>
          <span className={`act-status${failed ? " is-failed" : ""}`}>{failed ? "failed" : "success"}</span>
        </div>
        <time className="act-when" dateTime={entry.at} title={fullTime(entry.at)}>{timeOf(entry.at)}</time>
      </div>
    </li>
  );
}

export default function Activity() {
  const [query] = useHeaderSearch("activity", "Search activity, records, users...");
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState({ from: daysAgo(6), to: daysAgo(0), actor: "", module: "", action: "" });
  const [options, setOptions] = useState({ users: [], modules: [], actions: [] });
  const [entries, setEntries] = useState([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE);
  const [pagination, setPagination] = useState({ totalCount: 0, totalPages: 1 });
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const requestRef = useRef(0);

  // Debounce the header search so typing does not fire a request per key.
  useEffect(() => {
    const timer = setTimeout(() => setSearch((query || "").trim()), 350);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    api.get("/activity/options").then((res) => { if (res.data?.success) setOptions(res.data); }).catch(() => {});
  }, []);

  const params = useMemo(() => ({
    from: filters.from || undefined,
    to: filters.to || undefined,
    actor: filters.actor || undefined,
    module: filters.module || undefined,
    action: filters.action || undefined,
    q: search || undefined,
  }), [filters, search]);

  // New filters start again from page 1.
  useEffect(() => { setPage(1); }, [params]);

  const loadStats = useCallback(() => {
    api.get("/activity/stats").then((res) => { if (res.data?.success) setStats(res.data.stats); }).catch(() => {});
  }, []);

  const loadPage = useCallback(async ({ silent = false } = {}) => {
    const id = ++requestRef.current;
    if (!silent) setLoading(true);
    try {
      const res = await api.get("/activity", { params: { ...params, page, limit: pageSize } });
      if (id !== requestRef.current) return;
      setEntries(res.data?.entries || []);
      setPagination(res.data?.pagination || { totalCount: 0, totalPages: 1 });
      setError("");
    } catch (err) {
      if (id === requestRef.current) setError(errorText(err, "Could not load activity."));
    } finally {
      if (id === requestRef.current && !silent) setLoading(false);
    }
  }, [params, page, pageSize]);

  useEffect(() => { loadPage(); }, [loadPage]);
  useEffect(() => { loadStats(); }, [loadStats]);

  // Live: refresh the open page when anything is saved.
  useRealtime(LIVE_SCOPES, () => {
    loadStats();
    loadPage({ silent: true });
  });

  const refresh = () => { loadStats(); loadPage(); };
  const setFilter = (key, value) => setFilters((prev) => ({ ...prev, [key]: value || "" }));
  const resetFilters = () => setFilters({ from: daysAgo(6), to: daysAgo(0), actor: "", module: "", action: "" });
  const filtersChanged = filters.actor || filters.module || filters.action || filters.from !== daysAgo(6) || filters.to !== daysAgo(0);

  // Exports every entry matching the filters, not just the page on screen.
  const [exporting, setExporting] = useState(false);
  const exportCsv = async () => {
    setExporting(true);
    let all = [];
    try {
      for (let p = 1; ; p += 1) {
        const res = await api.get("/activity", { params: { ...params, page: p, limit: 100 } });
        all = all.concat(res.data?.entries || []);
        if (p >= (res.data?.pagination?.totalPages || 1)) break;
      }
    } catch (err) {
      setError(errorText(err, "Could not export activity."));
      setExporting(false);
      return;
    }
    setExporting(false);
    const header = ["Date & time", "Changed by", "Role", "Action", "Module", "What changed", "Details"];
    const lines = all.map((e) => [
      fullTime(e.at), e.actor.name || e.actor.email, ROLE_LABELS[e.actor.role] || e.actor.role,
      ACTION_LABEL[e.action] || e.action, e.module, describe(e),
      Object.entries(e.details || {}).map(([k, v]) => `${humanKey(k)}: ${v}`).join("; "),
    ].map(csvCell).join(","));
    const blob = new Blob(["\uFEFF" + [header.join(","), ...lines].join("\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `activity-${filters.from || "all"}-to-${filters.to || "now"}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const userOptions = useMemo(() => [
    { value: "", label: "All users" },
    ...options.users.map((u) => ({ value: u.email, label: u.name ? `${u.name} (${u.email})` : u.email })),
  ], [options.users]);
  const moduleOptions = useMemo(() => [{ value: "", label: "All modules" }, ...options.modules.map((m) => ({ value: m, label: m }))], [options.modules]);
  const actionOptions = useMemo(() => [{ value: "", label: "All actions" }, ...options.actions], [options.actions]);

  const groups = useMemo(() => {
    const out = [];
    entries.forEach((entry) => {
      const heading = dayHeading(entry.at);
      if (!out.length || out[out.length - 1].heading !== heading) out.push({ heading, items: [] });
      out[out.length - 1].items.push(entry);
    });
    return out;
  }, [entries]);

  return (
    <div className="act-page">
      <div className="act-cards" role="group" aria-label="Today's activity">
        {STAT_CARDS.map(({ key, label, icon: Icon, tone, hint }) => {
          const value = stats ? stats[key] : null;
          const note = key === "total" && stats
            ? `by ${stats.activeUsers} user${stats.activeUsers === 1 ? "" : "s"}`
            : hint;
          return (
            <div key={key} className={`act-card${tone && value ? ` act-card--${tone}` : ""}${key === "total" ? " act-card--total" : ""}`} title={hint}>
              <span className="act-card-icon"><Icon size={16} /></span>
              <span className="act-card-label">{label}</span>
              <span className="act-card-value">{value ?? "…"}</span>
              {note && <span className="act-card-note">{note}</span>}
            </div>
          );
        })}
      </div>

      <section className="panel act-filters" aria-label="Filters">
        <label className="act-field">
          <span>From</span>
          <DatePicker value={filters.from} onChange={(v) => setFilter("from", v)} ariaLabel="From date" />
        </label>
        <label className="act-field">
          <span>To</span>
          <DatePicker value={filters.to} onChange={(v) => setFilter("to", v)} ariaLabel="To date" />
        </label>
        <div className="act-field act-field--wide">
          <span>User</span>
          <SearchableSelect options={userOptions} value={filters.actor} onChange={(v) => setFilter("actor", v)} placeholder="All users" />
        </div>
        <div className="act-field">
          <span>Module</span>
          <SearchableSelect options={moduleOptions} value={filters.module} onChange={(v) => setFilter("module", v)} placeholder="All modules" />
        </div>
        <div className="act-field">
          <span>Action</span>
          <SearchableSelect options={actionOptions} value={filters.action} onChange={(v) => setFilter("action", v)} placeholder="All actions" />
        </div>
        <div className="act-filter-actions">
          {filtersChanged && (
            <button type="button" className="act-btn" onClick={resetFilters} title="Reset filters">
              <RotateCcw size={15} /> Reset
            </button>
          )}
          <button type="button" className="act-btn" onClick={refresh} disabled={loading} title="Refresh">
            <RefreshCw size={15} className={loading ? "spin" : ""} /> Refresh
          </button>
          <button type="button" className="act-btn act-btn--primary" onClick={exportCsv} disabled={!entries.length || exporting} title="Export every entry matching the filters">
            {exporting ? <Loader2 size={15} className="spin" /> : <Download size={15} />} Export CSV
          </button>
        </div>
      </section>

      <section className="panel act-feed">
        {loading ? (
          <div className="act-empty"><Loader2 size={24} className="spin" /><p>Loading activity…</p></div>
        ) : error && !entries.length ? (
          <div className="act-empty"><AlertOctagon size={26} /><p>{error}</p></div>
        ) : !entries.length ? (
          <div className="act-empty">
            <ActivityIcon size={28} />
            <h3>No activity found</h3>
            <p>Nothing matches these filters. Try a wider date range.</p>
          </div>
        ) : (
          <>
            {groups.map((group) => (
              <div key={group.heading} className="act-group">
                <h3 className="act-day">{group.heading}<span>{group.items.length}</span></h3>
                <ul className="act-timeline">
                  {group.items.map((entry) => <Entry key={entry.id} entry={entry} />)}
                </ul>
              </div>
            ))}
            <div className="act-pagination">
              <ListPagination
                page={page}
                pageSize={pageSize}
                totalPages={pagination.totalPages || 1}
                totalCount={pagination.totalCount || 0}
                rowCount={entries.length}
                onPageChange={setPage}
                onPageSizeChange={(size) => { setPageSize(size); setPage(1); }}
              />
            </div>
          </>
        )}
      </section>
    </div>
  );
}
