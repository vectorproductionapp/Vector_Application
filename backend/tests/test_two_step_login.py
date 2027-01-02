"""Two-step sign-in: password / Microsoft, then the authenticator code."""

import os
import sys
import time
import unittest
from unittest.mock import patch

_BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

os.environ.setdefault("JWT_SECRET", "unit-test-secret-not-a-real-production-secret")

from tests import fakes  # noqa: E402

fakes.install()

import bcrypt  # noqa: E402
import jwt  # noqa: E402
from flask import Flask, jsonify  # noqa: E402

import auth_utils  # noqa: E402
import login as login_module  # noqa: E402
import two_step_login as tsl  # noqa: E402


# ---- a tiny in-memory Firestore for these tests ---------------------------

class _Snap:
    def __init__(self, doc_id, data):
        self.id = doc_id
        self._data = data
        self.exists = data is not None

    def to_dict(self):
        return dict(self._data) if self._data is not None else None


class _Ref:
    def __init__(self, store, doc_id):
        self._store, self.id = store, doc_id

    def get(self):
        return _Snap(self.id, self._store.get(self.id))

    def set(self, data, merge=False):
        self._store[self.id] = {**(self._store.get(self.id) or {}), **data} if merge else dict(data)

    def update(self, data):
        self._store[self.id].update(data)

    def delete(self):
        self._store.pop(self.id, None)


class _Collection:
    def __init__(self):
        self.store = {}

    def document(self, doc_id):
        return _Ref(self.store, doc_id)


PASSWORD = "correct-horse-1"


def _fresh_users():
    users = _Collection()
    users.store["u1"] = {
        "email": "vendor@example.com", "name": "Vendor User", "role": "coadmin",
        "password": bcrypt.hashpw(PASSWORD.encode(), bcrypt.gensalt(4)).decode(),
    }
    users.store["u2"] = {"email": "staff@office-2000.com", "name": "Staff", "role": "user", "password": ""}
    users.store["u3"] = {"email": "new@example.com", "name": "New Person", "role": "user", "password": ""}
    # A company email the admin set to password sign-in.
    users.store["u4"] = {"email": "temp@office-2000.com", "name": "Temp", "role": "user",
                         "password": "", "authMethod": "password"}
    return users


class TotpTests(unittest.TestCase):
    # RFC 6238 test secret "12345678901234567890" (SHA-1), base32-encoded.
    RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"

    def test_rfc6238_vector(self):
        self.assertEqual(tsl.totp_code(self.RFC_SECRET, at=59), "287082")
        self.assertEqual(tsl.totp_code(self.RFC_SECRET, at=1111111109), "081804")

    def test_code_accepted_once_and_with_small_drift(self):
        secret = tsl.new_totp_secret()
        now = 1_800_000_000
        code = tsl.totp_code(secret, at=now)
        step = tsl.verify_totp(secret, code, at=now + 25)
        self.assertIsNotNone(step)
        self.assertIsNone(tsl.verify_totp(secret, code, last_step=step, at=now + 25))
        self.assertIsNone(tsl.verify_totp(secret, code, at=now + 120))
        self.assertIsNone(tsl.verify_totp(secret, "12345", at=now))

    def test_secret_is_encrypted_at_rest(self):
        secret = tsl.new_totp_secret()
        stored = tsl.encrypt_secret(secret)
        self.assertNotIn(secret, stored)
        self.assertEqual(tsl.decrypt_secret(stored), secret)
        self.assertEqual(tsl.decrypt_secret("garbage"), "")

    def test_sso_domain(self):
        self.assertTrue(tsl.is_sso_email("Someone@Office-2000.com"))
        self.assertFalse(tsl.is_sso_email("someone@office-2000.com.evil.io"))
        self.assertFalse(tsl.is_sso_email("someone@gmail.com"))


class ChallengeIsNotASessionTests(unittest.TestCase):
    def test_token_required_refuses_a_challenge(self):
        app = Flask("t")

        @app.route("/private")
        @auth_utils.token_required
        def private():
            return jsonify({"ok": True})

        challenge = tsl.issue_challenge("u1", "vendor@example.com", "password")
        client = app.test_client()
        self.assertEqual(client.get("/private", headers={"Authorization": f"Bearer {challenge}"}).status_code, 401)
        session = auth_utils.generate_token("u1", "vendor@example.com", "coadmin")
        self.assertEqual(client.get("/private", headers={"Authorization": f"Bearer {session}"}).status_code, 200)

    def test_a_session_is_not_a_challenge(self):
        session = auth_utils.generate_token("u1", "vendor@example.com", "coadmin")
        with self.assertRaises(jwt.InvalidTokenError):
            tsl.read_challenge(session)


