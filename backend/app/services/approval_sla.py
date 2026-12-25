"""Approval deadlines: starting the clock, and doing something when it runs out.

An approval policy stage can carry ``sla_days`` — "Legal must decide within
three days". Until this module existed that number was stored, returned by the
API and read by nothing: no deadline was computed, nobody was reminded, nothing
was escalated and no report counted a breach. An administrator configured a
commitment and the system quietly declined to keep it, which is worse than
having no field at all — the field is a promise that somebody is watching.

Three decisions worth stating, because each is a place this could be got wrong:

**The clock starts when the gate opens, not when the draft is raised.** Stages
run in order bands, and a stage in a later band cannot be answered while an
earlier one is open. Measuring from the request would hold an approver to a
deadline that was running while the work sat on somebody else's desk, and the
measure would be describing the queue rather than the approver.

**The deadline is stamped, not computed on read.** Editing the policy must not
move the deadline under approvals already in flight. The SLA somebody was given
when the gate opened is the one they are held to; the next draft gets the new
one.

**Overdue reminds daily, escalates once.** A reminder every day is the point —
the thing is still not done. An escalation every day is noise that teaches
people to filter the sender, so the people above the approver hear once.
"""
from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy.orm import Session

from ..models import Approval, ApprovalStatus, ContractDraft, User, UserRole, utcnow

log = logging.getLogger(__name__)


def _aware(value: datetime | None) -> datetime | None:
    """Read a stored timestamp back as UTC-aware.

    SQLite hands back a naive datetime where Postgres gives an aware one, so
    comparing a stored deadline against utcnow() raises on one dialect and works
    on the other. Everything here is written in UTC, so a naive value read back
    is UTC that has lost its label. Same helper, same reason, as the ones in
    collaboration.py and word_addin.py.
    """
    if value is None:
        return None
    return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)


def stamp_activation(db: Session, approval: Approval, sla_days, now=None) -> bool:
    """Start the clock on a gate that has just become decidable.

    Idempotent: a gate is activated once. Returns True if this call started it,
    so callers can tell a fresh activation from a no-op.
    """
    if approval.activated_at is not None:
        return False
    moment = now or utcnow()
    approval.activated_at = moment
    try:
        days = int(sla_days) if sla_days not in (None, "") else 0
    except (TypeError, ValueError):
        days = 0
    # No SLA configured is not a deadline of zero. It means this stage is not
    # measured, and due_at stays null so nothing ever reports it as late.
    approval.due_at = moment + timedelta(days=days) if days > 0 else None
    return True


def is_overdue(approval: Approval, now=None) -> bool:
    if approval.status != ApprovalStatus.PENDING or approval.due_at is None:
        return False
    return _aware(approval.due_at) < (now or utcnow())


def _approver_users(db: Session, role_name: str) -> list[User]:
    """Everybody who could decide a gate needing ``role_name``.

    Administrators are included because they can decide any gate — so leaving
    them out of the reminder would be describing a different rule from the one
    the decision endpoint enforces.
    """
    from ..api.esign_api import _stage_role

    roles = {UserRole.ADMIN, UserRole.SUPER_ADMIN, _stage_role(role_name)}
    return (
        db.query(User)
        .filter(User.role.in_(list(roles)), User.is_active.is_(True), User.deleted_at.is_(None))
        .all()
    )


def sweep(db: Session, now=None) -> dict:
    """Start clocks that should be running, and chase the ones that have run out.

    Returns a summary for the log and for the scheduler's status panel:
    ``{"activated": n, "reminded": n, "escalated": n, "overdue": n}``.
    """
    from ..api.esign_api import _approvals_state
    from .user_notifications import create_notification

    moment = now or utcnow()
    counts = {"activated": 0, "reminded": 0, "escalated": 0, "overdue": 0}

    pending = (
        db.query(Approval)
        .filter(Approval.status == ApprovalStatus.PENDING)
        .all()
    )
    if not pending:
        return counts

    by_draft: dict[int, list[Approval]] = {}
    for a in pending:
        by_draft.setdefault(a.draft_id, []).append(a)

    for draft_id, approvals in by_draft.items():
        draft = db.get(ContractDraft, draft_id)
        if draft is None:
            continue
        # The same state the drafting screen shows, so "active" here and "the
        # button is enabled" there can never disagree.
        state = {s["gate"]: s for s in _approvals_state(db, draft)["required"]}

        for appr in approvals:
            stage = state.get(appr.gate)
            if stage is None or not stage.get("active"):
                continue            # an earlier band is still open; not their turn
            if stamp_activation(db, appr, stage.get("sla_days"), now=moment):
                counts["activated"] += 1
            if not is_overdue(appr, now=moment):
                continue

            counts["overdue"] += 1
            late = (moment - _aware(appr.due_at)).days
            title = draft.title or f"draft #{draft.id}"
            link = f"/authoring/drafts/{draft.id}"

            # Daily, because it is still not done.
            if appr.reminded_at is None or (moment - _aware(appr.reminded_at)) >= timedelta(hours=20):
                for u in _approver_users(db, stage.get("approver_role") or "APPROVER"):
                    create_notification(
                        db, u.id, "approval",
                        f"Overdue: the “{stage.get('name') or appr.gate}” approval for "
                        f"“{title}” was due {late} day(s) ago.", link)
                appr.reminded_at = moment
                counts["reminded"] += 1

            # Once, because the people above the approver do not need it daily.
            if appr.escalated_at is None:
                admins = (
                    db.query(User)
                    .filter(User.role.in_([UserRole.ADMIN, UserRole.SUPER_ADMIN]),
                            User.is_active.is_(True), User.deleted_at.is_(None))
                    .all()
                )
                for u in admins:
                    create_notification(
                        db, u.id, "approval",
                        f"Escalation: “{stage.get('name') or appr.gate}” on “{title}” has been "
                        f"overdue for {late} day(s) and is still undecided.", link)
                appr.escalated_at = moment
                counts["escalated"] += 1

    log.info("Approval SLA sweep: %s", counts)
    return counts


def overdue_report(db: Session, now=None) -> list[dict]:
    """Every approval past its deadline, for the dashboard and the reports.

    Ordered by how late, worst first — an approval three weeks overdue and one
    an hour overdue are not the same problem, and a list sorted by draft would
    bury the first among the second.
    """
    from ..api.esign_api import _approvals_state

    moment = now or utcnow()
    rows = []
    pending = db.query(Approval).filter(Approval.status == ApprovalStatus.PENDING).all()
    by_draft: dict[int, list[Approval]] = {}
    for a in pending:
        by_draft.setdefault(a.draft_id, []).append(a)

    for draft_id, approvals in by_draft.items():
        draft = db.get(ContractDraft, draft_id)
        if draft is None:
            continue
        state = {s["gate"]: s for s in _approvals_state(db, draft)["required"]}
        for appr in approvals:
            if not is_overdue(appr, now=moment):
                continue
            stage = state.get(appr.gate) or {}
            rows.append({
                "approval_id": appr.id,
                "draft_id": draft.id,
                "draft_title": draft.title,
                "gate": appr.gate,
                "stage_name": stage.get("name") or appr.gate,
                "approver_role": stage.get("approver_role"),
                "due_at": appr.due_at.isoformat() if appr.due_at else None,
                "days_overdue": (moment - _aware(appr.due_at)).days if appr.due_at else 0,
                "escalated": appr.escalated_at is not None,
            })
    rows.sort(key=lambda r: r["days_overdue"], reverse=True)
    return rows
