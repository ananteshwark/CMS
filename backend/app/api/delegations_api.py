"""Cover for an approver while they are away.

Deliberately not behind a page guard: this is somebody arranging their own
absence, and the person who most needs it is the one about to stop being here.
"""
from datetime import date

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ..audit import log_action
from ..auth import get_current_user, user_roles
from ..database import get_db
from ..models import ApprovalDelegation, User, UserRole, utcnow
from ..services.delegation import overlapping

router = APIRouter(prefix="/delegations", tags=["delegations"])


class DelegationIn(BaseModel):
    delegate_id: int
    starts_on: date
    ends_on: date
    reason: str | None = None
    # Admins arranging cover for somebody else; everyone else covers only
    # themselves, which the endpoint enforces rather than trusting.
    delegator_id: int | None = None


def _out(db: Session, d: ApprovalDelegation) -> dict:
    delegator = db.get(User, d.delegator_id)
    delegate = db.get(User, d.delegate_id)
    today = date.today()
    return {
        "id": d.id,
        "delegator_id": d.delegator_id,
        "delegator_name": delegator.name if delegator else None,
        "delegate_id": d.delegate_id,
        "delegate_name": delegate.name if delegate else None,
        "starts_on": d.starts_on.isoformat(),
        "ends_on": d.ends_on.isoformat(),
        "reason": d.reason,
        "revoked": d.revoked_at is not None,
        "active": (d.revoked_at is None and d.starts_on <= today <= d.ends_on),
    }


def _is_admin(user: User) -> bool:
    return bool(user_roles(user) & {UserRole.ADMIN, UserRole.SUPER_ADMIN})


@router.get("")
def list_delegations(all_users: bool = False, db: Session = Depends(get_db),
                     user: User = Depends(get_current_user)):
    """Mine by default; every one of them for an administrator who asks.

    Both directions are returned — cover I have arranged, and cover I have been
    given — because somebody who has been made a stand-in without being told is
    exactly the person who needs to see it.
    """
    q = db.query(ApprovalDelegation)
    if not (all_users and _is_admin(user)):
        q = q.filter(
            (ApprovalDelegation.delegator_id == user.id)
            | (ApprovalDelegation.delegate_id == user.id)
        )
    rows = q.order_by(ApprovalDelegation.starts_on.desc()).all()
    return {"delegations": [_out(db, d) for d in rows]}


@router.post("")
def create_delegation(payload: DelegationIn, db: Session = Depends(get_db),
                      user: User = Depends(get_current_user)):
    delegator_id = user.id
    if payload.delegator_id is not None and payload.delegator_id != user.id:
        if not _is_admin(user):
            raise HTTPException(403, "Only an administrator can arrange cover for somebody else.")
        delegator_id = payload.delegator_id

    if payload.delegate_id == delegator_id:
        raise HTTPException(400, "Somebody cannot be their own cover.")
    delegate = db.get(User, payload.delegate_id)
    if delegate is None or not delegate.is_active or delegate.deleted_at is not None:
        raise HTTPException(400, "That person is not an active user.")
    if payload.ends_on < payload.starts_on:
        raise HTTPException(400, "The cover ends before it starts.")

    clash = overlapping(db, delegator_id, payload.starts_on, payload.ends_on)
    if clash is not None:
        other = db.get(User, clash.delegate_id)
        raise HTTPException(
            409,
            f"{(other.name if other else 'Somebody')} already covers these dates "
            f"({clash.starts_on} to {clash.ends_on}). Revoke that one first.")

    d = ApprovalDelegation(
        delegator_id=delegator_id, delegate_id=payload.delegate_id,
        starts_on=payload.starts_on, ends_on=payload.ends_on,
        reason=(payload.reason or "").strip() or None, created_by_id=user.id)
    db.add(d)
    db.flush()
    log_action(db, "approval_delegation", d.id, "CREATE", user_id=user.id,
               new_value=f"{delegator_id}->{payload.delegate_id} "
                         f"{payload.starts_on}..{payload.ends_on}")
    db.commit()
    return _out(db, d)


@router.delete("/{delegation_id}")
def revoke_delegation(delegation_id: int, db: Session = Depends(get_db),
                      user: User = Depends(get_current_user)):
    """End it now. Revoked, never deleted — the decisions taken under it are
    explained by it, and removing the row leaves them unexplained."""
    d = db.get(ApprovalDelegation, delegation_id)
    if d is None:
        raise HTTPException(404, "Delegation not found")
    if d.delegator_id != user.id and not _is_admin(user):
        raise HTTPException(403, "Only the person who arranged it, or an administrator, "
                                 "can end it.")
    if d.revoked_at is None:
        d.revoked_at = utcnow()
        log_action(db, "approval_delegation", d.id, "REVOKE", user_id=user.id)
        db.commit()
    return _out(db, d)
