import React, { useEffect, useState } from "react";
import { ArrowLeft, ClipboardList, FlaskConical, PackageX, Star } from "lucide-react";
import BOQ from "./Boq";
import RmTestingReports from "../components/RmTestingReports";
import MaterialsRejected from "../components/MaterialsRejected";
import SupplierRating from "../components/SupplierRating";
import "./PhaseWorkspace.css";

/**
 * An opened phase, split into sub-tabs:
 *   BOQ                            - the existing BOQ screen, unchanged
 *   Raw Materials Testing Reports  - see components/RmTestingReports.jsx
 *   Materials Rejected             - see components/MaterialsRejected.jsx
 *   Supplier Rating                - see components/SupplierRating.jsx
 *
 * The open sub-tab is kept for this browser session, so a refresh (which
 * reopens the same phase) lands on the same tab.
 */
const TABS = [
  { id: "boq", label: "BOQ", icon: ClipboardList },
  { id: "rm-testing", label: "Raw Materials Testing Reports", icon: FlaskConical },
  { id: "materials-rejected", label: "Materials Rejected", icon: PackageX },
  { id: "supplier-rating", label: "Supplier Rating", icon: Star },
];
const TAB_IDS = TABS.map((t) => t.id);
const SUBTITLES = {
  "rm-testing": "Test reports for this phase's raw materials",
  "materials-rejected": "Materials rejected for this phase",
  "supplier-rating": "Ratings for this phase's suppliers",
};
const STORAGE_KEY = "vector_phase_subtab";

export default function PhaseWorkspace({ model, phase, modelId, phaseId, onBack, readOnly = false }) {
  const [tab, setTab] = useState(() => {
    try {
      const saved = sessionStorage.getItem(STORAGE_KEY);
      return TAB_IDS.includes(saved) ? saved : "boq";
    } catch {
      return "boq";
    }
  });

  useEffect(() => {
    try {
      sessionStorage.setItem(STORAGE_KEY, tab);
    } catch {
      // Storage blocked (private mode): the tab just resets on refresh.
    }
  }, [tab]);

  const active = TABS.find((t) => t.id === tab) || TABS[0];
  const phaseName = phase?.name || "Phase";

  const subTabs = (
    <div className="phase-subtabs" role="tablist" aria-label={`${phaseName} sections`}>
      {TABS.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={tab === id}
          className={`phase-subtab${tab === id ? " active" : ""}`}
          onClick={() => setTab(id)}
        >
          <Icon size={15} /> {label}
        </button>
      ))}
    </div>
  );

  if (active.id === "boq") {
    return (
      <BOQ
        model={model}
        phase={phase}
        modelId={modelId}
        phaseId={phaseId}
        readOnly={readOnly}
        onBack={onBack}
        subTabs={subTabs}
      />
    );
  }

  const ActiveIcon = active.icon;
  return (
    <div className={`boq-page${readOnly ? " model-readonly" : ""}`}>
      <div className="boq-toolbar">
        <div className="phase-toolbar-left">
          <button type="button" className="back-btn" onClick={onBack}>
            <ArrowLeft size={16} /> Back
          </button>
          <div>
            <h2 className="model-heading">{phaseName} {active.label}</h2>
            <p className="boq-subtitle">
              {model?.name ? `${model.name} - ` : ""}
              {SUBTITLES[active.id]}
            </p>
          </div>
        </div>
      </div>

      {subTabs}

      {active.id === "rm-testing" ? (
        <RmTestingReports model={model} phase={phase} modelId={modelId} phaseId={phaseId} readOnly={readOnly} />
      ) : active.id === "materials-rejected" ? (
        <MaterialsRejected model={model} phase={phase} modelId={modelId} phaseId={phaseId} readOnly={readOnly} />
      ) : active.id === "supplier-rating" ? (
        <SupplierRating model={model} phase={phase} modelId={modelId} phaseId={phaseId} readOnly={readOnly} />
      ) : (
      <div className="boq-empty">
        <ActiveIcon size={34} />
        <h3>No {active.label.toLowerCase()} yet</h3>
        <p>This section is ready; its records will appear here.</p>
      </div>
      )}
    </div>
  );
}