class SignInFlowTests(unittest.TestCase):
    def setUp(self):
        self.users = _fresh_users()
        self.states, self.codes = _Collection(), _Collection()
        by_email = lambda email: next(  # noqa: E731
            (_Snap(i, d) for i, d in self.users.store.items() if d["email"] == email), None)
        for target, value in (
            (tsl, {"users_collection": self.users, "states_collection": self.states,
                   "codes_collection": self.codes, "user_document_for_email": by_email}),
            (login_module, {"user_document_for_email": by_email, "users_collection": self.users}),
        ):
            for name, obj in value.items():
                patcher = patch.object(target, name, obj)
                patcher.start()
                self.addCleanup(patcher.stop)
        app = Flask("t")
        app.register_blueprint(login_module.login_bp)
        app.register_blueprint(tsl.two_step_bp)
        self.client = app.test_client()

    def _password_login(self, email="vendor@example.com", password=PASSWORD):
        return self.client.post("/login", json={"email": email, "password": password})

    def _verify(self, challenge, code):
        return self.client.post("/auth/mfa/verify", json={"code": code},
                                headers={"Authorization": f"Bearer {challenge}"})

    def test_password_alone_gives_no_session(self):
        body = self._password_login().get_json()
        self.assertTrue(body["mfaRequired"])
        self.assertTrue(body["mfaSetupRequired"])
        self.assertNotIn("token", body)

    def test_wrong_password(self):
        self.assertEqual(self._password_login(password="nope").status_code, 401)

    def test_company_account_cannot_use_a_password(self):
        response = self._password_login(email="staff@office-2000.com")
        self.assertEqual(response.status_code, 403)
        self.assertEqual(response.get_json()["code"], "sso_required")

    def test_first_setup_then_code_sign_in(self):
        challenge = self._password_login().get_json()["challengeToken"]
        setup = self.client.post("/auth/mfa/setup", headers={"Authorization": f"Bearer {challenge}"}).get_json()
        self.assertTrue(setup["qr"].startswith("data:image/svg+xml;base64,"))
        secret = setup["manualKey"].replace(" ", "")
        self.assertNotIn(secret, str(self.users.store["u1"]))  # stored encrypted

        done = self._verify(challenge, tsl.totp_code(secret)).get_json()
        self.assertTrue(done["success"])
        self.assertEqual(auth_utils.decode_token(done["token"])["role"], "coadmin")
        self.assertTrue(self.users.store["u1"]["mfaEnabled"])

        # Next sign-in: no QR, and the code just used is refused.
        second = self._password_login().get_json()
        self.assertFalse(second["mfaSetupRequired"])
        self.assertEqual(self._verify(second["challengeToken"], tsl.totp_code(secret)).status_code, 401)

    def test_locks_after_five_wrong_codes(self):
        challenge = self._password_login().get_json()["challengeToken"]
        self.client.post("/auth/mfa/setup", headers={"Authorization": f"Bearer {challenge}"})
        for _ in range(tsl.MAX_FAILURES):
            self.assertEqual(self._verify(challenge, "000000").status_code, 401)
        self.assertEqual(self._verify(challenge, "000000").status_code, 429)

    def test_challenge_is_required(self):
        self.assertEqual(self.client.post("/auth/mfa/verify", json={"code": "123456"}).status_code, 401)

    def test_microsoft_one_time_code_is_single_use(self):
        self.codes.store["abc"] = {"userId": "u2", "email": "staff@office-2000.com",
                                   "expiresAt": tsl._now() + tsl.datetime.timedelta(seconds=60)}
        first = self.client.post("/auth/microsoft/exchange", json={"code": "abc"})
        self.assertEqual(first.status_code, 200)
        self.assertTrue(first.get_json()["mfaRequired"])
        self.assertEqual(self.client.post("/auth/microsoft/exchange", json={"code": "abc"}).status_code, 401)

    def test_check_email_tells_the_login_page_what_to_show(self):
        status = lambda email: self.client.post("/login/check-email", json={"email": email}).get_json()["status"]  # noqa: E731
        self.assertEqual(status("vendor@example.com"), "password")
        self.assertEqual(status("new@example.com"), "create_password")
        self.assertEqual(status("staff@office-2000.com"), "microsoft")
        self.assertEqual(status("nobody@example.com"), "not_found")
        self.assertEqual(status("stranger@office-2000.com"), "not_found")
        self.assertEqual(status("temp@office-2000.com"), "create_password")

    def test_the_admins_choice_of_sign_in_method_wins(self):
        self.assertTrue(tsl.uses_microsoft("staff@office-2000.com"))
        self.assertFalse(tsl.uses_microsoft("temp@office-2000.com"))
        # Microsoft only works for the company domain, whatever is stored.
        self.assertFalse(tsl.uses_microsoft("x@example.com", {"authMethod": "microsoft"}))
        res = self.client.post("/login/set-password", json={
            "email": "temp@office-2000.com", "password": "longenough1", "confirmPassword": "longenough1"})
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.get_json().get("mfaRequired"))

    def test_first_sign_in_creates_the_password_then_asks_for_the_code(self):
        login = self._password_login(email="new@example.com", password="anything")
        self.assertEqual(login.status_code, 403)
        self.assertEqual(login.get_json()["code"], "password_setup_required")

        mismatch = self.client.post("/login/set-password", json={
            "email": "new@example.com", "password": "brand-new-pass", "confirmPassword": "other-pass"})
        self.assertEqual(mismatch.status_code, 400)

        created = self.client.post("/login/set-password", json={
            "email": "new@example.com", "password": "brand-new-pass", "confirmPassword": "brand-new-pass"})
        body = created.get_json()
        self.assertEqual(created.status_code, 200)
        self.assertTrue(body["mfaRequired"] and body["mfaSetupRequired"])
        self.assertNotIn("token", body)
        self.assertTrue(bcrypt.checkpw(b"brand-new-pass", self.users.store["u3"]["password"].encode()))

        # Set once only: a second attempt cannot replace it.
        again = self.client.post("/login/set-password", json={
            "email": "new@example.com", "password": "hijack-pass-1", "confirmPassword": "hijack-pass-1"})
        self.assertEqual(again.status_code, 409)
        self.assertTrue(self._password_login(email="new@example.com", password="brand-new-pass").get_json()["mfaRequired"])

    def test_company_and_existing_accounts_cannot_use_set_password(self):
        for email in ("staff@office-2000.com", "vendor@example.com"):
            with self.subTest(email=email):
                response = self.client.post("/login/set-password", json={
                    "email": email, "password": "some-pass-123", "confirmPassword": "some-pass-123"})
                self.assertIn(response.status_code, (403, 409))

    def test_microsoft_start_asks_for_form_post(self):
        env = {"AZURE_TENANT_ID": "t1", "AZURE_CLIENT_ID": "c1", "AZURE_CLIENT_SECRET": "s",
               "AZURE_REDIRECT_URI": "http://localhost:5000/auth/microsoft/callback"}
        with patch.dict(os.environ, env):
            response = self.client.get("/auth/microsoft/start")
        self.assertEqual(response.status_code, 302)
        self.assertIn("response_mode=form_post", response.headers["Location"])
        self.assertEqual(len(self.states.store), 1)

    def test_callback_post_with_unknown_state_is_refused(self):
        response = self.client.post("/auth/microsoft/callback", data={"code": "x", "state": "nope"})
        self.assertEqual(response.status_code, 303)
        self.assertIn("/login?error=", response.headers["Location"])

    def test_mfa_switch_off_restores_direct_sign_in(self):
        with patch.dict(os.environ, {"MFA_REQUIRED": "off"}):
            self.assertIn("token", self._password_login().get_json())


