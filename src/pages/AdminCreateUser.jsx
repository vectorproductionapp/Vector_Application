import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import Swal from "sweetalert2";
import {
  UserPlus,
  Mail,
  Lock,
  User as UserIcon,
  Users,
  Trash2,
  Pencil,
  X,
  ShieldOff,
} from "lucide-react";
import api from "../components/Api";
import FilterModal, { countActiveFilters, matchesFilters } from "../components/FilterModal";
import { useHeaderSearch } from "../context/HeaderSearch";
import ListPagination from "../components/ListPagination";
import { useAuth } from "../context/Auth";

import "./AdminCreateUser.css";

const ROLE_OPTIONS = [
  { value: "user", label: "User" },
  { value: "production_incharge", label: "Production In-charge" },
  { value: "coadmin", label: "Co-Admin" },
  { value: "admin", label: "Admin" },
];

const ROLE_BADGE = {
  user: "role-user",
  production_incharge: "role-production-incharge",
  coadmin: "role-coadmin",
  admin: "role-admin",
};
const USER_FILTER_FIELDS = [
  { key: "name", label: "Name" },
  { key: "email", label: "Email" },
  {
    key: "role",
    label: "Role",
    getValue: (user) => ROLE_OPTIONS.find((option) => option.value === user.role)?.label || user.role,
  },
];

const swalSuccess = (title, text) =>
  Swal.fire({
    icon: "success",
    title,
    text,
    timer: 1800,
    showConfirmButton: false,
    customClass: { popup: "swal-vector-popup" },
  });

const swalError = (title, text) =>
  Swal.fire({
    icon: "error",
    title,
    text,
    confirmButtonColor: "var(--accent)",
    customClass: { popup: "swal-vector-popup" },
  });

function MicrosoftMark() {
  return (
    <svg width="11" height="11" viewBox="0 0 21 21" aria-hidden="true">
      <rect x="1" y="1" width="9" height="9" fill="#f25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
      <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
      <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
    </svg>
  );
}

const formatLastLogin = (iso) => {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return "";
  return when.toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
};

// Company accounts sign in with Microsoft, so they are created without a password.
const SSO_DOMAINS = ["office-2000.com"];
const isCompanyEmail = (email) => SSO_DOMAINS.includes(String(email || "").trim().toLowerCase().split("@")[1] || "");

const swalConfirm = (title, text) =>
  Swal.fire({
    icon: "warning",
    title,
    text,
    showCancelButton: true,
    confirmButtonColor: "var(--accent)",
    cancelButtonColor: "var(--bg-surface-alt)",
    confirmButtonText: "Yes, delete",
    cancelButtonText: "Cancel",
    customClass: { popup: "swal-vector-popup" },
  });

