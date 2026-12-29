import React, { useEffect, useRef, useState } from "react";
import Swal from "sweetalert2";
import { Sun, Moon, LogOut, KeyRound, ChevronRight, ChevronLeft } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { useTheme } from "../context/ThemeContext";
import "./Sidebar.css";

// `items` is the already role-filtered nav list from App.jsx (built off
// navConfig + the signed-in user's role). Sidebar no longer imports the
// full navConfig itself, so it can never render a tab the user can't
// actually open.
export default function Sidebar({ active, items, onSelect, open, onClose, onToggle, onLogout, onChangePassword }) {
  const { theme, toggleTheme } = useTheme();
  const isDark = theme === "dark";
  const navigate = useNavigate();

  const tabs = items || [];
  const navRef = useRef(null);
  const [edges, setEdges] = useState({ top: false, bottom: false });

  // Show the top/bottom fade only when there is more menu to scroll to.
  const updateEdges = () => {
    const el = navRef.current;
    if (!el) return;
    const top = el.scrollTop > 2;
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    setEdges((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
  };

  useEffect(() => {
    updateEdges();
    const el = navRef.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(updateEdges);
    observer.observe(el);
    return () => observer.disconnect();
  }, [tabs.length]);

  // Keep the active tab visible when it sits below the fold.
  useEffect(() => {
    const activeEl = navRef.current?.querySelector(".nav-item.active");
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const handleLogoutClick = async () => {
    const result = await Swal.fire({
      title: "Log out?",
      text: "You'll need to sign in again to access your account.",
      icon: "warning",
      showCancelButton: true,
      confirmButtonText: "Yes, log out",
      cancelButtonText: "Cancel",
      confirmButtonColor: "var(--accent)",
      cancelButtonColor: "var(--bg-surface-alt)",
      reverseButtons: true,
      focusCancel: true,
      customClass: { popup: "swal-vector-popup" },
    });

    if (result.isConfirmed) {
      onLogout?.();
    }
  };

  return (
    <>
      <div className={`nav-backdrop ${open ? "open" : ""}`} onClick={onClose} />

      <aside className={`sidebar ${open ? "open" : "collapsed"}`}>
        <div className="brand">
          <div className="brand-mark">
            <img src="/images/vector.png" alt="Vector Logo" className="logo-image" />
          </div>
          <div className="brand-text">
            <b className="brand-title">Production &amp; Sales</b>
            <span className="brand-tag">Console</span>
          </div>
        </div>

        <nav
          ref={navRef}
          onScroll={updateEdges}
          className={`nav-scroll${edges.top ? " fade-top" : ""}${edges.bottom ? " fade-bottom" : ""}`}
          aria-label="Primary navigation"
        >
        <ul className="nav-list">
          {tabs.map((t) => {
            const Icon = t.icon;
            return (
              <li key={t.id}>
                <button
                  className={`nav-item ${active === t.id ? "active" : ""}`}
                  onClick={() => {
                    onSelect?.(t.id);
                    navigate(t.path);
                  }}
                >
                  {Icon && <Icon size={16} />}
                  <span className="nav-label">{t.label}</span>
                </button>
              </li>
            );
          })}
        </ul>
        </nav>

        <div className="sidebar-bottom">
          <button
            type="button"
            className="collapse-toggle"
            onClick={onToggle}
            aria-label={open ? "Collapse sidebar" : "Expand sidebar"}
            title={open ? "Collapse sidebar" : "Expand sidebar"}
          >
            {open ? <ChevronLeft size={17} /> : <ChevronRight size={17} />}
          </button>

          <button type="button" className="change-password-btn" onClick={onChangePassword}>
            <KeyRound size={15} />
            <span>Change Password</span>
          </button>

          <button
            className="theme-toggle"
            onClick={toggleTheme}
            role="switch"
            aria-checked={isDark}
            aria-label="Toggle dark mode"
          >
            <span className="theme-toggle-option">
              <Sun size={14} />
              Light
            </span>
            <span className="theme-toggle-track">
              <span className={`theme-toggle-thumb ${isDark ? "is-dark" : ""}`} />
            </span>
            <span className="theme-toggle-option">
              <Moon size={14} />
              Dark
            </span>
          </button>

          <button type="button" className="logout-btn" onClick={handleLogoutClick}>
            <LogOut size={15} />
            Logout
          </button>
        </div>
      </aside>
    </>
  );
}