class MicrosoftClaimsTests(unittest.TestCase):
    ENV = {"AZURE_TENANT_ID": "tenant-1", "AZURE_CLIENT_ID": "client-1",
           "AZURE_CLIENT_SECRET": "x", "AZURE_REDIRECT_URI": "https://example.test/cb"}

    def _token(self, **claims):
        base = {"tid": "tenant-1", "aud": "client-1", "nonce": "n1", "exp": int(time.time()) + 300,
                "preferred_username": "staff@office-2000.com"}
        return jwt.encode({**base, **claims}, "any", algorithm="HS256")

    def test_claims_checked(self):
        with patch.dict(os.environ, self.ENV):
            self.assertEqual(tsl._id_token_claims(self._token(), "n1")["tid"], "tenant-1")
            for bad in ({"tid": "other"}, {"aud": "other"}, {"nonce": "zz"}, {"exp": 1}):
                with self.subTest(bad=bad), self.assertRaises(ValueError):
                    tsl._id_token_claims(self._token(**bad), "n1")


class AdminChangesSignInMethodTests(unittest.TestCase):
    def setUp(self):
        import adminusers
        self.users = _fresh_users()
        self.users.store["u4"]["password"] = "old-hash"
        by_email = lambda email: next(  # noqa: E731
            (_Snap(i, d) for i, d in self.users.store.items() if d["email"] == email), None)
        for target, name, obj in (
            (adminusers, "users_collection", self.users),
            (tsl, "user_document_for_email", by_email),
        ):
            patcher = patch.object(target, name, obj)
            patcher.start()
            self.addCleanup(patcher.stop)
        app = Flask("t")
        app.register_blueprint(adminusers.admin_users_bp)
        self.client = app.test_client()
        token = auth_utils.generate_token("admin1", "boss@example.com", "admin")
        self.headers = {"Authorization": f"Bearer {token}"}

    def patch_method(self, user_id, method):
        return self.client.patch(f"/admin/users/{user_id}/account", json={"authMethod": method}, headers=self.headers)

    def test_company_user_switches_between_methods(self):
        self.assertEqual(self.patch_method("u2", "password").status_code, 200)
        self.assertEqual(self.users.store["u2"]["authMethod"], "password")
        self.assertFalse(tsl.uses_microsoft("staff@office-2000.com"))
        self.assertEqual(self.patch_method("u4", "microsoft").status_code, 200)
        self.assertEqual(self.users.store["u4"]["password"], "")  # old password dropped
        self.assertTrue(tsl.uses_microsoft("temp@office-2000.com"))

    def test_microsoft_is_refused_for_other_domains(self):
        self.assertEqual(self.patch_method("u1", "microsoft").status_code, 400)
        self.assertNotIn("authMethod", self.users.store["u1"])


