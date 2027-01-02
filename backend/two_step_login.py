"""Two-step sign-in.

Step 1 - who you are:
    * company accounts (emails on an SSO domain, e.g. @office-2000.com) sign in
      with Microsoft (Entra ID, the company tenant only);
    * every other account signs in with its email and password (/login).
  Step 1 never returns a session.  It returns a short-lived *challenge token*
  that is good for step 2 only.

Step 2 - authenticator app:
    * first sign-in: the user scans a QR code with Microsoft / Google
      Authenticator (or any TOTP app) and types the 6-digit code to confirm;
    * later sign-ins: the user types the current 6-digit code.
  A correct code returns the normal session token (auth_utils.generate_token).

Environment (backend/.env or the Cloud Run service):
    AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET
                         (fall back to MICROSOFT_TENANT_ID / _CLIENT_ID /
                         _CLIENT_SECRET, the mail app's values)
    AZURE_REDIRECT_URI   the callback registered on the Azure app, e.g.
                         https://<backend or site>/api/auth/microsoft/callback
    SSO_DOMAINS          comma separated, default "office-2000.com"
    APP_FRONTEND_URL     where the browser returns after Microsoft sign-in
    MFA_REQUIRED         "on" (default) / "off" - emergency switch for step 2
    MFA_ENCRYPTION_KEY   optional; authenticator secrets are encrypted with a
                         key derived from it (falls back to JWT_SECRET)
    MFA_ISSUER           name shown in the authenticator app, default "Vector"
"""

import base64
import datetime
import hashlib
import hmac
import io
import logging
import os
import secrets
import struct
import time
import urllib.parse

import jwt
import requests
from flask import Blueprint, jsonify, redirect, request

from auth_utils import JWT_ALGORITHM, JWT_SECRET, generate_token
from firebase_config import db, user_document_for_email, users_collection

log = logging.getLogger("vector.two_step_login")

two_step_bp = Blueprint("two_step_login", __name__)

states_collection = db.collection("auth_login_states")
codes_collection = db.collection("auth_login_codes")

CHALLENGE_AUDIENCE = "vector-mfa-challenge"
CHALLENGE_TYPE = "mfa_challenge"
CHALLENGE_MINUTES = 10
STATE_SECONDS = 600          # Microsoft sign-in must finish within 10 minutes
CODE_SECONDS = 120           # the one-time code handed back to the browser
TOTP_PERIOD = 30
TOTP_DIGITS = 6
TOTP_WINDOW = 1              # accept one step of clock drift either way
MAX_FAILURES = 5
LOCK_MINUTES = 15
HTTP_TIMEOUT = 15


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

def _env(name, default=""):
    return str(os.getenv(name, default) or "").strip()


def sso_domains():
    raw = _env("SSO_DOMAINS", "office-2000.com")
    return tuple(d.strip().lower().lstrip("@") for d in raw.split(",") if d.strip())


def is_sso_email(email):
    email = str(email or "").strip().lower()
    return "@" in email and email.rsplit("@", 1)[1] in sso_domains()


AUTH_METHODS = ("microsoft", "password")


def auth_method_of(email, user_data=None):
    """How this account signs in: "microsoft" or "password".

    The admin picks it when creating the user. Microsoft works only for the
    company domain (our Azure tenant), so any other email is always password.
    Older accounts with no choice stored follow the domain.
    """
    if not is_sso_email(email):
        return "password"
    if user_data is None:
        doc = user_document_for_email(email)
        user_data = (doc.to_dict() or {}) if doc else {}
    return "password" if str(user_data.get("authMethod") or "").lower() == "password" else "microsoft"


def uses_microsoft(email, user_data=None):
    return auth_method_of(email, user_data) == "microsoft"


def mfa_required():
    return _env("MFA_REQUIRED", "on").lower() not in {"0", "off", "false", "no"}


def microsoft_config():
    # AZURE_* is the sign-in app; without it the mail app's MICROSOFT_* values
    # are used (the same app registration can serve both once the redirect URI
    # is added to it).
    return {
        "tenant": _env("AZURE_TENANT_ID") or _env("MICROSOFT_TENANT_ID"),
        "client_id": _env("AZURE_CLIENT_ID") or _env("MICROSOFT_CLIENT_ID"),
        "client_secret": _env("AZURE_CLIENT_SECRET") or _env("MICROSOFT_CLIENT_SECRET"),
        "redirect_uri": _env("AZURE_REDIRECT_URI"),
    }