function AdminCreateUser() {
  const { email: currentUserEmail } = useAuth();
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(false);
  const [showModal, setShowModal] = useState(false);
  // One entry per filterable field; a missing key means "All" for that field.
  const [rowFilters, setRowFilters] = useState({});
  // runs over every account, so the slice happens after filtering.
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const [form, setForm] = useState({ name: "", email: "", role: "user", authMethod: "" });
  const [submitting, setSubmitting] = useState(false);
  const [editingUser, setEditingUser] = useState(null);
  const [accountForm, setAccountForm] = useState({ role: "user" });
  const initialAccountFormRef = useRef({ role: "user" });
  const [savingAccount, setSavingAccount] = useState(false);

  const fetchUsers = useCallback(async () => {
    try {
      const res = await api.get("/admin/users");
      if (res.data.success) setUsers(res.data.users);
    } catch {
      /* silently fail  table just stays empty */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchUsers();
  }, [fetchUsers]);

  // A changed filter starts back at page 1 so the first matches are visible.
  useEffect(() => {
    setPage(1);
  }, [rowFilters]);

  const update = (field) => (e) =>
    setForm((f) => {
      const next = { ...f, [field]: e.target.value };
      // Microsoft sign-in works only for company emails.
      if (field === "email" && next.authMethod === "microsoft" && !isCompanyEmail(next.email)) next.authMethod = "";
      return next;
    });
  const setRole = (role) => setForm((f) => ({ ...f, role }));
  const setAuthMethod = (authMethod) => setForm((f) => ({ ...f, authMethod }));

  const resetForm = () => {
    setForm({ name: "", email: "", role: "user", authMethod: "" });
  };

  const openModal = () => {
    resetForm();
    setShowModal(true);
  };

  const closeModal = () => {
    if (!submitting) setShowModal(false);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!form.authMethod) {
      await swalError("Sign-in method", "Choose how this user signs in: Microsoft or Password.");
      return;
    }

    setSubmitting(true);

    try {
      // No password: a password user creates it at the first sign-in.
      const response = await api.post("/admin/create-user", {
        name: form.name,
        email: form.email,
        role: form.role,
        authMethod: form.authMethod,
      });

      if (response.data.success) {
        await swalSuccess("Account created", response.data.message);
        setShowModal(false);
        fetchUsers();
      } else {
        await swalError("Couldn't create account", response.data.message);
      }
    } catch (err) {
      await swalError(
        "Couldn't create account",
        err.response?.data?.message || "Something went wrong. Please try again."
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetMfa = async (user) => {
    const result = await swalConfirm(
      "Reset authenticator?",
      `${user.name || user.email} will scan a new QR code the next time they sign in. Use this when they lost or changed their phone.`
    );
    if (!result.isConfirmed) return;
    try {
      const res = await api.post(`/admin/users/${user.id}/reset-mfa`);
      await swalSuccess("Authenticator reset", res.data?.message || "");
      fetchUsers();
    } catch (err) {
      await swalError("Couldn't reset", err.response?.data?.message || "Something went wrong. Please try again.");
    }
  };

  const handleDelete = async (user) => {
    const result = await swalConfirm(
      "Delete user?",
      `This will permanently remove ${user.name || user.email}.`
    );
    if (!result.isConfirmed) return;

    try {
      const res = await api.delete(`/admin/users/${user.id}`);
      if (res.data.success) {
        await swalSuccess("Deleted", res.data.message);
        fetchUsers();
      } else {
        await swalError("Couldn't delete", res.data.message);
      }
    } catch (err) {
      await swalError(
        "Couldn't delete",
        err.response?.data?.message || "Something went wrong."
      );
    }
  };

  const openAccountEditor = (user) => {
    setEditingUser(user);
    const initialValues = { role: user.role || "user", authMethod: user.loginMethod || "password" };
    initialAccountFormRef.current = initialValues;
    setAccountForm(initialValues);
  };

  const requestCloseAccountEditor = async () => {
    if (savingAccount) return;
    if (JSON.stringify(accountForm) !== JSON.stringify(initialAccountFormRef.current)) {
      const result = await Swal.fire({
        title: "Discard unsaved changes?",
        text: "Your account changes will be lost unless you save them.",
        icon: "warning",
        showCancelButton: true,
        confirmButtonText: "Discard changes",
        cancelButtonText: "Keep editing",
        confirmButtonColor: "var(--accent)",
        cancelButtonColor: "var(--bg-surface-alt)",
        reverseButtons: true,
        focusCancel: true,
        customClass: { popup: "swal-vector-popup" },
      });
      if (!result.isConfirmed) return;
    }
    setEditingUser(null);
  };

  const saveAccount = async (event) => {
    event.preventDefault();
    setSavingAccount(true);
    try {
      const res = await api.patch(`/admin/users/${editingUser.id}/account`, {
        role: accountForm.role,
        authMethod: accountForm.authMethod,
      });
      if (!res.data.success) throw new Error(res.data.message);
      await swalSuccess("Account updated", `${editingUser.name || editingUser.email} has been updated.`);
      setEditingUser(null);
      fetchUsers();
    } catch (err) {
      await swalError("Update failed", err.response?.data?.message || err.message || "Please try again.");
    } finally {
      setSavingAccount(false);
    }
  };

  // Users are fetched in one unpaginated call, so filtering here covers the whole
  // list. The search text lives in the top header, next to the profile menu.
  const [query] = useHeaderSearch("users", "Search name, email or role...");

  const searchedUsers = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return users;
    return users.filter((user) =>
      [user.name, user.email, user.role].some((value) => String(value ?? "").toLowerCase().includes(q))
    );
  }, [users, query]);

  const filteredUsers = searchedUsers.filter((user) => matchesFilters(user, rowFilters, USER_FILTER_FIELDS));
  const totalCount = filteredUsers.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageUsers = filteredUsers.slice((safePage - 1) * pageSize, safePage * pageSize);

  return (
    <div className="acu-page">
      {/* ── Header bar ── */}
      <div className="acu-top">
        <div className="acu-top-left">
          <Users size={20} />
          <div>
            <h2>User Management</h2>
            <p>{users.length} account{users.length !== 1 && "s"} registered</p>
          </div>
        </div>
        <div className="acu-top-actions">
          <FilterModal rows={users} fields={USER_FILTER_FIELDS} value={rowFilters} onChange={setRowFilters} />
          <button className="acu-create-btn" onClick={openModal}>
            <UserPlus size={16} />
            Create User
          </button>
        </div>
      </div>

      {/* ── Users table ── */}
      <div className="acu-table-wrap">
        {loading ? (
          <div className="acu-loading">
            <div className="acu-spinner" />
            Loading users...
          </div>
        ) : filteredUsers.length === 0 ? (
          <div className="acu-empty">
            <Users size={36} />
            <p>
              {query.trim() || countActiveFilters(rowFilters) > 0
                ? `No users match "${query.trim()}".`
                : "No users found"}
            </p>
          </div>
        ) : (
          <table className="acu-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Email</th>
                <th>Role</th>
                <th>Auth via</th>
                <th className="acu-th-action"></th>
              </tr>
            </thead>
            <tbody>
              {pageUsers.map((u) => (
                <tr key={u.id}>
                  <td className="acu-td-name">
                    <div className="acu-user-identity">
                      <div className="acu-avatar">{(u.name || u.email || "?")[0].toUpperCase()}</div>
                      <span>{u.name || ""}</span>
                    </div>
                  </td>
                  <td className="acu-td-email">{u.email}</td>
                  <td>
                    <span className={`acu-role-badge ${ROLE_BADGE[u.role] || ""}`}>
                      {ROLE_OPTIONS.find((option) => option.value === u.role)?.label || u.role}
                    </span>
                  </td>
                  <td className="acu-td-signin">
                    {/* The sign-in method the admin chose for this user. */}
                    <span className={`acu-auth-via ${u.loginMethod === "microsoft" ? "ms" : "pw"}`}>
                      {u.loginMethod === "microsoft" ? <MicrosoftMark /> : <Lock size={12} />}{" "}
                      {u.loginMethod === "microsoft" ? "Microsoft SSO" : "Password"}
                    </span>
                    {u.lastLoginAt && (
                      <span className="acu-last-login">Last sign-in {formatLastLogin(u.lastLoginAt)}</span>
                    )}
                  </td>
                  <td className="acu-td-action">
                    {u.email?.toLowerCase() !== currentUserEmail?.toLowerCase() && (
                      <div className="acu-row-actions">
                        {u.mfaEnabled && (
                          <button className="acu-delete-btn" onClick={() => handleResetMfa(u)} title="Reset authenticator (lost or new phone)" aria-label={`Reset authenticator for ${u.name || u.email || "user"}`}><ShieldOff size={14} /></button>
                        )}
                        <button className="acu-delete-btn" onClick={() => openAccountEditor(u)} title="Edit role or sign-in method" aria-label={`Edit ${u.name || u.email || "user"}`}><Pencil size={14} /></button>
                        <button className="acu-delete-btn" onClick={() => handleDelete(u)} title="Delete user" aria-label={`Delete ${u.name || u.email || "user"}`}><Trash2 size={14} /></button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Outside the scrollable wrapper: the pager must stay put instead of
          scrolling away with the rows once the list outgrows the fixed height. */}
      {!loading && totalCount > 0 && (
        <ListPagination
          page={safePage}
          pageSize={pageSize}
          totalPages={totalPages}
          totalCount={totalCount}
          rowCount={pageUsers.length}
          onPageChange={setPage}
          onPageSizeChange={(next) => {
            setPageSize(next);
            setPage(1);
          }}
        />
      )}

      {/* ── Create user modal ── */}
      {showModal && createPortal(
        <div className="acu-overlay" onClick={closeModal}>
          <div className="acu-modal" onClick={(e) => e.stopPropagation()}>
            <div className="acu-modal-header">
              <div className="acu-modal-title">
                <UserPlus size={18} />
                Create Account
              </div>
              <button className="acu-modal-close" onClick={closeModal}>
                <X size={18} />
              </button>
            </div>

            <form className="acu-form" onSubmit={handleSubmit}>
              <div className="acu-field">
                <label>Full Name</label>
                <div className="acu-input-wrap">
                  <UserIcon size={16} className="acu-input-icon" />
                  <input
                    type="text"
                    placeholder="Jane Doe"
                    value={form.name}
                    onChange={update("name")}
                    required
                  />
                </div>
              </div>

              <div className="acu-field">
                <label>Email Address</label>
                <div className="acu-input-wrap">
                  <Mail size={16} className="acu-input-icon" />
                  <input
                    type="email"
                    placeholder="name@company.com"
                    value={form.email}
                    onChange={update("email")}
                    required
                  />
                </div>
              </div>

              <div className="acu-field">
                <label>Sign-in Method</label>
                <div className="acu-role-group" role="radiogroup" aria-label="Sign-in method">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={form.authMethod === "microsoft"}
                    className={`acu-role-pill acu-method-pill${form.authMethod === "microsoft" ? " active" : ""}`}
                    onClick={() => setAuthMethod("microsoft")}
                    disabled={!isCompanyEmail(form.email)}
                    title={isCompanyEmail(form.email) ? "" : `Only for @${SSO_DOMAINS[0]} emails`}
                  >
                    <MicrosoftMark /> Microsoft
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={form.authMethod === "password"}
                    className={`acu-role-pill acu-method-pill${form.authMethod === "password" ? " active" : ""}`}
                    onClick={() => setAuthMethod("password")}
                  >
                    <Lock size={13} /> Password
                  </button>
                </div>
                <p className="acu-hint acu-sso-hint">
                  {form.authMethod === "microsoft"
                    ? "Signs in with their Microsoft account, then the authenticator app."
                    : form.authMethod === "password"
                      ? "No password needed here. At their first sign-in the user creates their own password, then sets up the authenticator app."
                      : isCompanyEmail(form.email)
                        ? "Choose Microsoft or Password."
                        : `Microsoft is only for @${SSO_DOMAINS[0]} emails.`}
                </p>
              </div>

              <div className="acu-field">
                <label>Role</label>
                <div className="acu-role-group" role="radiogroup" aria-label="Role">
                  {ROLE_OPTIONS.map((r) => (
                    <button
                      type="button"
                      key={r.value}
                      role="radio"
                      aria-checked={form.role === r.value}
                      className={`acu-role-pill${form.role === r.value ? " active" : ""}`}
                      onClick={() => setRole(r.value)}
                    >
                      {r.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="acu-modal-actions">
                <button type="button" className="acu-cancel-btn" onClick={closeModal}>
                  Cancel
                </button>
                <button type="submit" className="acu-submit" disabled={submitting}>
                  {submitting ? "Creating..." : "Register User"}
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}

      {editingUser && createPortal(
        <div className="acu-overlay" onClick={requestCloseAccountEditor}>
          <div className="acu-modal" onClick={(event) => event.stopPropagation()}>
            <div className="acu-modal-header"><div className="acu-modal-title"><Pencil size={18} /> Edit Account</div><button className="acu-modal-close" onClick={requestCloseAccountEditor}><X size={18} /></button></div>
            <form className="acu-form" onSubmit={saveAccount}>
              <p className="acu-hint">Updating the account of {editingUser.name || editingUser.email}.</p>
              <div className="acu-field"><label>Role</label><select value={accountForm.role} onChange={(event) => setAccountForm((form) => ({ ...form, role: event.target.value }))}>{ROLE_OPTIONS.map((option) => <option value={option.value} key={option.value}>{option.label}</option>)}</select></div>
              <div className="acu-field">
                <label>Sign-in Method</label>
                <div className="acu-role-group" role="radiogroup" aria-label="Sign-in method">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={accountForm.authMethod === "microsoft"}
                    className={`acu-role-pill acu-method-pill${accountForm.authMethod === "microsoft" ? " active" : ""}`}
                    onClick={() => setAccountForm((form) => ({ ...form, authMethod: "microsoft" }))}
                    disabled={!isCompanyEmail(editingUser.email)}
                    title={isCompanyEmail(editingUser.email) ? "" : `Only for @${SSO_DOMAINS[0]} emails`}
                  >
                    <MicrosoftMark /> Microsoft
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={accountForm.authMethod === "password"}
                    className={`acu-role-pill acu-method-pill${accountForm.authMethod === "password" ? " active" : ""}`}
                    onClick={() => setAccountForm((form) => ({ ...form, authMethod: "password" }))}
                  >
                    <Lock size={13} /> Password
                  </button>
                </div>
                {accountForm.authMethod !== initialAccountFormRef.current.authMethod && (
                  <p className="acu-hint acu-sso-hint">
                    {accountForm.authMethod === "microsoft"
                      ? "From the next sign-in this user signs in with Microsoft. Their old password is removed."
                      : "At the next sign-in this user creates a new password. The authenticator app stays the same."}
                  </p>
                )}
              </div>
              <div className="acu-modal-actions"><button type="button" className="acu-cancel-btn" onClick={requestCloseAccountEditor}>Cancel</button><button type="submit" className="acu-submit" disabled={savingAccount}>{savingAccount ? "Saving..." : "Save Changes"}</button></div>
            </form>
          </div>
        </div>, document.body
      )}
    </div>
  );
}

export default AdminCreateUser;