class FirstAdminSetupTests(unittest.TestCase):
    """/register creates only the first admin, always with password sign-in."""

    def setUp(self):
        import signup
        self.users = _Collection()
        self.admin_exists = False
        self.index = {}
        for name, obj in (
            ("users_collection", self.users),
            ("_admin_exists", lambda: self.admin_exists),
            ("user_document_for_email", lambda email: None),
            ("create_user_email_index", lambda email, uid: self.index.__setitem__(email, uid)),
        ):
            patcher = patch.object(signup, name, obj)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.users.document = lambda doc_id=None, _orig=self.users.document: _orig(doc_id or "new-admin")
        app = Flask("t")
        app.register_blueprint(signup.signup_bp)
        self.client = app.test_client()

    def test_first_account_is_always_an_admin_with_password_sign_in(self):
        res = self.client.post("/signup", json={"name": "Boss", "email": "boss@office-2000.com",
                                                "password": "longenough1", "role": "user"})
        self.assertEqual(res.status_code, 201)
        stored = self.users.store["new-admin"]
        self.assertEqual(stored["role"], "admin")
        self.assertEqual(stored["authMethod"], "password")
        self.assertFalse(tsl.uses_microsoft("boss@office-2000.com", stored))
        self.assertNotIn("token", res.get_json())  # sign-in still needs the authenticator

    def test_closed_once_an_admin_exists_and_checks_the_password(self):
        self.assertEqual(self.client.post("/signup", json={
            "name": "Boss", "email": "b@example.com", "password": "short"}).status_code, 400)
        self.admin_exists = True
        self.assertEqual(self.client.post("/signup", json={
            "name": "Boss", "email": "b@example.com", "password": "longenough1"}).status_code, 403)
        self.assertEqual(self.users.store, {})


if __name__ == "__main__":
    unittest.main()