def microsoft_enabled():
    return all(microsoft_config().values())


def _frontend_url():
    return _env("APP_FRONTEND_URL", "http://localhost:3000").rstrip("/")


def _now():
    return datetime.datetime.now(datetime.timezone.utc)


# ---------------------------------------------------------------------------
# TOTP (RFC 6238, the scheme every authenticator app uses)
# ---------------------------------------------------------------------------

def new_totp_secret():
    return base64.b32encode(secrets.token_bytes(20)).decode("ascii").rstrip("=")


def _hotp(secret, counter):
    key = base64.b32decode(secret + "=" * (-len(secret) % 8), casefold=True)
    digest = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    value = struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF
    return str(value % (10 ** TOTP_DIGITS)).zfill(TOTP_DIGITS)


def totp_code(secret, at=None):
    return _hotp(secret, int((at if at is not None else time.time()) // TOTP_PERIOD))


def verify_totp(secret, code, last_step=None, at=None):
    """The time step the code belongs to, or None.

    A step at or before `last_step` is refused, so one code cannot be used twice.
    """
    code = "".join(ch for ch in str(code or "") if ch.isdigit())
    if len(code) != TOTP_DIGITS or not secret:
        return None
    step = int((at if at is not None else time.time()) // TOTP_PERIOD)
    for candidate in range(step - TOTP_WINDOW, step + TOTP_WINDOW + 1):
        if last_step is not None and candidate <= int(last_step):
            continue
        if hmac.compare_digest(_hotp(secret, candidate), code):
            return candidate
    return None


def provisioning_uri(secret, email):
    issuer = _env("MFA_ISSUER", "Vector")
    label = urllib.parse.quote(f"{issuer}:{email}")
    query = urllib.parse.urlencode({
        "secret": secret, "issuer": issuer, "algorithm": "SHA1",
        "digits": TOTP_DIGITS, "period": TOTP_PERIOD,
    })
    return f"otpauth://totp/{label}?{query}"


def qr_svg_data_uri(text):
    import qrcode
    import qrcode.image.svg

    image = qrcode.make(text, image_factory=qrcode.image.svg.SvgPathImage, box_size=10, border=2)
    buffer = io.BytesIO()
    image.save(buffer)
    return "data:image/svg+xml;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")


# ---------------------------------------------------------------------------
# Secret storage (encrypted at rest)
# ---------------------------------------------------------------------------

def _fernet():
    from cryptography.fernet import Fernet

    source = _env("MFA_ENCRYPTION_KEY") or JWT_SECRET
    key = base64.urlsafe_b64encode(hashlib.sha256(f"vector-mfa:{source}".encode("utf-8")).digest())
    return Fernet(key)


def encrypt_secret(secret):
    return _fernet().encrypt(secret.encode("utf-8")).decode("ascii")


def decrypt_secret(token):
    if not token:
        return ""
    try:
        return _fernet().decrypt(str(token).encode("ascii")).decode("utf-8")
    except Exception:
        log.warning("an authenticator secret could not be decrypted (key changed?)")
        return ""


# ---------------------------------------------------------------------------
# Challenge token (between step 1 and step 2)
# ---------------------------------------------------------------------------

def issue_challenge(user_id, email, method):
    now = _now()
    payload = {
        "typ": CHALLENGE_TYPE,
        "aud": CHALLENGE_AUDIENCE,
        "sub": user_id,
        "email": email,
        "method": method,
        "iat": now,
        "exp": now + datetime.timedelta(minutes=CHALLENGE_MINUTES),
        "jti": secrets.token_urlsafe(12),
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)


def read_challenge(token):
    payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM], audience=CHALLENGE_AUDIENCE)
    if payload.get("typ") != CHALLENGE_TYPE:
        raise jwt.InvalidTokenError("not a sign-in challenge")
    return payload


def _session_response(user_id, user, email, message="Login Successful"):
    role = user.get("role", "user")
    return {
        "success": True,
        "message": message,
        "name": user.get("name", ""),
        "email": email,
        "userId": user_id,
        "role": role,
        "token": generate_token(user_id, email, role, user.get("name", "")),
    }


