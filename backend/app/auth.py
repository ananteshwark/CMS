"""Password hashing (PBKDF2) and JWT-based authorization by role."""
import hashlib
import hmac
import os
from datetime import datetime, timedelta, timezone

import jwt
from fastapi import Depends, HTTPException, Response, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from .config import settings
from .database import get_db
from .models import User, UserRole

_ITERATIONS = 260_000
_bearer = HTTPBearer(auto_error=False)


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, _ITERATIONS)
    return f"pbkdf2_sha256${_ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_password(password: str, hashed: str) -> bool:
    try:
        _, iterations, salt_hex, digest_hex = hashed.split("$")
        digest = hashlib.pbkdf2_hmac(
            "sha256", password.encode(), bytes.fromhex(salt_hex), int(iterations)
        )
        return hmac.compare_digest(digest.hex(), digest_hex)
    except (ValueError, TypeError):
        return False


def create_token(user: User) -> str:
    payload = {
        "sub": str(user.id),
        "email": user.email,
        "role": user.role.value,
        "exp": datetime.now(timezone.utc) + timedelta(minutes=settings.JWT_EXPIRY_MINUTES),
    }
    return jwt.encode(payload, settings.JWT_SECRET, algorithm=settings.JWT_ALGORITHM)


REFRESH_HEADER = "X-Refresh-Token"


def _maybe_slide(response: Response | None, user: User, payload: dict) -> None:
    """Hand back a fresh token once the current one is past halfway.

    JWT_EXPIRY_MINUTES is short because the token sits in localStorage. Short
    on its own would mean being logged out mid-draft every hour, so the session
    slides instead: any request made in the second half of a token's life comes
    back with a replacement, and the client swaps it in. An active user never
    sees a login screen; a token nobody is using expires on schedule.

    Deliberately not an endpoint the client has to call on a timer — a timer is
    another thing to get wrong, and it would keep a session alive on a tab
    nobody is looking at.
    """
    if response is None:
        return
    exp = payload.get("exp")
    if not exp:
        return
    total = settings.JWT_EXPIRY_MINUTES * 60
    remaining = exp - datetime.now(timezone.utc).timestamp()
    if remaining < total / 2:
        response.headers[REFRESH_HEADER] = create_token(user)


def get_current_user(
    response: Response = None,
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
    db: Session = Depends(get_db),
) -> User:
    if credentials is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Not authenticated")
    try:
        payload = jwt.decode(
            credentials.credentials, settings.JWT_SECRET, algorithms=[settings.JWT_ALGORITHM]
        )
    except jwt.PyJWTError:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Invalid or expired token")
    user = db.get(User, int(payload["sub"]))
    if user is None or not user.is_active or user.deleted_at is not None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "User inactive")
    _maybe_slide(response, user, payload)
    return user


def user_roles(user: User) -> set[UserRole]:
    """All roles a user holds — the primary `role` plus any `extra_roles`. A user
    can be granted several roles (e.g. VALIDATOR + LEGAL)."""
    roles = {user.role}
    for name in (getattr(user, "extra_roles", None) or []):
        try:
            roles.add(UserRole(name))
        except ValueError:
            continue
    return roles


def require_roles(*roles: UserRole):
    def checker(user: User = Depends(get_current_user)) -> User:
        held = user_roles(user)
        # SUPER_ADMIN supersedes every role gate.
        if UserRole.SUPER_ADMIN in held:
            return user
        if held.isdisjoint(roles):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Insufficient permissions")
        return user

    return checker


# Only the super admin (delete records, top-level administration).
require_super_admin = require_roles(UserRole.SUPER_ADMIN)
require_admin = require_roles(UserRole.ADMIN)
require_validator = require_roles(UserRole.ADMIN, UserRole.VALIDATOR)
# Everyone signed in (including the authoring roles) can read.
require_viewer = require_roles(
    UserRole.ADMIN, UserRole.VALIDATOR, UserRole.VIEWER,
    UserRole.AUTHOR, UserRole.LEGAL, UserRole.APPROVER, UserRole.REQUESTER,
)

# Contract Authoring permissions (Module F):
#  - author: create/edit drafts, insert clauses, share, send for signature.
#  - legal:  govern legal-approved clauses and the legal approval gate.
#  - approver: sign off value/finance approval gates.
require_author = require_roles(
    UserRole.ADMIN, UserRole.VALIDATOR, UserRole.AUTHOR, UserRole.LEGAL, UserRole.APPROVER,
)
require_legal = require_roles(UserRole.ADMIN, UserRole.LEGAL)
require_approver = require_roles(UserRole.ADMIN, UserRole.APPROVER, UserRole.LEGAL)


def optional_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
    db: Session = Depends(get_db),
) -> User | None:
    """The signed-in user, or None when the request carries no usable session.

    Unlike get_current_user this never raises. It exists for gates that must
    apply *to users* without themselves demanding a user: several routers mix
    role-gated endpoints with token-authenticated ones (vendor share links,
    contract-action links, e-sign webhooks), and those callers are not users at
    all. A gate built on get_current_user would 401 them before their own token
    check ever ran.
    """
    if credentials is None:
        return None
    try:
        payload = jwt.decode(
            credentials.credentials, settings.JWT_SECRET, algorithms=[settings.JWT_ALGORITHM]
        )
        user = db.get(User, int(payload["sub"]))
    except (jwt.PyJWTError, KeyError, ValueError, TypeError):
        return None
    if user is None or not user.is_active or user.deleted_at is not None:
        return None
    return user


def require_page(key: str):
    """Enforce the admin-configured page access for `key`.

    Applied as a router-level dependency in main.py, *in addition to* each
    endpoint's own role dependency — never instead of it. Both must pass, so
    this can only ever take access away:

      * Removing a role from a page now actually blocks that role's API calls.
        Previously the setting only hid the navigation link, and every endpoint
        behind the hidden page stayed reachable by hand.
      * Adding a role to a page still cannot get it past require_admin and
        friends, so a mistake in the page editor cannot open a hole.

    Denials return 403 with the page named, because the cause is a
    configuration choice an administrator can reverse — an unexplained
    "Insufficient permissions" here sends people hunting through role
    assignments that are not the problem.

    Requests with no signed-in user pass straight through. These routers also
    carry token-authenticated endpoints (vendor share links, contract-action
    links, e-sign webhooks) whose callers hold no role, so there is nothing to
    check; those endpoints are guarded by their own token validation exactly as
    before.
    """
    def checker(
        user: User | None = Depends(optional_current_user),
        db: Session = Depends(get_db),
    ) -> User | None:
        from .services.page_access import can_access
        if user is None:
            return None
        if not can_access(db, {r.value for r in user_roles(user)}, key):
            raise HTTPException(
                status.HTTP_403_FORBIDDEN,
                f"Your role does not have access to the '{key}' page. "
                "An administrator can grant it in Settings → Page Access.",
            )
        return user

    return checker
