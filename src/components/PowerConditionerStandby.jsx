import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Swal from "sweetalert2";
import { Loader2, Pencil, Plus, Save, Trash2, X } from "lucide-react";
import api from "./Api";
import DataTable from "./DataTable";
import DatePicker from "./DatePicker";
import { SearchableSelect } from "./SearchBar";
import { useRealtime } from "./RealtimeProvider";
import { useAuth } from "../context/Auth";
import useRowDelete from "./useRowDelete";
import "./RmTestingReports.css";
import confirmRemove from "../utils/confirmRemove";

const CATEGORY = "power_conditioner";
const SWAL_THEME = {
  customClass: { popup: "swal-vector-popup" },
  showClass: { popup: "swal-pop-in" },
  hideClass: { popup: "swal-pop-out" },
};

const EMPTY_FORM = {
  customer: "",
  location: "",
  modelId: "",
  phaseId: "",
  serial: "",
  serials: [],
  deliveryDate: "",
  expectedReturnDate: "",
  actualReturnDate: "",
};

const STATUS_CLASS = {
  "On Standby": "standby-status--out",
  Overdue: "standby-status--overdue",
  Returned: "standby-status--returned",
};

const columns = [
  { key: "customer", label: "Customer Name" },
  { key: "location", label: "Location" },
  { key: "serial", label: "Serial Number", mono: true },
  { key: "model", label: "Model" },
  { key: "phase", label: "Phase" },
  { key: "deliveryDate", label: "Date of Delivery", isDate: true },
  { key: "expectedReturnDate", label: "Expected Return", isDate: true },
  { key: "actualReturnDate", label: "Actual Return", isDate: true },
  {
    key: "status",
    label: "Status",
    render: (row) => <span className={`standby-status ${STATUS_CLASS[row.status] || ""}`}>{row.status}</span>,
  },
];

// Summary cards; clicking one filters the table to those units.
const SUMMARY_CARDS = [
  { key: "all", label: "Total Given", detail: "All standby records", match: () => true },
  { key: "out", label: "Not Returned", detail: "Still with the customer", match: (r) => r.status !== "Returned" },
  { key: "overdue", label: "Overdue", detail: "Past expected return date", match: (r) => r.status === "Overdue" },
  { key: "returned", label: "Returned", detail: "Back in stock", match: (r) => r.status === "Returned" },
];

const errorMessage = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