def second_step_response(user_doc, email, method):
    """What step 1 returns once the user is known: the step-2 challenge.

    With MFA_REQUIRED=off this is the session itself (the old behaviour).
    """
    user = user_doc.to_dict() or {}
    if not mfa_required():
        try:
            users_collection.document(user_doc.id).update({"lastLoginAt": _now(), "lastLoginMethod": method})
        except Exception:
            log.warning("could not record the sign-in time", exc_info=True)
        return _session_response(user_doc.id, user, email)
    return {
        "success": True,
        "mfaRequired": True,
        "mfaSetupRequired": not (user.get("mfaEnabled") and user.get("mfaSecret")),
        "challengeToken": issue_challenge(user_doc.id, email, method),
        "email": email,
        "name": user.get("name", ""),
        "method": method,
        "message": "Enter the code from your authenticator app",
    }


def _challenge_from_request():
    header = request.headers.get("Authorization", "")
    token = header.split(" ", 1)[1] if header.startswith("Bearer ") else ""
    if not token:
        token = str((request.get_json(silent=True) or {}).get("challengeToken") or "")
    if not token:
        raise jwt.InvalidTokenError("missing")
    return read_challenge(token)


def _challenge_error(exc):
    if isinstance(exc, jwt.ExpiredSignatureError):
        return jsonify({"success": False, "code": "challenge_expired",
                        "message": "The sign-in took too long. Please sign in again."}), 401
    return jsonify({"success": False, "code": "challenge_invalid",
                    "message": "Please sign in again."}), 401


def _load_user(challenge):
    doc = users_collection.document(str(challenge.get("sub") or "")).get()
    if not doc.exists:
        return None
    data = doc.to_dict() or {}
    if str(data.get("email") or "").strip().lower() != str(challenge.get("email") or "").strip().lower():
        return None
    return doc


# ---------------------------------------------------------------------------
# Routes: login page configuration
# ---------------------------------------------------------------------------

@two_step_bp.route("/auth/config", methods=["GET"])
def auth_config():
    """What the login page needs to choose the right first step."""
    return jsonify({
        "success": True,
        "ssoDomains": list(sso_domains()),
        "microsoftEnabled": microsoft_enabled(),
        "mfaRequired": mfa_required(),
    }), 200


# ---------------------------------------------------------------------------
# Routes: step 1 with Microsoft
# ---------------------------------------------------------------------------

def _login_error_redirect(message):
    # 303: after Microsoft's form POST the browser must GET the login page.
    return redirect(f"{_frontend_url()}/login?" + urllib.parse.urlencode({"error": message}), code=303)


@two_step_bp.route("/auth/microsoft/start", methods=["GET"])
def microsoft_start():
    if not microsoft_enabled():
        return _login_error_redirect("Microsoft sign-in is not set up yet. Contact your administrator.")
    config = microsoft_config()
    state = secrets.token_urlsafe(32)
    nonce = secrets.token_urlsafe(24)
    states_collection.document(state).set({
        "nonce": nonce,
        "expiresAt": _now() + datetime.timedelta(seconds=STATE_SECONDS),
    })
    params = {
        "client_id": config["client_id"],
        "response_type": "code",
        "redirect_uri": config["redirect_uri"],
        # The code comes back in a POST body, never in a URL, so it cannot end
        # up in server logs or the browser history.
        "response_mode": "form_post",
        "scope": "openid profile email",
        "state": state,
        "nonce": nonce,
        "prompt": "select_account",
    }
    hint = str(request.args.get("email") or "").strip().lower()
    if hint and is_sso_email(hint):
        params["login_hint"] = hint
    authority = f"https://login.microsoftonline.com/{urllib.parse.quote(config['tenant'])}"
    return redirect(f"{authority}/oauth2/v2.0/authorize?{urllib.parse.urlencode(params)}")


def _take_state(state):
    """The saved nonce for this state, removing it (one use only), or None."""
    if not state or len(state) > 100:
        return None
    ref = states_collection.document(state)
    doc = ref.get()
    if not doc.exists:
        return None
    ref.delete()
    data = doc.to_dict() or {}
    expires = data.get("expiresAt")
    if not expires or expires < _now():
        return None
    return data.get("nonce") or None


