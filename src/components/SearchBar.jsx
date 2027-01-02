import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Search, X, ChevronDown, Loader2, Pencil, Trash2 } from "lucide-react";
import "./SearchBar.css";
 
// ---- Plain text search bar (used in toolbars, tables, etc.) ----
// `busy` swaps the magnifier for a spinner while a search is on its way.
export default function SearchBar({ value, onChange, placeholder = "Search...", busy = false }) {
  return (
    <div className={`search-bar${busy ? " is-busy" : ""}`} aria-busy={busy || undefined}>
      {busy
        ? <Loader2 size={15} className="search-bar-icon search-bar-spinner spin" aria-label="Searching" />
        : <Search size={15} className="search-bar-icon" />}
      <input
        type="text"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        aria-label={placeholder}
      />
      {value && (
        <button
          type="button"
          className="search-bar-clear"
          onClick={() => onChange("")}
          aria-label="Clear search"
        >
          <X size={14} />
        </button>
      )}
    </div>
  );
}
 
// ---- Searchable dropdown select (used for BOQ-driven Phase / Item Code fields) ----
export function SearchableSelect({
  options = [],
  value,
  onChange,
  placeholder = "Select...",
  disabled = false,
  loading = false,
  emptyMessage = "No options available",
  actionOption,
  allowCustomValue = false,
  onEditOption,
  onDeleteOption,
  panelZIndex,
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [menuPosition, setMenuPosition] = useState(null);
  const containerRef = useRef(null);
  const triggerRef = useRef(null);
  const panelRef = useRef(null);

  const close = useCallback(() => {
    setOpen(false);
    setSearch("");
  }, []);

  const updateMenuPosition = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;

    const viewportPadding = 12;
    const gap = 6;
    const spaceBelow = window.innerHeight - rect.bottom - viewportPadding;
    const spaceAbove = rect.top - viewportPadding;
    const openUp = spaceBelow < 220 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(150, Math.min(300, openUp ? spaceAbove - gap : spaceBelow - gap));

    setMenuPosition({
      left: rect.left,
      width: rect.width,
      maxHeight,
      ...(openUp
        ? { bottom: window.innerHeight - rect.top + gap }
        : { top: rect.bottom + gap }),
    });
  }, []);
 
  useEffect(() => {
    function handleClickOutside(e) {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target) &&
        !panelRef.current?.contains(e.target)
      ) {
        close();
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [close]);
 
  useEffect(() => {
    if (disabled) close();
  }, [disabled, close]);

  useLayoutEffect(() => {
    if (!open) return undefined;
    updateMenuPosition();
    window.addEventListener("resize", updateMenuPosition);
    window.addEventListener("scroll", updateMenuPosition, true);
    return () => {
      window.removeEventListener("resize", updateMenuPosition);
      window.removeEventListener("scroll", updateMenuPosition, true);
    };
  }, [open, updateMenuPosition]);

  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event) => {
      if (event.key === "Escape") {
        close();
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, close]);
 
  const selectedOption = options.find((opt) => opt.value === value);
 
  const filteredOptions = search.trim()
    ? options.filter((opt) => opt.label.toLowerCase().includes(search.trim().toLowerCase()))
    : options;
 
  const handleSelect = (opt) => {
    onChange(opt.value);
    close();
    triggerRef.current?.focus();
  };

  const customValue = search.trim();
  const displayValue = selectedOption?.label || value;
 
  return (
    <div className={`searchable-select${disabled ? " disabled" : ""}`} ref={containerRef}>
      <button
        type="button"
        ref={triggerRef}
        className="searchable-select-trigger"
        onClick={() => !disabled && setOpen((prev) => !prev)}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className={displayValue ? "" : "searchable-select-placeholder"}>
          {loading ? "Loading..." : displayValue || placeholder}
        </span>
        {loading ? (
          <Loader2 size={15} className="spin" />
        ) : (
          <ChevronDown size={15} className={`searchable-select-chevron${open ? " open" : ""}`} />
        )}
      </button>
 
      {open && !disabled && menuPosition && createPortal(
        <div
          className="searchable-select-panel"
          ref={panelRef}
          style={panelZIndex ? { ...menuPosition, zIndex: panelZIndex } : menuPosition}
        >
          <div className="searchable-select-search">
            <Search size={14} />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search..."
              autoFocus
            />
          </div>
 
          <div className="searchable-select-options">
            {filteredOptions.length === 0 ? (
              <div className="searchable-select-empty">{emptyMessage}</div>
            ) : (
              filteredOptions.map((opt) => (
                <div
                  key={opt.value}
                  className={`searchable-select-option-wrap${
                    opt.value === value ? " selected" : ""
                  }`}
                >
                  <button
                    type="button"
                    className={`searchable-select-option${
                      opt.value === value ? " selected" : ""
                    }`}
                    onClick={() => handleSelect(opt)}
                  >
                    {opt.label}
                  </button>
                  {(onEditOption || onDeleteOption) && (
                    <span className="searchable-select-option-actions">
                      {onEditOption && (
                        <button
                          type="button"
                          className="searchable-select-option-action"
                          aria-label={`Edit ${opt.label}`}
                          title="Edit"
                          onClick={() => {
                            // Close first: the confirm dialog must not be
                            // covered by this floating panel.
                            close();
                            onEditOption(opt);
                          }}
                        >
                          <Pencil size={13} />
                        </button>
                      )}
                      {onDeleteOption && (
                        <button
                          type="button"
                          className="searchable-select-option-action danger"
                          aria-label={`Delete ${opt.label}`}
                          title="Delete"
                          onClick={() => {
                            close();
                            onDeleteOption(opt);
                          }}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </span>
                  )}
                </div>
              ))
            )}
          </div>
          {allowCustomValue && customValue && !options.some((opt) => opt.value.toLowerCase() === customValue.toLowerCase()) && (
            <button
              type="button"
              className="searchable-select-action"
              onClick={() => handleSelect({ value: customValue, label: customValue })}
            >
              Use “{customValue}”
            </button>
          )}
          {actionOption && (
            <button
              type="button"
              className="searchable-select-action"
              onClick={() => handleSelect(actionOption)}
            >
              {actionOption.label}
            </button>
          )}
        </div>,
        document.body
      )}
    </div>
  );
}
 

// ---- Multi-select dropdown: same look as SearchableSelect, but each option
// has a tick box and the panel stays open while several are picked.
// `value` is an array of option values; `onChange` gets the new array.
export function MultiSelectDropdown({
  options = [],
  value = [],
  onChange,
  placeholder = "Select...",
  disabled = false,
  loading = false,
  emptyMessage = "No options available",
  panelZIndex,
  noun = "selected",
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [menuPosition, setMenuPosition] = useState(null);
  const containerRef = useRef(null);
  const triggerRef = useRef(null);
  const panelRef = useRef(null);

  const close = useCallback(() => {
    setOpen(false);
    setSearch("");
  }, []);

  const updateMenuPosition = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const viewportPadding = 12;
    const gap = 6;
    const spaceBelow = window.innerHeight - rect.bottom - viewportPadding;
    const spaceAbove = rect.top - viewportPadding;
    const openUp = spaceBelow < 240 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(170, Math.min(340, openUp ? spaceAbove - gap : spaceBelow - gap));
    setMenuPosition({
      left: rect.left,
      width: rect.width,
      maxHeight,
      ...(openUp ? { bottom: window.innerHeight - rect.top + gap } : { top: rect.bottom + gap }),
    });
  }, []);

  useEffect(() => {
    function handleClickOutside(e) {
      if (containerRef.current && !containerRef.current.contains(e.target) && !panelRef.current?.contains(e.target)) {
        close();
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [close]);

  useEffect(() => {
    if (disabled) close();
  }, [disabled, close]);

  useLayoutEffect(() => {
    if (!open) return undefined;
    updateMenuPosition();
    window.addEventListener("resize", updateMenuPosition);
    window.addEventListener("scroll", updateMenuPosition, true);
    return () => {
      window.removeEventListener("resize", updateMenuPosition);
      window.removeEventListener("scroll", updateMenuPosition, true);
    };
  }, [open, updateMenuPosition]);

  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event) => {
      if (event.key === "Escape") {
        close();
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, close]);

  const selected = new Set(value);
  const filteredOptions = search.trim()
    ? options.filter((opt) => String(opt.label).toLowerCase().includes(search.trim().toLowerCase()))
    : options;
  const allVisibleTicked = filteredOptions.length > 0 && filteredOptions.every((opt) => selected.has(opt.value));

  const toggle = (optValue) =>
    onChange(selected.has(optValue) ? value.filter((v) => v !== optValue) : [...value, optValue]);

  const toggleAllVisible = () => {
    const visible = filteredOptions.map((opt) => opt.value);
    if (allVisibleTicked) onChange(value.filter((v) => !visible.includes(v)));
    else onChange([...value, ...visible.filter((v) => !selected.has(v))]);
  };

  // Up to three picked values are named on the trigger; past that, a count.
  const pickedLabels = options.filter((opt) => selected.has(opt.value)).map((opt) => opt.short || opt.value);
  const displayValue = !value.length
    ? ""
    : value.length <= 3
      ? pickedLabels.join(", ")
      : `${value.length} ${noun}`;

  return (
    <div className={`searchable-select multi-select${disabled ? " disabled" : ""}`} ref={containerRef}>
      <button
        type="button"
        ref={triggerRef}
        className="searchable-select-trigger"
        onClick={() => !disabled && setOpen((prev) => !prev)}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className={displayValue ? "" : "searchable-select-placeholder"}>
          {loading ? "Loading..." : displayValue || placeholder}
        </span>
        {value.length > 0 && !loading && <span className="multi-select-count">{value.length}</span>}
        {loading ? (
          <Loader2 size={15} className="spin" />
        ) : (
          <ChevronDown size={15} className={`searchable-select-chevron${open ? " open" : ""}`} />
        )}
      </button>

      {open && !disabled && menuPosition && createPortal(
        <div
          className="searchable-select-panel"
          ref={panelRef}
          style={panelZIndex ? { ...menuPosition, zIndex: panelZIndex } : menuPosition}
          role="listbox"
          aria-multiselectable="true"
        >
          <div className="searchable-select-search">
            <Search size={14} />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search..."
              autoFocus
            />
          </div>

          <div className="searchable-select-options">
            {filteredOptions.length === 0 ? (
              <div className="searchable-select-empty">{emptyMessage}</div>
            ) : (
              <>
                {filteredOptions.length > 1 && (
                  <label className="multi-select-option multi-select-all">
                    <input type="checkbox" checked={allVisibleTicked} onChange={toggleAllVisible} />
                    <span>{search.trim() ? "Select all matching" : "Select all"} ({filteredOptions.length})</span>
                  </label>
                )}
                {filteredOptions.map((opt) => (
                  <label
                    key={opt.value}
                    className={`multi-select-option${selected.has(opt.value) ? " selected" : ""}`}
                  >
                    <input type="checkbox" checked={selected.has(opt.value)} onChange={() => toggle(opt.value)} />
                    <span>{opt.label}</span>
                    {opt.hint && <small>{opt.hint}</small>}
                  </label>
                ))}
              </>
            )}
          </div>

          {value.length > 0 && (
            <div className="multi-select-footer">
              <button type="button" onClick={() => onChange([])}>Clear</button>
              <button type="button" className="multi-select-done" onClick={close}>Done</button>
            </div>
          )}
        </div>,
        document.body
      )}
    </div>
  );
}
