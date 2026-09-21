"""Rehearse a reminder-rule change before it reaches a counterparty.

Read-only by construction: every endpoint here reads the register, evaluates
the real engine against it, and returns what *would* happen. Nothing is saved
and nothing is sent, including the proposed rule itself, which exists only for
the length of the request.

See `services/rehearsal.py` for why this is a rehearsal rather than a copy of
the database.
"""
from datetime import date

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from ..auth import require_admin
from ..database import get_db
from ..models import User
from ..services import rehearsal

router = APIRouter(prefix="/rehearsal", tags=["rehearsal"])


class ProposedRuleIn(BaseModel):
    """A rule as it stands on the administrator's screen, saved or not."""

    offsets: list[int] = Field(default_factory=list)
    periodicity_days: int | None = None
    post_expiry_days: int | None = None
    escalation_after: int | None = None
    escalation_email: str | None = None
    channels: list[str] = Field(default_factory=lambda: ["email"])
    department_ids: list[int] = Field(default_factory=list)
    id: int | None = None
    name: str = "(proposed)"


class RehearseIn(BaseModel):
    start: date | None = None
    days: int = 1
    rule: ProposedRuleIn | None = None


@router.post("/reminders")
def rehearse_reminders(
    payload: RehearseIn,
    db: Session = Depends(get_db),
    _: User = Depends(require_admin),
):
    """What the nightly run would do, and what a proposed rule would change.

    With no `rule`, this is "show me tonight" — the sends the engine would make
    today, to which addresses. With one, the response also carries the sends
    that would appear, vanish, and the addresses that would start hearing from
    us for the first time.
    """
    proposed = None
    if payload.rule is not None:
        proposed = rehearsal.ProposedRule(**payload.rule.model_dump())
    result = rehearsal.rehearse(
        db, start=payload.start, days=payload.days, proposed=proposed,
    )
    if proposed is not None:
        result["departments"] = rehearsal.departments_affected(db, proposed)
    # Deliberately no audit entry and no commit: looking is not an action, and
    # a rehearsal that wrote to the database would not be one.
    return result