def _id_token_claims(id_token, nonce):
    """Claims of the id_token received straight from Microsoft's token endpoint.

    The token came over TLS from Microsoft in exchange for our client secret,
    so its origin is already proven (OpenID Connect Core 3.1.3.7); the claims
    are still checked against our tenant, app and nonce.
    """
    config = microsoft_config()
    claims = jwt.decode(id_token, options={"verify_signature": False})
    if str(claims.get("tid") or "").lower() != config["tenant"].lower():
        raise ValueError("This Microsoft account is not from the company directory.")
    if claims.get("aud") != config["client_id"]:
        raise ValueError("The Microsoft sign-in was issued for another application.")
    if not nonce or claims.get("nonce") != nonce:
        raise ValueError("The Microsoft sign-in could not be verified. Please try again.")
    if int(claims.get("exp") or 0) < time.time() - 60:
        raise ValueError("The Microsoft sign-in expired. Please try again.")
    return claims


@two_step_bp.route("/auth/microsoft/callback", methods=["GET", "POST"])
def microsoft_callback():
    # form_post sends the result as form fields; GET is kept for errors and for
    # a sign-in started before this change.
    params = request.form if request.method == "POST" else request.args
    if params.get("error"):
        return _login_error_redirect("Microsoft sign-in was cancelled or refused.")
    nonce = _take_state(params.get("state"))
    if not nonce:
        return _login_error_redirect("The sign-in link expired. Please try again.")
    code = params.get("code")
    if not code or not microsoft_enabled():
        return _login_error_redirect("Microsoft sign-in failed. Please try again.")
    config = microsoft_config()
    try:
        response = requests.post(
            f"https://login.microsoftonline.com/{urllib.parse.quote(config['tenant'])}/oauth2/v2.0/token",
            data={
                "client_id": config["client_id"],
                "client_secret": config["client_secret"],
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": config["redirect_uri"],
                "scope": "openid profile email",
            },
            timeout=HTTP_TIMEOUT,
        )
        body = response.json() if response.content else {}
        if response.status_code != 200 or not body.get("id_token"):
            log.warning("Microsoft token exchange failed: %s %s", response.status_code, body.get("error"))
            return _login_error_redirect("Microsoft sign-in failed. Please try again.")
        claims = _id_token_claims(body["id_token"], nonce)
    except ValueError as exc:
        return _login_error_redirect(str(exc))
    except Exception:
        log.warning("Microsoft sign-in failed", exc_info=True)
        return _login_error_redirect("Microsoft sign-in failed. Please try again.")

    email = str(claims.get("email") or claims.get("preferred_username") or claims.get("upn") or "").strip().lower()
    if not is_sso_email(email):
        return _login_error_redirect("Use your company Microsoft account to sign in.")
    user_doc = user_document_for_email(email)
    if not user_doc:
        return _login_error_redirect(f"{email} has no Vector account yet. Ask an administrator to add you.")
    if not uses_microsoft(email, user_doc.to_dict() or {}):
        return _login_error_redirect("This account signs in with a password. Enter your email on the login page.")

    # Hand the browser a one-time code, never a token in the URL.
    one_time = secrets.token_urlsafe(32)
    codes_collection.document(one_time).set({
        "userId": user_doc.id,
        "email": email,
        "expiresAt": _now() + datetime.timedelta(seconds=CODE_SECONDS),
    })
    return redirect(f"{_frontend_url()}/login?" + urllib.parse.urlencode({"sso": one_time}), code=303)


@two_step_bp.route("/auth/microsoft/exchange", methods=["POST"])
def microsoft_exchange():
    one_time = str((request.get_json(silent=True) or {}).get("code") or "").strip()
    if not one_time or len(one_time) > 100:
        return jsonify({"success": False, "message": "Please sign in again."}), 400
    ref = codes_collection.document(one_time)
    doc = ref.get()
    if not doc.exists:
        return jsonify({"success": False, "message": "This sign-in link was already used or expired."}), 401
    ref.delete()
    data = doc.to_dict() or {}
    if not data.get("expiresAt") or data["expiresAt"] < _now():
        return jsonify({"success": False, "message": "This sign-in link expired. Please sign in again."}), 401
    user_doc = users_collection.document(str(data.get("userId") or "")).get()
    if not user_doc.exists:
        return jsonify({"success": False, "message": "Your account was not found."}), 401
    return jsonify(second_step_response(user_doc, data.get("email", ""), "microsoft")), 200


