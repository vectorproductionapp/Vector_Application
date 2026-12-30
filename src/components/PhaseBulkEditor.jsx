import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Swal from "sweetalert2";
import { Loader2, Save, X, RotateCcw } from "lucide-react";
import SearchBar, { SearchableSelect } from "./SearchBar";
import DatePicker from "./DatePicker";
import "./PhaseBulkEditor.css";

// One popup that edits every record of a phase at once, the same way Edit BOQ
// does: one card per record (a PO or an invoice), its shared fields on top and
// one row per line below, a Save on each card and "Save all" in the footer.
//
// The page supplies the data and the save call; this component only keeps the
// drafts, tells which cards changed and runs the saves.
//
//   load()                    -> Promise<[{ key, title, subtitle, header, lines: [{ id, ... }] }]>
//   headerFields / lineFields -> [{ key, label, type: text|number|date|select, options,
//                                   allowCustom, readOnly, required, wide, placeholder, loading }]
//   headerSections            -> [{ title, note, fields }]: more shared fields under a heading
//   onHeaderChange(header, key, value) / onLineChange(line, key, value)
//                             -> the next header / line, for autofill (supplier contacts, BOQ items)
//   lineFooter(line)          -> extra content under a line (totals)
//   validate(group)           -> error text or ""
//   saveGroup(draft, original)-> Promise; throws to report a failure

const clone = (groups) =>
  groups.map((group) => ({
    ...group,
    header: { ...group.header },
    lines: group.lines.map((line) => ({ ...line })),
  }));

const sameValue = (a, b) => String(a ?? "").trim() === String(b ?? "").trim();

function groupChanged(draft, original, headerFields, lineFields) {
  if (!original) return false;
  if (headerFields.some((field) => !sameValue(draft.header[field.key], original.header[field.key]))) return true;
  return draft.lines.some((line, index) =>
    lineFields.some((field) => !sameValue(line[field.key], original.lines[index]?.[field.key]))
  );
}

function errorText(error, fallback) {
  return error?.response?.data?.message || error?.message || fallback;
}

function Field({ field, value, onChange, disabled }) {
  const required = field.required ? <b className="pbe-required">*</b> : null;
  let control;
  if (field.readOnly) {
    control = <input value={value ?? ""} readOnly disabled placeholder={field.placeholder} />;
  } else if (field.type === "date") {
    control = <DatePicker value={value || ""} onChange={(next) => onChange(next)} disabled={disabled} />;
  } else if (field.type === "select") {
    control = (
      <SearchableSelect
        options={field.options || []}
        value={value ?? ""}
        onChange={(next) => onChange(next)}
        placeholder={field.placeholder || `Select ${field.label}`}
        allowCustomValue={Boolean(field.allowCustom)}
        loading={Boolean(field.loading)}
        emptyMessage={field.emptyMessage}
        panelZIndex={3000}
      />
    );
  } else {
    control = (
      <input
        type="text"
        inputMode={field.type === "number" ? "decimal" : undefined}
        placeholder={field.placeholder}
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
      />
    );
  }
  return (
    <label className={`pbe-field${field.wide ? " pbe-field-wide" : ""}`}>
      <span>
        {field.label} {required}
      </span>
      {control}
    </label>
  );
}

