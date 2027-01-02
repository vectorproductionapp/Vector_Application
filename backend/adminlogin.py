import bcrypt
from flask import Blueprint, request, jsonify
from firebase_config import users_collection
from two_step_login import second_step_response, uses_microsoft
from google.cloud.firestore_v1.base_query import FieldFilter

admin_login_bp = Blueprint("admin_login", __name__)

# Only full admins are allowed to sign in through the admin console.
ALLOWED_ADMIN_ROLES = ("admin",)


def _admin_exists():
    existing_admins = users_collection.where(filter=FieldFilter("role", "==", "admin")).limit(1).get()
    return len(existing_admins) > 0


@admin_login_bp.route("/admin/login", methods=["POST"])
def admin_login():
    data = request.get_json()

    if not data:
        return jsonify({"success": False, "message": "Request body must be JSON"}), 400

    email = (data.get("email") or "").strip().lower()
    password = data.get("password")

    if not email or not password:
        return jsonify({"success": False, "message": "Email and password required"}), 400

    if uses_microsoft(email):
        return jsonify({"success": False, "code": "sso_required",
                        "message": "This email is linked to Microsoft. Please use Sign in with Microsoft."}), 403

    results = users_collection.where(filter=FieldFilter("email", "==", email)).limit(1).get()

    if not results:
        return jsonify({"success": False, "message": "Invalid Email or Password"}), 401

    user_doc = results[0]
    user = user_doc.to_dict()

    stored_hash = str(user.get("password") or "").encode("utf-8")

    if not stored_hash or not bcrypt.checkpw(password.encode("utf-8"), stored_hash):
        return jsonify({"success": False, "message": "Invalid Email or Password"}), 401

    role = user.get("role", "user")

    # A valid password isn't enough here — the account must also hold an
    # admin-tier role. A regular "user" account gets rejected even with
    # correct credentials, so this endpoint can't be used as a backdoor.
    if role not in ALLOWED_ADMIN_ROLES:
        return jsonify({
            "success": False,
            "message": "This account does not have access to the admin console",
        }), 403

    # Same two steps as /login: the session comes after the authenticator code.
    return jsonify(second_step_response(user_doc, email, "password")), 200


@admin_login_bp.route("/admin/bootstrap-status", methods=["GET"])
def bootstrap_status():
    """Frontend calls this to decide whether to show the setup link at all."""
    return jsonify({"success": True, "setup_required": not _admin_exists()}), 200