# ---------------------------------------------------------------------------
# Routes: step 2 - authenticator app
# ---------------------------------------------------------------------------

@two_step_bp.route("/auth/mfa/setup", methods=["POST"])
def mfa_setup():
    """QR code for a user who has not linked an authenticator app yet."""
    try:
        challenge = _challenge_from_request()
    except jwt.InvalidTokenError as exc:
        return _challenge_error(exc)
    user_doc = _load_user(challenge)
    if not user_doc:
        return _challenge_error(jwt.InvalidTokenError())
    user = user_doc.to_dict() or {}
    if user.get("mfaEnabled") and user.get("mfaSecret"):
        return jsonify({"success": True, "alreadySetup": True}), 200

    # Reuse a pending secret, so reopening the page shows the same QR code.
    secret = decrypt_secret(user.get("mfaPendingSecret"))
    if not secret:
        secret = new_totp_secret()
        users_collection.document(user_doc.id).update({"mfaPendingSecret": encrypt_secret(secret)})
    uri = provisioning_uri(secret, challenge["email"])
    return jsonify({
        "success": True,
        "qr": qr_svg_data_uri(uri),
        "manualKey": " ".join(secret[i:i + 4] for i in range(0, len(secret), 4)),
        "issuer": _env("MFA_ISSUER", "Vector"),
        "account": challenge["email"],
    }), 200


def _as_dt(value):
    if isinstance(value, datetime.datetime):
        return value if value.tzinfo else value.replace(tzinfo=datetime.timezone.utc)
    return None


@two_step_bp.route("/auth/mfa/verify", methods=["POST"])
def mfa_verify():
    """Check the 6-digit code; a correct one finishes the sign-in."""
    try:
        challenge = _challenge_from_request()
    except jwt.InvalidTokenError as exc:
        return _challenge_error(exc)
    user_doc = _load_user(challenge)
    if not user_doc:
        return _challenge_error(jwt.InvalidTokenError())
    user = user_doc.to_dict() or {}
    email = challenge["email"]
    # Lets the activity log name who signed in (or failed to).
    request.user = {"email": email, "name": user.get("name", ""), "role": user.get("role", "")}

    locked_until = _as_dt(user.get("mfaLockedUntil"))
    if locked_until and locked_until > _now():
        minutes = max(1, int((locked_until - _now()).total_seconds() // 60) + 1)
        return jsonify({"success": False, "code": "locked",
                        "message": f"Too many wrong codes. Try again in {minutes} minute{'s' if minutes != 1 else ''}."}), 429

    enrolled = bool(user.get("mfaEnabled") and user.get("mfaSecret"))
    secret = decrypt_secret(user.get("mfaSecret") if enrolled else user.get("mfaPendingSecret"))
    if not secret:
        return jsonify({"success": False, "code": "setup_required",
                        "message": "Set up your authenticator app first."}), 400

    code = (request.get_json(silent=True) or {}).get("code")
    step = verify_totp(secret, code, last_step=user.get("mfaLastStep") if enrolled else None)
    ref = users_collection.document(user_doc.id)
    if step is None:
        failures = int(user.get("mfaFailures") or 0) + 1
        update = {"mfaFailures": failures}
        if failures >= MAX_FAILURES:
            update = {"mfaFailures": 0, "mfaLockedUntil": _now() + datetime.timedelta(minutes=LOCK_MINUTES)}
        ref.update(update)
        left = MAX_FAILURES - failures
        message = ("Wrong code. " + (f"{left} attempt{'s' if left != 1 else ''} left." if left > 0
                                     else f"Locked for {LOCK_MINUTES} minutes."))
        return jsonify({"success": False, "code": "invalid_code", "message": message}), 401

    update = {"mfaFailures": 0, "mfaLockedUntil": None, "mfaLastStep": step, "lastLoginAt": _now(),
              "lastLoginMethod": challenge.get("method", "")}
    if not enrolled:
        update.update({"mfaSecret": encrypt_secret(secret), "mfaEnabled": True,
                       "mfaPendingSecret": None, "mfaEnrolledAt": _now()})
    ref.update(update)
    return jsonify(_session_response(user_doc.id, user, email)), 200