export default function PhaseBulkEditor({
  open,
  title,
  subtitle,
  groupNoun = "record",
  load,
  headerFields,
  headerSections = [],
  lineFields,
  onHeaderChange,
  onLineChange,
  lineFooter,
  lineLabel = (line, index) => `Item ${index + 1}`,
  validate,
  saveGroup,
  onClose,
  onSaved,
}) {
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [originals, setOriginals] = useState([]);
  const [drafts, setDrafts] = useState([]);
  const [search, setSearch] = useState("");
  const [savingKey, setSavingKey] = useState(null);
  const [savingAll, setSavingAll] = useState(false);
  const [errors, setErrors] = useState({});
  const [savedAny, setSavedAny] = useState(false);

  // Read through a ref: the page rebuilds `load` whenever its cards refresh,
  // and that must not reload (and wipe) the drafts while the popup is open.
  const loadRef = useRef(load);
  loadRef.current = load;

  const fetchGroups = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const groups = await loadRef.current();
      setOriginals(clone(groups));
      setDrafts(clone(groups));
      setErrors({});
    } catch (error) {
      setLoadError(errorText(error, "Unable to load the records of this phase."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setSearch("");
    setSavedAny(false);
    fetchGroups();
  }, [open, fetchGroups]);

  const originalByKey = useMemo(() => new Map(originals.map((group) => [group.key, group])), [originals]);
  const allHeaderFields = useMemo(
    () => [...headerFields, ...headerSections.flatMap((section) => section.fields)],
    [headerFields, headerSections]
  );
  const changedKeys = useMemo(
    () =>
      new Set(
        drafts
          .filter((draft) => groupChanged(draft, originalByKey.get(draft.key), allHeaderFields, lineFields))
          .map((draft) => draft.key)
      ),
    [drafts, originalByKey, allHeaderFields, lineFields]
  );

  const visible = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return drafts;
    return drafts.filter((group) => {
      const text = [
        group.title,
        group.subtitle,
        ...Object.values(group.header),
        ...group.lines.flatMap((line) => Object.values(line)),
      ]
        .filter((value) => value === null || typeof value !== "object")
        .map((value) => String(value ?? ""))
        .join(" ")
        .toLowerCase();
      return text.includes(needle);
    });
  }, [drafts, search]);

  const busy = savingAll || savingKey !== null;

  const setHeader = (key, field, value) =>
    setDrafts((current) =>
      current.map((group) =>
        group.key === key
          ? {
              ...group,
              header: onHeaderChange
                ? onHeaderChange(group.header, field, value)
                : { ...group.header, [field]: value },
            }
          : group
      )
    );

  const setLine = (key, index, field, value) =>
    setDrafts((current) =>
      current.map((group) =>
        group.key === key
          ? {
              ...group,
              lines: group.lines.map((line, i) =>
                i === index ? (onLineChange ? onLineChange(line, field, value) : { ...line, [field]: value }) : line
              ),
            }
          : group
      )
    );

  const resetGroup = (key) => {
    const original = originalByKey.get(key);
    if (!original) return;
    setDrafts((current) => current.map((group) => (group.key === key ? clone([original])[0] : group)));
    setErrors((current) => ({ ...current, [key]: "" }));
  };

  // Saves one card. Returns true when it went through.
  const saveOne = async (draft) => {
    const problem = validate ? validate(draft) : "";
    if (problem) {
      setErrors((current) => ({ ...current, [draft.key]: problem }));
      return false;
    }
    try {
      await saveGroup(draft, originalByKey.get(draft.key));
      const saved = clone([draft])[0];
      setOriginals((current) => current.map((group) => (group.key === draft.key ? saved : group)));
      setErrors((current) => ({ ...current, [draft.key]: "" }));
      setSavedAny(true);
      return true;
    } catch (error) {
      setErrors((current) => ({ ...current, [draft.key]: errorText(error, "Failed to save.") }));
      return false;
    }
  };

  const handleSaveGroup = async (key) => {
    const draft = drafts.find((group) => group.key === key);
    if (!draft || busy) return;
    setSavingKey(key);
    await saveOne(draft);
    setSavingKey(null);
  };

  const finish = (changed) => {
    onClose();
    if (changed) onSaved?.();
  };

  const handleSaveAll = async () => {
    if (busy) return;
    const pending = drafts.filter((draft) => changedKeys.has(draft.key));
    if (!pending.length) {
      finish(savedAny);
      return;
    }
    setSavingAll(true);
    let failed = 0;
    for (const draft of pending) {
      setSavingKey(draft.key);
      // Sequential on purpose: one PO or invoice at a time keeps the server's
      // per-record checks (duplicate numbers, totals) in a predictable order.
      // eslint-disable-next-line no-await-in-loop
      const ok = await saveOne(draft);
      if (!ok) failed += 1;
    }
    setSavingKey(null);
    setSavingAll(false);
    if (failed) {
      Swal.fire({
        title: "Some changes were not saved",
        text: `${failed} ${groupNoun}${failed === 1 ? "" : "s"} could not be saved. The error is shown on each card.`,
        icon: "warning",
        customClass: { popup: "swal-vector-popup" },
      });
      return;
    }
    onClose();
    onSaved?.();
    Swal.fire({
      title: "Saved",
      text: `${pending.length} ${groupNoun}${pending.length === 1 ? "" : "s"} updated.`,
      icon: "success",
      timer: 1600,
      showConfirmButton: false,
      customClass: { popup: "swal-vector-popup" },
    });
  };

  const requestClose = async () => {
    if (busy) return;
    if (changedKeys.size) {
      const result = await Swal.fire({
        title: "Discard unsaved changes?",
        text: `${changedKeys.size} ${groupNoun}${changedKeys.size === 1 ? " has" : "s have"} changes that are not saved.`,
        icon: "warning",
        showCancelButton: true,
        confirmButtonText: "Discard changes",
        cancelButtonText: "Keep editing",
        reverseButtons: true,
        customClass: { popup: "swal-vector-popup" },
      });
      if (!result.isConfirmed) return;
    }
    finish(savedAny);
  };

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event) => {
      if (event.key === "Escape") requestClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!open) return null;

  return createPortal(
    <div className="modal-overlay" onClick={requestClose}>
      <div
        className="modal-container pbe-modal"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="modal-header">
          <div>
            <h2>{title}</h2>
            {subtitle && <p className="pbe-subtitle">{subtitle}</p>}
          </div>
          <div className="pbe-header-actions">
            {drafts.length > 1 && (
              <div className="pbe-search">
                <SearchBar value={search} onChange={setSearch} placeholder={`Search ${groupNoun}s...`} />
              </div>
            )}
            <button type="button" className="modal-close" onClick={requestClose} aria-label="Close">
              <X size={22} />
            </button>
          </div>
        </div>

        <div className="pbe-body">
          {loading ? (
            <div className="pbe-state">
              <Loader2 size={18} className="spin" /> Loading...
            </div>
          ) : loadError ? (
            <div className="pbe-state pbe-state-error">
              {loadError}
              <button type="button" className="pbe-btn" onClick={fetchGroups}>
                Retry
              </button>
            </div>
          ) : !drafts.length ? (
            <div className="pbe-state">Nothing to edit in this phase yet.</div>
          ) : !visible.length ? (
            <div className="pbe-state">No {groupNoun}s match "{search.trim()}".</div>
          ) : (
            visible.map((group) => {
              const changed = changedKeys.has(group.key);
              const saving = savingKey === group.key;
              return (
                <section key={group.key} className={`pbe-card${changed ? " pbe-card-changed" : ""}`}>
                  <div className="pbe-card-header">
                    <div className="pbe-card-title">
                      <strong>{group.title}</strong>
                      {group.subtitle && <span>{group.subtitle}</span>}
                      {changed && <em className="pbe-badge">Unsaved</em>}
                    </div>
                    <div className="pbe-card-actions">
                      {changed && (
                        <button
                          type="button"
                          className="pbe-btn"
                          onClick={() => resetGroup(group.key)}
                          disabled={busy}
                          title="Undo the changes on this card"
                        >
                          <RotateCcw size={14} /> Undo
                        </button>
                      )}
                      <button
                        type="button"
                        className="pbe-btn pbe-btn-primary"
                        onClick={() => handleSaveGroup(group.key)}
                        disabled={!changed || busy}
                      >
                        {saving ? <Loader2 size={14} className="spin" /> : <Save size={14} />}
                        {saving ? "Saving..." : "Save"}
                      </button>
                    </div>
                  </div>

                  {errors[group.key] && <div className="pbe-error">{errors[group.key]}</div>}

                  {headerFields.length > 0 && (
                    <div className="pbe-grid pbe-header-grid">
                      {headerFields.map((field) => (
                        <Field
                          key={field.key}
                          field={field}
                          value={group.header[field.key]}
                          onChange={(value) => setHeader(group.key, field.key, value)}
                          disabled={busy}
                        />
                      ))}
                    </div>
                  )}

                  {headerSections.map((section) => (
                    <div className="pbe-section" key={section.title}>
                      <div className="pbe-section-heading">
                        <span>{section.title}</span>
                        {section.note && <small>{section.note}</small>}
                      </div>
                      <div className="pbe-grid">
                        {section.fields.map((field) => (
                          <Field
                            key={field.key}
                            field={field}
                            value={group.header[field.key]}
                            onChange={(value) => setHeader(group.key, field.key, value)}
                            disabled={busy}
                          />
                        ))}
                      </div>
                    </div>
                  ))}

                  {group.lines.length > 0 && (
                    <div className="pbe-items-bar">
                      Items <span className="pbe-items-count">{group.lines.length}</span>
                    </div>
                  )}

                  {group.lines.map((line, index) => (
                    <div className="pbe-line" key={line.id || index}>
                      <div className="pbe-line-label">{lineLabel(line, index)}</div>
                      <div className="pbe-grid">
                        {lineFields.map((field) => (
                          <Field
                            key={field.key}
                            field={field}
                            value={line[field.key]}
                            onChange={(value) => setLine(group.key, index, field.key, value)}
                            disabled={busy}
                          />
                        ))}
                      </div>
                      {lineFooter && lineFooter(line)}
                    </div>
                  ))}
                </section>
              );
            })
          )}
        </div>

        <div className="modal-footer">
          <span className="pbe-footer-note">
            {changedKeys.size
              ? `${changedKeys.size} ${groupNoun}${changedKeys.size === 1 ? "" : "s"} changed`
              : "No unsaved changes"}
          </span>
          <button type="button" className="pbe-btn" onClick={requestClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="pbe-btn pbe-btn-primary"
            onClick={handleSaveAll}
            disabled={busy || loading}
          >
            {savingAll ? <Loader2 size={16} className="spin" /> : <Save size={16} />}
            {savingAll ? "Saving..." : "Save all"}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