export default function PowerConditionerStandby() {
  const { role } = useAuth();
  const canDelete = role === "admin" || role === "coadmin";

  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [cardFilter, setCardFilter] = useState("all");

  const [modalOpen, setModalOpen] = useState(false);
  const [editId, setEditId] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const initialFormRef = useRef(EMPTY_FORM);

  const [serials, setSerials] = useState([]);
  const [serialsLoading, setSerialsLoading] = useState(false);

  const fetchRecords = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    try {
      const res = await api.get("/standby", { params: { category: CATEGORY } });
      setRecords(res.data?.records || []);
      setLoadError("");
    } catch (err) {
      setLoadError(errorMessage(err, "Could not load standby units."));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => { fetchRecords(); }, [fetchRecords]);
  useRealtime(["standby"], () => fetchRecords({ silent: true }));

  // In Stock units that could go on standby now (QC passed, packed, not sold,
  // not already on standby) - the same list the Serial Number dropdown shows.
  const [availableCount, setAvailableCount] = useState(null);
  const fetchAvailable = useCallback(async () => {
    try {
      const res = await api.get("/standby/available-serials");
      setAvailableCount((res.data?.serials || []).length);
    } catch {
      setAvailableCount(null);
    }
  }, []);
  useEffect(() => { fetchAvailable(); }, [fetchAvailable]);
  useRealtime(["standby", "sales", "assembly_units"], fetchAvailable);

  // Customer Name and Location are typed in. Model, Phase and the serial
  // numbers are lists: the serials offered are the chosen phase's In Stock units.
  const [models, setModels] = useState([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [phases, setPhases] = useState([]);
  const [phasesLoading, setPhasesLoading] = useState(false);
  const phaseRequestRef = useRef(0);

  const loadPhases = useCallback(async (modelId) => {
    const request = ++phaseRequestRef.current;
    setPhases([]);
    if (!modelId) return;
    setPhasesLoading(true);
    try {
      const res = await api.get(`/models/${modelId}/phases`);
      if (request === phaseRequestRef.current) setPhases(res.data?.phases || []);
    } catch {
      if (request === phaseRequestRef.current) setFormError("The phase list could not be loaded. Pick the model again.");
    } finally {
      if (request === phaseRequestRef.current) setPhasesLoading(false);
    }
  }, []);

  const loadFormOptions = useCallback(async (excludeId, modelId) => {
    setSerialsLoading(true);
    setModelsLoading(true);
    loadPhases(modelId);
    const [modelRes, serialRes] = await Promise.allSettled([
      api.get("/models"),
      api.get("/standby/available-serials", { params: excludeId ? { excludeId } : {} }),
    ]);
    setModels(modelRes.status === "fulfilled" ? modelRes.value.data?.models || [] : []);
    setSerials(serialRes.status === "fulfilled" ? serialRes.value.data?.serials || [] : []);
    setModelsLoading(false);
    setSerialsLoading(false);
    if (modelRes.status === "rejected" || serialRes.status === "rejected") {
      setFormError("Some dropdown lists could not be loaded. Close the form and try again.");
    }
  }, [loadPhases]);

  const modelOptions = useMemo(() => models.map((m) => ({ value: m.id, label: m.name || m.id })), [models]);
  const phaseOptions = useMemo(() => phases.map((p) => ({ value: p.id, label: p.name || p.id })), [phases]);

  const serialOptions = useMemo(
    () => serials
      .filter((s) => form.modelId && form.phaseId && s.modelId === form.modelId && s.phaseId === form.phaseId)
      .map((s) => ({ value: s.serial, label: s.serial })),
    [serials, form.modelId, form.phaseId]
  );

  const openAdd = () => {
    setEditId(null);
    setForm(EMPTY_FORM);
    initialFormRef.current = EMPTY_FORM;
    setFormError("");
    setModalOpen(true);
    loadFormOptions(null, "");
  };

  const openEdit = (row) => {
    const values = {
      customer: row.customer || "",
      location: row.location || "",
      modelId: row.modelId || "",
      phaseId: row.phaseId || "",
      serial: row.serial || "",
      serials: [],
      deliveryDate: row.deliveryDate || "",
      expectedReturnDate: row.expectedReturnDate || "",
      actualReturnDate: row.actualReturnDate || "",
    };
    setEditId(row.id);
    setForm(values);
    initialFormRef.current = values;
    setFormError("");
    setModalOpen(true);
    loadFormOptions(row.id, row.modelId || "");
  };

  const closeModal = async (skipConfirm = false) => {
    const dirty = JSON.stringify(form) !== JSON.stringify(initialFormRef.current);
    if (!skipConfirm && dirty) {
      const result = await Swal.fire({
        title: "Discard unsaved changes?",
        text: "Your standby changes will be lost unless you save them.",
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

  const setField = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));

  // A new model or phase offers different units, so picked serials are cleared.
  const handleModelSelect = (value) => {
    if (value === form.modelId) return;
    setForm((prev) => ({ ...prev, modelId: value, phaseId: "", serial: "", serials: [] }));
    loadPhases(value);
  };
  const handlePhaseSelect = (value) => {
    if (value === form.phaseId) return;
    setForm((prev) => ({ ...prev, phaseId: value, serial: "", serials: [] }));
  };
  const phaseChosen = Boolean(form.modelId && form.phaseId);
  const serialEmptyMessage = "No In Stock units in this phase (units already on standby or sold are not listed)";

  // Add mode: pick any number of units; each pick becomes a removable chip.
  const addSerial = (value) => {
    if (!value) return;
    setForm((prev) => (prev.serials.includes(value) ? prev : { ...prev, serials: [...prev.serials, value] }));
  };
  const removeSerial = (value) => setForm((prev) => ({ ...prev, serials: prev.serials.filter((s) => s !== value) }));
  const remainingSerialOptions = serialOptions.filter((o) => !form.serials.includes(o.value));
  const modelBySerial = useMemo(() => new Map(serials.map((s) => [s.serial, s.model])), [serials]);


  const missing = [
    !form.customer.trim() && "Customer Name",
    !form.location.trim() && "Location",
    !form.modelId && "Model",
    !form.phaseId && "Phase",
    (editId ? !form.serial : form.serials.length === 0) && "Serial Number",
    !form.deliveryDate && "Date of Delivery",
    !form.expectedReturnDate && "Expected Date of Return",
  ].filter(Boolean);

  const handleSave = async () => {
    if (missing.length) {
      setFormError(`Please fill in: ${missing.join(", ")}.`);
      return;
    }
    if (form.expectedReturnDate < form.deliveryDate) {
      setFormError("Expected Date of Return cannot be before the Date of Delivery.");
      return;
    }
    if (form.actualReturnDate && form.actualReturnDate < form.deliveryDate) {
      setFormError("Actual Date of Return cannot be before the Date of Delivery.");
      return;
    }
    setSaving(true);
    setFormError("");
    const { serials: pickedSerials, ...rest } = form;
    const payload = editId
      ? { ...rest, customer: form.customer.trim(), location: form.location.trim(), category: CATEGORY }
      : { ...rest, serial: "", serials: pickedSerials, customer: form.customer.trim(), location: form.location.trim(), category: CATEGORY };
    try {
      if (editId) {
        await api.put(`/standby/${editId}`, payload);
      } else {
        await api.post("/standby", payload);
      }
      await closeModal(true);
      fetchRecords({ silent: true });
      fetchAvailable();
      const count = editId ? 1 : pickedSerials.length;
      Swal.fire({
        title: editId ? "Standby updated" : `${count} unit${count === 1 ? "" : "s"} added to standby`,
        text: editId ? `${payload.serial} · ${payload.customer}` : `${pickedSerials.join(", ")} · ${payload.customer}`,
        icon: "success",
        confirmButtonColor: "var(--accent)",
        timer: 2400,
        timerProgressBar: true,
        ...SWAL_THEME,
      });
    } catch (err) {
      setSaving(false);
      setFormError(errorMessage(err, "Could not save the standby unit."));
    }
  };

  const handleDelete = async () => {
    if (!editId) return;
    const ok = await confirmRemove({
      title: "Delete this standby record?",
      text: `${form.serial} for ${form.customer} will be removed.`,
      confirmText: "Yes, delete",
    });
    if (!ok) return;
    setSaving(true);
    try {
      await api.delete(`/standby/${editId}`);
      await closeModal(true);
      fetchRecords({ silent: true });
      fetchAvailable();
    } catch (err) {
      setSaving(false);
      setFormError(errorMessage(err, "Could not delete the standby unit."));
    }
  };

  const activeCard = SUMMARY_CARDS.find((c) => c.key === cardFilter) || SUMMARY_CARDS[0];
  const visibleRecords = records.filter(activeCard.match);

  const rowDelete = useRowDelete({
    baseUrl: "/standby",
    noun: "standby unit",
    describe: (row) => [row.serial, row.customer].filter(Boolean).join(" · ") || "This standby unit",
    rows: visibleRecords,
    onDeleted: () => { fetchRecords({ silent: true }); fetchAvailable(); },
    enabled: canDelete,
  });

  return (
    <>
      <div className="standby-subbar">
        <div className="standby-cards" role="group" aria-label="Standby summary">
          <div className="standby-card standby-card--stock standby-card--static">
            <span className="standby-card-label">Total Available Stock</span>
            <span className="standby-card-value">
              {availableCount === null ? "—" : `${availableCount} unit${availableCount === 1 ? "" : "s"}`}
            </span>
            <span className="standby-card-detail">In stock, ready to lend</span>
          </div>
          {SUMMARY_CARDS.map((card) => {
            const count = records.filter(card.match).length;
            const active = cardFilter === card.key;
            return (
              <button
                key={card.key}
                type="button"
                className={`standby-card standby-card--${card.key}${active ? " is-active" : ""}`}
                onClick={() => setCardFilter(active && card.key !== "all" ? "all" : card.key)}
                aria-pressed={active}
              >
                <span className="standby-card-label">{card.label}</span>
                <span className="standby-card-value">{loading ? "…" : `${count} unit${count === 1 ? "" : "s"}`}</span>
                <span className="standby-card-detail">
                  {active && card.key !== "all" ? "Showing these units · click to show all" : card.detail}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="standby-table-toolbar">
        {rowDelete.toolbar}
        {!rowDelete.selectMode && (
          <button type="button" className="standby-btn-primary standby-add-btn" onClick={openAdd}>
            <Plus size={16} /> Add Standby
          </button>
        )}
      </div>

      <section className="panel standby-panel">
        {loading ? (
          <div className="standby-empty"><Loader2 size={24} className="spin" /><p>Loading standby units…</p></div>
        ) : loadError ? (
          <div className="standby-empty"><p>{loadError}</p></div>
        ) : records.length === 0 ? (
          <div className="standby-empty">
            <h2>No power conditioners on standby</h2>
            <p>Click “Add Standby” to record a unit lent to a customer.</p>
          </div>
        ) : visibleRecords.length === 0 ? (
          <div className="standby-empty">
            <h2>No {activeCard.label.toLowerCase()} units</h2>
            <button type="button" className="standby-link" onClick={() => setCardFilter("all")}>Show all standby units</button>
          </div>
        ) : (
          <DataTable
            columns={rowDelete.withSelectColumn(columns)}
            rows={visibleRecords}
            onViewDetails={rowDelete.selectMode ? undefined : openEdit}
            renderExtraActions={rowDelete.rowDeleteButton}
            actionLabel="Edit"
            actionHeader="Actions"
            actionIcon={<Pencil size={15} />}
          />
        )}
      </section>

      {modalOpen && createPortal(
        <div className="modal-overlay standby-overlay" onClick={() => closeModal()}>
          <div
            className="modal-container standby-modal"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label={editId ? "Edit Standby" : "Add Standby"}
          >
            <div className="modal-header">
              <h2>{editId ? "Edit Standby · Power Conditioner" : "Add Standby · Power Conditioner"}</h2>
              <button type="button" className="modal-close" onClick={() => closeModal()} aria-label="Close">
                <X size={22} />
              </button>
            </div>

            <form className="standby-form" onSubmit={(e) => { e.preventDefault(); handleSave(); }}>
              {formError && <div className="standby-form-error" role="alert">{formError}</div>}

              <div className="standby-form-grid">
                <label className="standby-field standby-field-span2">
                  <span>Customer Name</span>
                  <input
                    value={form.customer}
                    onChange={(e) => setField("customer", e.target.value)}
                    placeholder="Enter customer name"
                    maxLength={200}
                  />
                </label>

                <label className="standby-field standby-field-span2">
                  <span>Location</span>
                  <input
                    value={form.location}
                    onChange={(e) => setField("location", e.target.value)}
                    placeholder="Enter location"
                    maxLength={200}
                  />
                </label>

                <div className="standby-field standby-field-span2">
                  <span>Model</span>
                  <SearchableSelect
                    options={modelOptions}
                    value={form.modelId}
                    onChange={handleModelSelect}
                    placeholder="Select model"
                    loading={modelsLoading}
                    emptyMessage="No models found"
                    panelZIndex={140000}
                  />
                </div>

                <div className="standby-field standby-field-span2">
                  <span>Phase</span>
                  <SearchableSelect
                    options={phaseOptions}
                    value={form.phaseId}
                    onChange={handlePhaseSelect}
                    placeholder={form.modelId ? "Select phase" : "Select a model first"}
                    loading={phasesLoading}
                    emptyMessage="This model has no phases"
                    disabled={!form.modelId}
                    panelZIndex={140000}
                  />
                </div>

                {editId ? (
                  <div className="standby-field standby-field-span2">
                    <span>Serial Number</span>
                    <SearchableSelect
                      options={serialOptions}
                      value={form.serial}
                      onChange={(value) => setField("serial", value)}
                      placeholder={phaseChosen ? "Select serial number" : "Select model and phase first"}
                      loading={serialsLoading}
                      emptyMessage={serialEmptyMessage}
                      disabled={!phaseChosen}
                      panelZIndex={140000}
                    />
                  </div>
                ) : (
                  <div className="standby-field standby-field-span4">
                    <span>
                      Serial Numbers{" "}
                      <em>({form.serials.length} selected — pick as many units as this customer gets)</em>
                    </span>
                    <SearchableSelect
                      options={remainingSerialOptions}
                      value=""
                      onChange={addSerial}
                      placeholder={!phaseChosen ? "Select model and phase first" : form.serials.length ? "Add another serial number" : "Select serial numbers"}
                      loading={serialsLoading}
                      emptyMessage={serialOptions.length ? "All available units are selected" : serialEmptyMessage}
                      disabled={!phaseChosen}
                      panelZIndex={140000}
                    />
                    {form.serials.length > 0 && (
                      <ul className="standby-chips" aria-label="Selected serial numbers">
                        {form.serials.map((serial) => (
                          <li key={serial} className="standby-chip">
                            <span className="standby-chip-serial">{serial}</span>
                            {modelBySerial.get(serial) && <span className="standby-chip-model">{modelBySerial.get(serial)}</span>}
                            <button type="button" onClick={() => removeSerial(serial)} aria-label={`Remove ${serial}`}>
                              <X size={13} />
                            </button>
                          </li>
                        ))}
                        {form.serials.length > 1 && (
                          <li>
                            <button type="button" className="standby-link" onClick={() => setField("serials", [])}>Clear all</button>
                          </li>
                        )}
                      </ul>
                    )}
                  </div>
                )}

                <div className="standby-field standby-field-span2">
                  <span>Date of Delivery</span>
                  <DatePicker value={form.deliveryDate} onChange={(v) => setField("deliveryDate", v)} ariaLabel="Select date of delivery" popoverZIndex={140000} />
                </div>

                <div className="standby-field standby-field-span2">
                  <span>Expected Date of Return</span>
                  <DatePicker value={form.expectedReturnDate} onChange={(v) => setField("expectedReturnDate", v)} ariaLabel="Select expected date of return" popoverZIndex={140000} />
                </div>

                <div className="standby-field standby-field-span2">
                  <span>Actual Date of Return <em>(optional)</em></span>
                  <DatePicker value={form.actualReturnDate} onChange={(v) => setField("actualReturnDate", v)} ariaLabel="Select actual date of return" popoverZIndex={140000} />
                  {form.actualReturnDate && (
                    <button type="button" className="standby-link standby-link--start" onClick={() => setField("actualReturnDate", "")}>
                      Clear actual return date
                    </button>
                  )}
                </div>
              </div>
            </form>

            <div className="modal-footer">
              {editId && canDelete && (
                <button type="button" className="standby-btn-danger" onClick={handleDelete} disabled={saving}>
                  <Trash2 size={16} /> Delete
                </button>
              )}
              <button type="button" className="standby-btn-secondary" onClick={() => closeModal()} disabled={saving}>
                Cancel
              </button>
              <button type="button" className="standby-btn-primary" onClick={handleSave} disabled={saving}>
                {saving ? <Loader2 size={16} className="spin" /> : <Save size={16} />}
                {saving ? "Saving..." : editId ? "Update" : form.serials.length > 1 ? `Save ${form.serials.length} units` : "Save"}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
