from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

import secrets

from ..auth import create_token, get_current_user, hash_password, require_admin, verify_password
from ..audit import log_action
from ..database import get_db
from ..models import User, UserRole
from ..schemas import GoogleLoginRequest, LoginRequest, UserCreate
from ..serializers import user_out
from ..services.google_auth import GoogleAuthError, decide_google_access, verify_google_id_token
from ..services.settings_store import get_setting

router = APIRouter(prefix="/auth", tags=["auth"])


@router.post("/login")
def login(payload: LoginRequest, db: Session = Depends(get_db)):
    user = db.query(User).filter(User.email == payload.email, User.deleted_at.is_(None)).first()
    if user is None or not user.is_active or not verify_password(payload.password, user.hashed_password):
        raise HTTPException(401, "Invalid email or password")
    return {"token": create_token(user), "user": user_out(user)}


@router.get("/config")
def auth_config(db: Session = Depends(get_db)):
    """Public: tells the login page whether to show the Google button."""
    enabled = get_setting(db, "google_auth_enabled") == "true"
    client_id = get_setting(db, "google_client_id")
    return {"google_enabled": bool(enabled and client_id), "google_client_id": client_id if enabled else ""}


@router.post("/google")
def google_login(payload: GoogleLoginRequest, db: Session = Depends(get_db)):
    if get_setting(db, "google_auth_enabled") != "true":
        raise HTTPException(403, "Google sign-in is not enabled")
    client_id = get_setting(db, "google_client_id")
    try:
        info = verify_google_id_token(payload.credential, client_id)
    except GoogleAuthError as exc:
        raise HTTPException(401, str(exc))

    email = (info.get("email") or "").lower()
    user = db.query(User).filter(User.email == email, User.deleted_at.is_(None)).first()
    decision, reason = decide_google_access(
        email,
        bool(info.get("email_verified")),
        user is not None,
        allowed_domain=get_setting(db, "google_allowed_domain"),
        auto_provision=get_setting(db, "google_auto_provision") == "true",
    )
    if decision == "deny":
        raise HTTPException(403, reason)

    if decision == "provision":
        try:
            role = UserRole(get_setting(db, "google_default_role") or "VIEWER")
        except ValueError:
            role = UserRole.VIEWER
        user = User(
            email=email,
            name=info.get("name") or email,
            # Unusable password — this account signs in via Google only
            hashed_password=hash_password(secrets.token_urlsafe(32)),
            role=role,
        )
        db.add(user)
        db.flush()
        log_action(db, "user", user.id, "GOOGLE_PROVISION", user_id=user.id, new_value=email)
        db.commit()

    if not user.is_active:
        raise HTTPException(401, "User is inactive")
    log_action(db, "user", user.id, "GOOGLE_LOGIN", user_id=user.id)
    db.commit()
    return {"token": create_token(user), "user": user_out(user)}


@router.get("/me")
def me(user: User = Depends(get_current_user)):
    return user_out(user)


@router.get("/users")
def list_users(db: Session = Depends(get_db), _: User = Depends(require_admin)):
    return [user_out(u) for u in db.query(User).filter(User.deleted_at.is_(None)).all()]


@router.post("/users")
def create_user(payload: UserCreate, db: Session = Depends(get_db), admin: User = Depends(require_admin)):
    if db.query(User).filter(User.email == payload.email).first():
        raise HTTPException(400, "Email already registered")
    try:
        role = UserRole(payload.role)
    except ValueError:
        raise HTTPException(400, f"Invalid role: {payload.role}")
    user = User(
        email=payload.email,
        name=payload.name,
        hashed_password=hash_password(payload.password),
        role=role,
    )
    db.add(user)
    db.flush()
    log_action(db, "user", user.id, "CREATE", user_id=admin.id, new_value=payload.email)
    db.commit()
    return user_out(user)
