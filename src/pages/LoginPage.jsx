import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import axios from "axios";
import Swal from "sweetalert2";

import { Mail, Lock, Eye, EyeOff, ShieldCheck, ArrowLeft, Copy, Loader2, Check, KeyRound } from "lucide-react";

import { useAuth } from "../context/Auth";

import "./AdminLogin.css";

const API_BASE_URL = process.env.REACT_APP_API_BASE_URL || "";
const DEFAULT_SSO_DOMAINS = ["office-2000.com"];

// ---- Themed SweetAlert2 helpers (brand colors, consistent with the rest of the app) ----
const swalSuccess = (title, text) =>
  Swal.fire({
    icon: "success",
    title,
    text,
    timer: 1500,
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

const MICROSOFT_NOTE = "This email is linked to Microsoft. Please use Sign in with Microsoft.";
const NOT_FOUND_NOTE = "Email not found. You don't have access here - contact your administrator.";

const messageOf = (err, fallback) => err?.response?.data?.message || fallback;

// Six boxes for the authenticator code: typing moves to the next box,
// Backspace goes back, and a pasted code fills every box.
function CodeBoxes({ value, onChange, onComplete, disabled, inputRef }) {
  const boxes = useRef([]);
  const digits = Array.from({ length: 6 }, (_, i) => value[i] || "");

  const setDigits = (next, focusIndex) => {
    const joined = next.join("").slice(0, 6);
    onChange(joined);
    if (focusIndex !== undefined) boxes.current[Math.min(focusIndex, 5)]?.focus();
    if (joined.length === 6 && next.every(Boolean)) onComplete?.(joined);
  };

  const handleChange = (index, raw) => {
    const typed = raw.replace(/\D/g, "");
    if (!typed) return;
    const next = [...digits];
    typed.split("").forEach((digit, offset) => {
      if (index + offset < 6) next[index + offset] = digit;
    });
    setDigits(next, index + typed.length);
  };

  const handleKeyDown = (index, event) => {
    if (event.key === "Backspace") {
      event.preventDefault();
      const next = [...digits];
      if (next[index]) {
        next[index] = "";
        setDigits(next, index);
      } else if (index > 0) {
        next[index - 1] = "";
        setDigits(next, index - 1);
      }
    } else if (event.key === "ArrowLeft" && index > 0) {
      boxes.current[index - 1]?.focus();
    } else if (event.key === "ArrowRight" && index < 5) {
      boxes.current[index + 1]?.focus();
    }
  };

  const handlePaste = (event) => {
    const pasted = event.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
    if (!pasted) return;
    event.preventDefault();
    const next = Array.from({ length: 6 }, (_, i) => pasted[i] || "");
    setDigits(next, pasted.length);
  };

  return (
    <div className="mfa-code-boxes" onPaste={handlePaste}>
      {digits.map((digit, index) => (
        <input
          key={index}
          ref={(node) => {
            boxes.current[index] = node;
            if (index === 0 && inputRef) inputRef.current = node;
          }}
          className={`mfa-code-box${digit ? " filled" : ""}${index === 2 ? " gap-after" : ""}`}
          type="text"
          inputMode="numeric"
          autoComplete={index === 0 ? "one-time-code" : "off"}
          maxLength={6}
          value={digit}
          onChange={(event) => handleChange(index, event.target.value)}
          onKeyDown={(event) => handleKeyDown(index, event)}
          onFocus={(event) => event.target.select()}
          disabled={disabled}
          aria-label={`Digit ${index + 1} of 6`}
        />
      ))}
    </div>
  );
}

function MicrosoftLogo() {
  return (
    <svg width="18" height="18" viewBox="0 0 21 21" aria-hidden="true">
      <rect x="1" y="1" width="9" height="9" fill="#f25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
      <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
      <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
    </svg>
  );
}

// Sign-in has two steps:
//   1. company accounts (@office-2000.com) -> Microsoft; everyone else -> password
//   2. the 6-digit code from an authenticator app (first time: scan a QR code)
function LoginPage() {
  const navigate = useNavigate();
  const { login } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  const [config, setConfig] = useState({ ssoDomains: DEFAULT_SSO_DOMAINS, microsoftEnabled: true });
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  // Email first: "email" shows only the email field; after Continue the
  // database decides the next screen - "password" or "create_password".
  const [stage, setStage] = useState("email");
  // Message under the email field: tone "error" (not found) or "info" (use Microsoft).
  const [emailNote, setEmailNote] = useState({ text: "", tone: "" });
  const [submitting, setSubmitting] = useState(false);

  // Step 2
  const [challenge, setChallenge] = useState(null); // { token, email, name, setupRequired, method }
  const [setup, setSetup] = useState(null); // { qr, manualKey, issuer, account }
  const [setupLoading, setSetupLoading] = useState(false);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState("");
  const codeRef = useRef(null);
  const [showKey, setShowKey] = useState(false);
  const [keyCopied, setKeyCopied] = useState(false);
  const exchangedRef = useRef(false);
  // True only while the database has no admin: then the first admin is set up at /register.
  const [firstAdminSetup, setFirstAdminSetup] = useState(false);

  useEffect(() => {
    axios
      .get(`${API_BASE_URL}/admin/bootstrap-status`)
      .then((res) => setFirstAdminSetup(Boolean(res.data?.setup_required)))
      .catch(() => {});
  }, []);

  useEffect(() => {
    axios
      .get(`${API_BASE_URL}/auth/config`)
      .then((res) => {
        if (res.data?.success) {
          setConfig({
            ssoDomains: res.data.ssoDomains?.length ? res.data.ssoDomains : DEFAULT_SSO_DOMAINS,
            microsoftEnabled: Boolean(res.data.microsoftEnabled),
          });
        }
      })
      .catch(() => {});
  }, []);

  const finishSignIn = useCallback(
    async (data, signedInEmail) => {
      login({
        token: data.token,
        role: data.role || "user",
        name: data.name,
        email: data.email || signedInEmail,
        userId: data.userId,
      });
      await swalSuccess("Welcome", `Hello ${data.name || ""}`.trim());
      navigate("/dashboard");
    },
    [login, navigate]
  );

  // Step 1 succeeded: either the session itself (step 2 switched off) or a challenge.
  const handleFirstStep = useCallback(
    async (data, signedInEmail) => {
      if (data.token) {
        await finishSignIn(data, signedInEmail);
        return;
      }
      if (data.mfaRequired && data.challengeToken) {
        setChallenge({
          token: data.challengeToken,
          email: data.email || signedInEmail,
          name: data.name || "",
          setupRequired: Boolean(data.mfaSetupRequired),
          method: data.method,
        });
        setCode("");
        setCodeError("");
        setSetup(null);
        return;
      }
      await swalError("Login Failed", data.message || "Unable to login. Please try again.");
    },
    [finishSignIn]
  );

  // Back from Microsoft: `?sso=<one-time code>` or `?error=<message>`.
  useEffect(() => {
    const ssoCode = searchParams.get("sso");
    const error = searchParams.get("error");
    if (!ssoCode && !error) return;
    setSearchParams({}, { replace: true });
    if (error) {
      swalError("Microsoft sign-in", error);
      return;
    }
    if (exchangedRef.current) return;
    exchangedRef.current = true;
    setSubmitting(true);
    axios
      .post(`${API_BASE_URL}/auth/microsoft/exchange`, { code: ssoCode })
      .then((res) => handleFirstStep(res.data, res.data?.email || ""))
      .catch((err) => swalError("Microsoft sign-in", messageOf(err, "Please sign in again.")))
      .finally(() => setSubmitting(false));
  }, [searchParams, setSearchParams, handleFirstStep]);

  // First sign-in with an authenticator: fetch the QR code to scan.
  useEffect(() => {
    if (!challenge?.setupRequired || setup) return;
    let cancelled = false;
    setSetupLoading(true);
    axios
      .post(`${API_BASE_URL}/auth/mfa/setup`, {}, { headers: { Authorization: `Bearer ${challenge.token}` } })
      .then((res) => {
        if (cancelled) return;
        if (res.data?.alreadySetup) setChallenge((prev) => ({ ...prev, setupRequired: false }));
        else setSetup(res.data);
      })
      .catch((err) => !cancelled && setCodeError(messageOf(err, "Could not load the QR code. Sign in again.")))
      .finally(() => !cancelled && setSetupLoading(false));
    return () => {
      cancelled = true;
    };
  }, [challenge, setup]);

  useEffect(() => {
    if (challenge && (!challenge.setupRequired || setup)) codeRef.current?.focus();
  }, [challenge, setup]);

  const normalisedEmail = email.trim().toLowerCase();
  const creatingPassword = stage === "create_password";

  const startMicrosoft = (hintEmail = "") => {
    const hint = hintEmail ? `?email=${encodeURIComponent(hintEmail)}` : "";
    window.location.href = `${API_BASE_URL}/auth/microsoft/start${hint}`;
  };

  const goToMicrosoft = async (hintEmail = "") => {
    if (!config.microsoftEnabled) {
      await swalError("Microsoft sign-in", "Microsoft sign-in is not set up yet. Contact your administrator.");
      return;
    }
    setSubmitting(true);
    startMicrosoft(hintEmail);
  };

  const handleMicrosoftClick = () => goToMicrosoft();

  const changeEmail = () => {
    setStage("email");
    setPassword("");
    setConfirmPassword("");
    setEmailNote({ text: "", tone: "" });
  };

  // Screen 1: only the email. Continue looks it up in the database.
  const handleContinue = async (e) => {
    e.preventDefault();
    setEmailNote({ text: "", tone: "" });
    setSubmitting(true);
    try {
      const res = await axios.post(`${API_BASE_URL}/login/check-email`, { email: normalisedEmail });
      const status = res.data?.status;
      if (status === "microsoft") {
        setEmailNote({ text: MICROSOFT_NOTE, tone: "info" });
        return;
      }
      if (status === "not_found" || !status) {
        setEmailNote({ text: res.data?.message || NOT_FOUND_NOTE, tone: "error" });
        return;
      }
      setPassword("");
      setConfirmPassword("");
      setStage(status === "create_password" ? "create_password" : "password");
    } catch (err) {
      setEmailNote({ text: messageOf(err, "Could not check this email. Please try again."), tone: "error" });
    } finally {
      setSubmitting(false);
    }
  };

  // Screen 2a: password. Screen 2b: create + confirm password (first sign-in).
  const handleSubmit = async (e) => {
    e.preventDefault();
    if (creatingPassword) {
      if (password.length < 8) {
        await swalError("Create password", "Password must be at least 8 characters.");
        return;
      }
      if (password !== confirmPassword) {
        await swalError("Create password", "Passwords do not match.");
        return;
      }
      setSubmitting(true);
      try {
        const response = await axios.post(`${API_BASE_URL}/login/set-password`, {
          email: normalisedEmail,
          password,
          confirmPassword,
        });
        setConfirmPassword("");
        await handleFirstStep(response.data, normalisedEmail);
      } catch (err) {
        if (err.response?.data?.code === "password_exists") {
          setStage("password");
          setPassword("");
          setConfirmPassword("");
        }
        await swalError("Create password", messageOf(err, "Could not save your password. Please try again."));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    setSubmitting(true);
    try {
      const response = await axios.post(`${API_BASE_URL}/login`, { email: normalisedEmail, password });
      await handleFirstStep(response.data, normalisedEmail);
    } catch (err) {
      const code = err.response?.data?.code;
      if (code === "sso_required") {
        changeEmail();
        setEmailNote({ text: MICROSOFT_NOTE, tone: "info" });
        return;
      }
      if (code === "password_setup_required") {
        setStage("create_password");
        setPassword("");
        return;
      }
      await swalError("Login Failed", messageOf(err, "Unable to login. Please try again."));
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerify = async (e, typedCode) => {
    e?.preventDefault();
    if (submitting) return;
    const digits = (typedCode ?? code).replace(/\D/g, "");
    if (digits.length !== 6) {
      setCodeError("Enter the 6-digit code from your authenticator app.");
      return;
    }
    setSubmitting(true);
    setCodeError("");
    try {
      const res = await axios.post(
        `${API_BASE_URL}/auth/mfa/verify`,
        { code: digits },
        { headers: { Authorization: `Bearer ${challenge.token}` } }
      );
      await finishSignIn(res.data, challenge.email);
    } catch (err) {
      const errorCode = err.response?.data?.code;
      if (errorCode === "challenge_expired" || errorCode === "challenge_invalid") {
        await swalError("Sign in again", messageOf(err, "Please sign in again."));
        backToStart();
        return;
      }
      setCodeError(messageOf(err, "The code could not be checked. Try again."));
      setCode("");
      codeRef.current?.focus();
    } finally {
      setSubmitting(false);
    }
  };

  const backToStart = () => {
    setStage("email");
    setChallenge(null);
    setSetup(null);
    setShowKey(false);
    setKeyCopied(false);
    setCode("");
    setCodeError("");
    setPassword("");
  };

  const copyKey = async () => {
    try {
      await navigator.clipboard.writeText(setup.manualKey.replace(/\s/g, ""));
      setKeyCopied(true);
      window.setTimeout(() => setKeyCopied(false), 1800);
    } catch {
      /* the key stays visible to type in */
    }
  };

  // ---------------- Step 2: authenticator app ----------------
  if (challenge) {
    const needsQr = challenge.setupRequired;
    const qrReady = !needsQr || Boolean(setup);

    const codeForm = (
      <form className="mfa-code-form" onSubmit={handleVerify}>
        <label className="mfa-code-label">{needsQr ? "Enter the 6-digit code from the app" : "Authentication code"}</label>
        <CodeBoxes
          value={code}
          onChange={(next) => {
            setCode(next);
            setCodeError("");
          }}
          onComplete={(full) => handleVerify(null, full)}
          disabled={submitting || !qrReady}
          inputRef={codeRef}
        />
        <p className={`mfa-code-hint${codeError ? " error" : ""}`} role={codeError ? "alert" : undefined}>
          {codeError || "The code changes every 30 seconds."}
        </p>
        <button type="submit" className="admin-login-button mfa-submit" disabled={submitting || !qrReady || code.length !== 6}>
          {submitting ? <><Loader2 size={16} className="spin" /> Verifying...</> : needsQr ? "Verify and sign in" : "Verify"}
        </button>
      </form>
    );

    return (
      <main className="admin-login-page mfa-page">
        <div className="admin-bg-grid" />
        <div className="admin-bg-glow glow1" />
        <div className="admin-bg-glow glow2" />

        <section className={`admin-login-card mfa-card${needsQr ? " mfa-card-setup" : ""}`}>
          <header className="mfa-header">
            <span className="mfa-badge"><ShieldCheck size={22} /></span>
            <div>
              <span className="mfa-kicker">
                Step 2 of 2 · {challenge.method === "microsoft" ? "Signed in with Microsoft" : "Password verified"}
              </span>
              <h1>{needsQr ? "Set up two-step verification" : "Two-step verification"}</h1>
              <p>
                {needsQr
                  ? "Link an authenticator app to keep your account secure. You only do this once."
                  : "Open your authenticator app and enter the current code for"}
                {" "}<span className="mfa-account-pill">{challenge.email}</span>
              </p>
            </div>
          </header>

          {needsQr ? (
            <div className="mfa-setup-grid">
              <div className="mfa-qr-panel">
                <div className="mfa-qr">
                  {setupLoading || !setup ? (
                    <span className="mfa-qr-loading"><Loader2 size={22} className="spin" /></span>
                  ) : (
                    <img src={setup.qr} alt="QR code to scan with your authenticator app" />
                  )}
                </div>
                {setup?.manualKey && (
                  showKey ? (
                    <div className="mfa-key">
                      <span className="mfa-key-label"><KeyRound size={13} /> Setup key</span>
                      <code>{setup.manualKey}</code>
                      <button type="button" className="mfa-key-copy" onClick={copyKey}>
                        {keyCopied ? <><Check size={13} /> Copied</> : <><Copy size={13} /> Copy key</>}
                      </button>
                    </div>
                  ) : (
                    <button type="button" className="mfa-key-toggle" onClick={() => setShowKey(true)}>
                      Can't scan? Show setup key
                    </button>
                  )
                )}
              </div>

              <div className="mfa-setup-main">
                <ol className="mfa-step-list">
                  <li>
                    <span className="mfa-step-num">1</span>
                    <div><b>Install an authenticator app</b><span>Microsoft Authenticator or Google Authenticator</span></div>
                  </li>
                  <li>
                    <span className="mfa-step-num">2</span>
                    <div><b>Scan the QR code</b><span>In the app, tap + (Add account) and scan</span></div>
                  </li>
                  <li>
                    <span className="mfa-step-num">3</span>
                    <div><b>Enter the code</b><span>Type the 6-digit code the app shows</span></div>
                  </li>
                </ol>
                {codeForm}
              </div>
            </div>
          ) : (
            codeForm
          )}

          <footer className="mfa-footer">
            <button type="button" className="mfa-back-link" onClick={backToStart}>
              <ArrowLeft size={14} /> Use a different account
            </button>
            {!needsQr && <span>Lost your phone? Ask an administrator to reset your authenticator.</span>}
          </footer>
        </section>
      </main>
    );
  }

  // ---------------- Step 1: Microsoft or password ----------------
  return (
    <main className="admin-login-page">
      <div className="admin-bg-grid" />
      <div className="admin-bg-glow glow1" />
      <div className="admin-bg-glow glow2" />

      <section className="admin-login-card common-login-card">
        <img className="common-login-logo" src="/images/vector-pdf.png" alt="Vector" />

        <div className="admin-login-header">
          <h1>Welcome</h1>
        </div>

        {stage === "email" ? (
          <form className="admin-login-form" onSubmit={handleContinue}>
            <div className="admin-field">
              <label>Email Address</label>
              <div className="admin-input-wrap">
                <Mail size={17} className="admin-input-icon" />
                <input
                  type="email"
                  placeholder="name@company.com"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setEmailNote({ text: "", tone: "" });
                  }}
                  required
                  autoFocus
                />
              </div>
              {emailNote.text && <span className={`login-email-note ${emailNote.tone}`}>{emailNote.text}</span>}
            </div>

            <button type="submit" className="admin-login-button" disabled={submitting}>
              {submitting ? "Checking..." : "Continue"}
            </button>
          </form>
        ) : (
          <form className="admin-login-form" onSubmit={handleSubmit}>
            <div className="login-email-chip">
              <Mail size={15} />
              <span>{normalisedEmail}</span>
              <button type="button" onClick={changeEmail}>Change</button>
            </div>

            {creatingPassword && (
              <span className="login-email-note">Welcome! This is your first sign-in. Create your password to continue.</span>
            )}

            <div className="admin-field">
              <label>{creatingPassword ? "Create Password" : "Password"}</label>
              <div className="admin-input-wrap">
                <Lock size={17} className="admin-input-icon" />
                <input
                  type={showPassword ? "text" : "password"}
                  placeholder={creatingPassword ? "At least 8 characters" : "Enter password"}
                  autoComplete={creatingPassword ? "new-password" : "current-password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  minLength={creatingPassword ? 8 : undefined}
                  required
                  autoFocus
                />
                <button
                  type="button"
                  className="admin-password-toggle"
                  onClick={() => setShowPassword(!showPassword)}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                >
                  {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
              </div>
            </div>

            {creatingPassword ? (
              <div className="admin-field">
                <label>Confirm Password</label>
                <div className="admin-input-wrap">
                  <Lock size={17} className="admin-input-icon" />
                  <input
                    type={showPassword ? "text" : "password"}
                    placeholder="Re-enter password"
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    minLength={8}
                    required
                  />
                </div>
                {confirmPassword && password !== confirmPassword && (
                  <span className="login-email-note error">Passwords do not match.</span>
                )}
              </div>
            ) : (
              <div className="common-login-actions">
                <Link to="/forgot-password" className="common-login-link">
                  Forgot Password?
                </Link>
              </div>
            )}

            <button type="submit" className="admin-login-button" disabled={submitting}>
              {submitting
                ? creatingPassword ? "Saving..." : "Signing In..."
                : creatingPassword ? "Create Password & Continue" : "Sign In"}
            </button>
          </form>
        )}

        {/* Company accounts (@office-2000.com) sign in with Microsoft. */}
        <div className="ms-divider"><span>or</span></div>
        <button
          type="button"
          className="ms-login-button"
          onClick={handleMicrosoftClick}
          disabled={submitting}
        >
          <MicrosoftLogo />
          <span>Sign in with Microsoft</span>
        </button>

        {firstAdminSetup && (
          <p className="first-admin-note">
            No admin account yet. <Link to="/register">Set up first admin</Link>
          </p>
        )}
      </section>
    </main>
  );
}

export default LoginPage;
