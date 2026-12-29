import React, { useEffect, useState } from "react";
import Swal from "sweetalert2";
import { CheckSquare, Loader2, Square, Trash2, X } from "lucide-react";
import api from "./Api";
import confirmRemove from "../utils/confirmRemove";

/**
 * Row delete + "select and delete many" for the phase tabs (Raw Materials
 * Testing Reports, Materials Rejected, Supplier Rating).
 *
 *   baseUrl   e.g. "/rm-test-reports" ({baseUrl}/{id} DELETE, {baseUrl}/bulk-delete POST)
 *   noun      "testing report"  (used in the confirmations)
 *   describe  (row) => "VP-001 · PO 4521"  shown when one row is deleted
 *   rows      the rows on screen (Select all picks these)
 *   onDeleted called after anything was deleted, to reload the table
 *   enabled   only roles allowed to delete see any of it
 *
 * Returns the pieces the tab places itself: `toolbar` (Select / Select all /
 * Delete (n) / Cancel), `withSelectColumn(columns)`, `rowDeleteButton(row)`
 * for DataTable's renderExtraActions, and `selectMode`.
 */
const SWAL_THEME = { customClass: { popup: "swal-vector-popup" } };
const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const errorText = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

export default function useRowDelete({ baseUrl, noun, describe, rows, onDeleted, enabled }) {
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [deletingId, setDeletingId] = useState(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);

  // Drop selections whose rows are gone (deleted elsewhere, reloaded, ...).
  useEffect(() => {
    setSelected((prev) => {
      const present = new Set(rows.map((r) => r.id));
      const next = new Set([...prev].filter((id) => present.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [rows]);

  const done = (title, text) => Swal.fire({
    title, text, icon: "success", confirmButtonColor: "var(--accent)", timer: 2000, timerProgressBar: true, ...SWAL_THEME,
  });
  const failed = (text) => Swal.fire({ title: "Could not delete", text, icon: "error", confirmButtonColor: "var(--accent)", ...SWAL_THEME });

  const deleteOne = async (row) => {
    const label = describe(row);
    const ok = await confirmRemove({
      title: `Delete this ${noun}?`,
      text: `${label} will be removed. This cannot be undone.`,
      confirmText: "Yes, delete",
    });
    if (!ok) return;
    setDeletingId(row.id);
    try {
      await api.delete(`${baseUrl}/${row.id}`);
      onDeleted?.();
      done(`${noun.charAt(0).toUpperCase()}${noun.slice(1)} deleted`, label);
    } catch (err) {
      failed(errorText(err, `Could not delete the ${noun}.`));
    } finally {
      setDeletingId(null);
    }
  };

  const deleteSelected = async () => {
    const ids = [...selected];
    if (!ids.length) return;
    const ok = await confirmRemove({
      title: `Delete ${plural(ids.length, noun)}?`,
      text: `The selected ${ids.length === 1 ? noun : `${noun}s`} and their files will be removed. This cannot be undone.`,
      confirmText: "Yes, delete",
    });
    if (!ok) return;
    setBulkDeleting(true);
    try {
      const res = await api.post(`${baseUrl}/bulk-delete`, { ids });
      setSelected(new Set());
      setSelectMode(false);
      onDeleted?.();
      done("Deleted", res.data?.message || `Deleted ${plural(ids.length, noun)}`);
    } catch (err) {
      failed(errorText(err, `Could not delete the selected ${noun}s.`));
    } finally {
      setBulkDeleting(false);
    }
  };

  const toggleOne = (id) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  const allSelected = rows.length > 0 && rows.every((r) => selected.has(r.id));
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.id)));

  const startSelect = () => { setSelected(new Set()); setSelectMode(true); };
  const cancelSelect = () => { setSelected(new Set()); setSelectMode(false); };

  const withSelectColumn = (columns) => {
    if (!selectMode) return columns;
    return [{
      key: "__select",
      label: "",
      render: (row) => (
        <input
          type="checkbox"
          className="row-select-checkbox"
          checked={selected.has(row.id)}
          onChange={() => toggleOne(row.id)}
          onClick={(e) => e.stopPropagation()}
          aria-label={`Select ${describe(row)}`}
        />
      ),
    }, ...columns];
  };

  const rowDeleteButton = (row) => (
    <button
      type="button"
      className="data-table-view-btn is-danger"
      onClick={() => deleteOne(row)}
      disabled={deletingId === row.id || bulkDeleting}
      aria-label={`Delete ${describe(row)}`}
    >
      {deletingId === row.id ? <Loader2 size={15} className="spin" /> : <Trash2 size={15} />} Delete
    </button>
  );

  const toolbar = !enabled || rows.length === 0 ? null : selectMode ? (
    <div className="row-select-bar" role="group" aria-label="Select rows to delete">
      <button type="button" className="rmt-btn-secondary" onClick={toggleAll} disabled={bulkDeleting}>
        {allSelected ? <CheckSquare size={16} /> : <Square size={16} />}
        {allSelected ? "Clear all" : "Select all"}
      </button>
      <button type="button" className="rmt-btn-danger" onClick={deleteSelected} disabled={!selected.size || bulkDeleting}>
        {bulkDeleting ? <Loader2 size={16} className="spin" /> : <Trash2 size={16} />}
        {bulkDeleting ? "Deleting…" : `Delete (${selected.size})`}
      </button>
      <button type="button" className="rmt-btn-secondary" onClick={cancelSelect} disabled={bulkDeleting}>
        <X size={16} /> Cancel
      </button>
    </div>
  ) : (
    <button type="button" className="rmt-btn-secondary" onClick={startSelect}>
      <CheckSquare size={16} /> Select
    </button>
  );

  return { selectMode, toolbar, withSelectColumn, rowDeleteButton: enabled ? rowDeleteButton : null };
}
