"""Admin management of API tokens for the documented read-only REST API (G17).
The raw token is returned once at creation and never stored in the clear."""
import secrets
from datetime import date, datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ..audit import log_action
from ..auth import require_admin
from ..database import get_db
from ..models import ApiToken, User
from ..services import api_scopes
from .public_api import hash_token

router = APIRouter(prefix="/api-tokens", tags=["api-tokens"])


class TokenIn(BaseModel):
    name: str
    expires_on: date | None = None
    scopes: list[str] | None = None


class ScopeIn(BaseModel):
    scopes: list[str]


def _out(t: ApiToken) -> dict:
    return {
        "id": t.id, "name": t.name, "prefix": t.prefix, "active": t.active,
        "scopes": sorted(api_scopes.scopes_of(t)),
        "last_used_at": t.last_used_at.isoformat() if t.last_used_at else None,
        "expires_at": t.expires_at.isoformat() if t.expires_at else None,
        "created_at": t.created_at.isoformat() if t.created_at else None,
    }


@router.get("/scopes")
def list_scopes(_: User = Depends(require_admin)):
    """The scopes an administrator can grant, with what each one permits.

    The screen reads these rather than hard-coding a list, so a scope added to
    the API cannot go missing from the form that grants it.
    """
    return [{"scope": s, "description": api_scopes.SCOPE_HELP[s],
             "always": s == api_scopes.READ}
            for s in api_scopes.ALL_SCOPES]


@router.get("")
def list_tokens(db: Session = Depends(get_db), _: User = Depends(require_admin)):
    rows = (
        db.query(ApiToken)
        .filter(ApiToken.deleted_at.is_(None))
        .order_by(ApiToken.created_at.desc())
        .all()
    )
    return [_out(t) for t in rows]


@router.post("")
def create_token(payload: TokenIn, db: Session = Depends(get_db), user: User = Depends(require_admin)):
    if not payload.name.strip():
        raise HTTPException(400, "Name is required")
    raw = "cms_" + secrets.token_hex(24)
    expires_at = None
    if payload.expires_on:
        expires_at = datetime(payload.expires_on.year, payload.expires_on.month,
                              payload.expires_on.day, 23, 59, 59, tzinfo=timezone.utc)
    scopes = api_scopes.clean_scopes(payload.scopes)
    t = ApiToken(
        name=payload.name.strip(), prefix=raw[:12], token_hash=hash_token(raw),
        expires_at=expires_at, created_by_id=user.id, scopes=scopes,
    )
    db.add(t)
    db.flush()
    log_action(db, "api_token", t.id, "CREATE", user_id=user.id,
               new_value=f"{t.name} [{', '.join(scopes)}]")
    db.commit()
    # The raw token is returned exactly once.
    return {**_out(t), "token": raw}


@router.put("/{token_id}/scopes")
def set_scopes(token_id: int, payload: ScopeIn, db: Session = Depends(get_db),
               user: User = Depends(require_admin)):
    """Change what an existing token may do.

    Recorded in the audit log with both the old and the new list: widening a
    token's reach is the kind of change an auditor asks about afterwards, and
    "who added write to the reporting token" has to be answerable.
    """
    t = db.get(ApiToken, token_id)
    if t is None or t.deleted_at is not None:
        raise HTTPException(404, "Token not found")
    before = sorted(api_scopes.scopes_of(t))
    t.scopes = api_scopes.clean_scopes(payload.scopes)
    log_action(db, "api_token", t.id, "SCOPES", user_id=user.id, field="scopes",
               old_value=", ".join(before), new_value=", ".join(t.scopes))
    db.commit()
    return _out(t)


@router.post("/{token_id}/revoke")
def revoke_token(token_id: int, db: Session = Depends(get_db), user: User = Depends(require_admin)):
    t = db.get(ApiToken, token_id)
    if t is None or t.deleted_at is not None:
        raise HTTPException(404, "Token not found")
    t.active = False
    log_action(db, "api_token", t.id, "REVOKE", user_id=user.id)
    db.commit()
    return _out(t)


@router.delete("/{token_id}")
def delete_token(token_id: int, db: Session = Depends(get_db), user: User = Depends(require_admin)):
    t = db.get(ApiToken, token_id)
    if t is None or t.deleted_at is not None:
        raise HTTPException(404, "Token not found")
    t.deleted_at = datetime.now(timezone.utc)
    t.active = False
    log_action(db, "api_token", t.id, "DELETE", user_id=user.id)
    db.commit()
    return {"ok": True}
