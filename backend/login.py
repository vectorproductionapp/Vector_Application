import bcrypt
from flask import Blueprint, request, jsonify
from firebase_config import user_document_for_email,users_collection
from auth_utils import token_required
from two_step_login import second_step_response, uses_microsoft

login_bp = Blueprint("login", __name__)


@login_bp.route("/login", methods=["POST"])
def login():
    data = request.get_json()

    if not data:
        return jsonify({"success": False, "message": "Request body must be JSON"}), 400

    email = (data.get("email") or "").strip().lower()
    password = data.get("password")

    if not email or not password:
        return jsonify({"success": False, "message": "Email and password required"}), 400

    user_doc = user_document_for_email(email)
    if not user_doc:
        return jsonify({"success": False, "message": "Invalid Email or Password"}), 401
    user = user_doc.to_dict()

    # Accounts set to Microsoft sign-in never use a password here.
    if uses_microsoft(email, user):
        return jsonify({
            "success": False,
            "code": "sso_required",
            "message": "This email is linked to Microsoft. Please use Sign in with Microsoft.",
        }), 403

    stored_hash = str(user.get("password") or "").encode("utf-8")
    if not stored_hash:
        # Added by an admin without a password: the user creates it first.
        return jsonify({
            "success": False,
            "code": "password_setup_required",
            "message": "First sign-in: create your password.",
        }), 403

    if stored_hash and bcrypt.checkpw(password.encode("utf-8"), stored_hash):
        # Step 1 passed: the session comes only after the authenticator code.
        return jsonify(second_step_response(user_doc, email, "password")), 200

    return jsonify({
        "success": False,
        "message": "Invalid Email or Password"
    }), 401


@login_bp.route("/account/change-password", methods=["POST"])
@token_required
def change_password():
    data = request.get_json(silent=True) or {}
    current_password = str(data.get("currentPassword") or "")
    new_password = str(data.get("newPassword") or "")
    if not current_password or not new_password:
        return jsonify({"success": False, "message": "Current and new passwords are required"}), 400
    if len(new_password) < 8:
        return jsonify({"success": False, "message": "New password must be at least 8 characters"}), 400
    user_ref = users_collection.document(str(request.user.get("sub") or ""))
    user_doc = user_ref.get()
    if not user_doc.exists:
        return jsonify({"success": False, "message": "Account not found"}), 404
    if uses_microsoft(request.user.get("email"), user_doc.to_dict() or {}):
        return jsonify({"success": False, "message": "This account uses its Microsoft password; change it in Microsoft 365."}), 403
    stored_hash = str((user_doc.to_dict() or {}).get("password") or "").encode("utf-8")
    if not bcrypt.checkpw(current_password.encode("utf-8"), stored_hash):
        return jsonify({"success": False, "message": "Current password is incorrect"}), 401
    user_ref.update({"password": bcrypt.hashpw(new_password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")})
    return jsonify({"success": True, "message": "Password changed successfully"}), 200


MIN_PASSWORD_LENGTH = 8


@login_bp.route("/login/check-email", methods=["POST"])
def check_login_email():
    """What the login page shows for this email.

    status: "microsoft"     company account - sign in with Microsoft
            "create_password" first sign-in - create and confirm a password
            "password"      normal password sign-in
            "not_found"     no account with this email
    """
    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip().lower()
    if not email or "@" not in email:
        return jsonify({"success": False, "message": "Enter a valid email address"}), 400
    user_doc = user_document_for_email(email)
    if not user_doc:
        return jsonify({
            "success": True,
            "status": "not_found",
            "message": "Email not found. You don't have access here - contact your administrator.",
        }), 200
    if uses_microsoft(email, user_doc.to_dict() or {}):
        return jsonify({
            "success": True,
            "status": "microsoft",
            "message": "This email is linked to Microsoft. Please use Sign in with Microsoft.",
        }), 200
    has_password = bool(str((user_doc.to_dict() or {}).get("password") or ""))
    return jsonify({"success": True, "status": "password" if has_password else "create_password"}), 200


@login_bp.route("/login/set-password", methods=["POST"])
def set_first_password():
    """First sign-in: the user creates their password, then goes to step 2.

    Only for an existing, non-company account that has no password yet; an
    account that already has one must use Forgot Password instead.
    """
    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip().lower()
    password = str(data.get("password") or "")
    confirm = str(data.get("confirmPassword") or "")

    if not email or not password:
        return jsonify({"success": False, "message": "Email and password are required"}), 400
    if uses_microsoft(email):
        return jsonify({"success": False, "code": "sso_required",
                        "message": "This email is linked to Microsoft. Please use Sign in with Microsoft."}), 403
    if len(password) < MIN_PASSWORD_LENGTH:
        return jsonify({"success": False, "message": f"Password must be at least {MIN_PASSWORD_LENGTH} characters"}), 400
    if password != confirm:
        return jsonify({"success": False, "message": "Passwords do not match"}), 400

    user_doc = user_document_for_email(email)
    if not user_doc:
        return jsonify({"success": False, "message": "No account found for this email. Contact your administrator."}), 404
    user_ref = users_collection.document(user_doc.id)
    # Read again right before writing, so a password set meanwhile is never replaced.
    current = user_ref.get()
    if str((current.to_dict() or {}).get("password") or ""):
        return jsonify({"success": False, "code": "password_exists",
                        "message": "A password is already set for this account. Sign in, or use Forgot Password."}), 409

    user_ref.update({
        "password": bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8"),
    })
    return jsonify(second_step_response(user_ref.get(), email, "password")), 200
