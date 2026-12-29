import React, { useEffect, useState } from "react";
import { Cable, Zap } from "lucide-react";
import PowerConditionerStandby from "../components/PowerConditionerStandby";
import "./StandbyStocks.css";

const TABS = [
  { id: "power-distribution", label: "Power Distribution", icon: Cable },
  { id: "power-conditioner", label: "Power Conditioner Stocks", icon: Zap },
];
const TAB_IDS = TABS.map((t) => t.id);
const STORAGE_KEY = "vector_standby_stocks_tab";

export default function StandbyStocks() {
  // The open sub-tab survives a page refresh for this browser session.
  const [tab, setTab] = useState(() => {
    try {
      const saved = sessionStorage.getItem(STORAGE_KEY);
      return TAB_IDS.includes(saved) ? saved : TAB_IDS[0];
    } catch {
      return TAB_IDS[0];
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
  const ActiveIcon = active.icon;

  return (
    <div className="standby-page">
      <div className="standby-toolbar">
        <div className="standby-tabs" role="tablist" aria-label="Standby stock type">
          {TABS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`standby-tab-${id}`}
              aria-selected={tab === id}
              aria-controls={`standby-panel-${id}`}
              className={`standby-tab${tab === id ? " active" : ""}`}
              onClick={() => setTab(id)}
            >
              <Icon size={15} /> {label}
            </button>
          ))}
        </div>
      </div>

      <div role="tabpanel" id={`standby-panel-${active.id}`} aria-labelledby={`standby-tab-${active.id}`}>
        {active.id === "power-conditioner" ? (
          <PowerConditionerStandby />
        ) : (
          <section className="panel standby-panel">
            <div className="standby-empty">
              <ActiveIcon size={28} aria-hidden="true" />
              <h2>{active.label}</h2>
              <p>No standby stock recorded yet.</p>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
