"""Rehearse a configuration change before it reaches anybody.

The thing an administrator cannot undo in this system is an email. Change a
reminder rule mapped to a department with four hundred contracts and the next
nightly run tells four hundred counterparties something; there is no recalling
it, and until now there was no way to look first. Everything else an admin can
change — a custom field, a template, a page permission — is visible on screen
and reversible by changing it back.

So this is not a copy of the database to play in. A parallel environment would
double the storage on an air-gapped box, need its own migrations, and still not
answer the question being asked, which is always some form of *what goes out
tonight, and to whom*. This answers that, against the real register, and sends
nothing.

**It shares the engine rather than describing it.** `reminders.due_contracts`
decides which contracts fire; `run_daily_check` sends those, and this displays
them. A rehearsal that reimplemented the selection would agree with the real
run until the day somebody edited one of the two copies — and the only reason
to show an administrator a rehearsal is so they can trust it.

Nothing here commits. The proposed rule is never saved: it is held in memory,
handed to `due_contracts` as a substitute resolver, and dropped.
"""
import logging
from dataclasses import dataclass, field
from datetime import date, timedelta

from sqlalchemy.orm import Session

from ..models import Contract, Department, ReminderLog, ReminderRule, RuleDepartmentMap
from .reminders import due_contracts, resolve_recipients, resolve_rule

log = logging.getLogger(__name__)

# A rehearsal walks every day in the window, so the window is bounded. A year
# of daily evaluation over a large register is slow enough to look broken.
MAX_DAYS = 120


@dataclass
class ProposedRule:
    """A rule as the administrator has it on screen, saved or not.

    Only the fields that change what fires or who hears about it. `id` is set
    when an existing rule is being edited, so the rehearsal can tell which
    saved rule this replaces.
    """

    offsets: list[int] = field(default_factory=list)
    periodicity_days: int | None = None
    post_expiry_days: int | None = None
    escalation_after: int | None = None
    escalation_email: str | None = None
    channels: list[str] = field(default_factory=lambda: ["email"])
    department_ids: list[int] = field(default_factory=list)
    id: int | None = None
    name: str = "(proposed)"

    def as_rule(self) -> ReminderRule:
        """A detached ReminderRule the engine can read.

        Not added to the session: `due_contracts` only reads attributes off it,
        and an accidental flush of a half-built rule would write a rule nobody
        asked to save.
        """
        return ReminderRule(
            id=self.id,
            name=self.name,
            offsets=list(self.offsets or []),
            periodicity_days=self.periodicity_days,
            post_expiry_days=self.post_expiry_days,
            escalation_after=self.escalation_after,
            escalation_email=self.escalation_email,
            channels=list(self.channels or ["email"]),
        )


def _proposed_resolver(db: Session, proposed: ProposedRule):
    """Resolve rules as they would be *after* the proposal is saved.

    A contract in one of the proposal's departments gets the proposed rule;
    every other contract keeps whatever it has now. A contract that carries its
    own offsets keeps them either way — a per-contract override outranks the
    rule, which is exactly the case an administrator forgets when they expect a
    rule change to reach everything.
    """
    wanted = {int(d) for d in (proposed.department_ids or [])}
    rule = proposed.as_rule()

    def resolve(contract: Contract) -> ReminderRule | None:
        if contract.department_id is not None and contract.department_id in wanted:
            return rule
        current = resolve_rule(db, contract)
        # The proposal takes this rule's place, so departments that used to map
        # to it and are no longer in the proposal fall back to no rule at all.
        if current is not None and proposed.id is not None and current.id == proposed.id:
            return None
        return current

    return resolve


def _escalation_for(db: Session, contract: Contract, rule: ReminderRule | None) -> dict:
    """Whether this send would copy the escalation contact, and why.

    Mirrors `send_contract_reminder`'s decision. It is read-only there too — a
    count of prior sends — so reading it here changes nothing.
    """
    after = (
        contract.escalation_after
        if contract.escalation_after is not None
        else (rule.escalation_after if rule else None)
    )
    email = contract.escalation_email or (rule.escalation_email if rule else None)
    if not after or not email:
        return {"would_escalate": False, "escalation_email": None, "prior_sent": None}
    prior = (
        db.query(ReminderLog)
        .filter(ReminderLog.contract_id == contract.sr_no)
        .filter(ReminderLog.delivery_status == "SENT")
        .count()
    )
    return {
        "would_escalate": bool(prior >= after and not contract.reminders_acknowledged),
        "escalation_email": email,
        "prior_sent": prior,
    }


def _entry(db: Session, contract: Contract, rule: ReminderRule | None, days_remaining: int,
           on: date) -> dict:
    recipients, primary = resolve_recipients(db, contract)
    esc = _escalation_for(db, contract, rule)
    return {
        "date": on.isoformat(),
        "sr_no": contract.sr_no,
        # counterparty_name, not signing_entity: the latter is *our* entity.
        "counterparty": contract.counterparty_name,
        "department": contract.department.name if contract.department else None,
        "end_date": contract.end_date.isoformat() if contract.end_date else None,
        "days_remaining": days_remaining,
        "rule": rule.name if rule else None,
        "uses_contract_offsets": bool(contract.custom_offsets),
        # The addresses, not a count. "12 reminders will be sent" is not the
        # thing anybody is nervous about; "to whom" is.
        "recipients": recipients,
        "primary_recipient": primary,
        # A contract with no recipients is logged as SKIPPED by the real run
        # and sends nothing. Worth surfacing: it looks like coverage and is not.
        "would_send": bool(recipients),
        **esc,
        "channels": list(rule.channels or ["email"]) if rule else ["email"],
    }


def rehearse(
    db: Session,
    *,
    start: date | None = None,
    days: int = 1,
    proposed: ProposedRule | None = None,
) -> dict:
    """What the reminder engine would do over `days` days from `start`.

    With `proposed`, the run is evaluated as though that rule were saved, and
    the result carries a comparison against the configuration as it stands.
    """
    start = start or date.today()
    days = max(1, min(int(days or 1), MAX_DAYS))

    def walk(resolver) -> list[dict]:
        out: list[dict] = []
        for offset in range(days):
            on = start + timedelta(days=offset)
            for contract, rule, remaining in due_contracts(db, on, rule_for=resolver):
                out.append(_entry(db, contract, rule, remaining, on))
        return out

    current = walk(None)
    result = {
        "start": start.isoformat(),
        "days": days,
        "current": current,
        "current_count": len(current),
        "sending_count": sum(1 for e in current if e["would_send"]),
        "silent_count": sum(1 for e in current if not e["would_send"]),
        "recipients": sorted({r for e in current if e["would_send"] for r in e["recipients"]}),
    }

    if proposed is None:
        return result

    after = walk(_proposed_resolver(db, proposed))
    # Compare on (contract, date): the question is which sends appear, vanish
    # or move, not how the totals differ. Two changes that cancel out in a
    # count are still two changes.
    key = lambda e: (e["sr_no"], e["date"])  # noqa: E731
    before_keys = {key(e) for e in current}
    after_keys = {key(e) for e in after}
    result["proposed"] = {
        "entries": after,
        "count": len(after),
        "sending_count": sum(1 for e in after if e["would_send"]),
        "added": [e for e in after if key(e) not in before_keys],
        "removed": [e for e in current if key(e) not in after_keys],
        "recipients": sorted({r for e in after if e["would_send"] for r in e["recipients"]}),
    }
    result["proposed"]["new_recipients"] = sorted(
        set(result["proposed"]["recipients"]) - set(result["recipients"])
    )
    return result


def departments_affected(db: Session, proposed: ProposedRule) -> list[dict]:
    """Which departments the proposal takes over, and what they use today.

    An administrator mapping a rule to a department is usually unaware it
    already has one; this says whose rule is being replaced before it is.
    """
    out = []
    for dept_id in {int(d) for d in (proposed.department_ids or [])}:
        dept = db.get(Department, dept_id)
        if dept is None:
            continue
        mapping = (
            db.query(RuleDepartmentMap)
            .filter(RuleDepartmentMap.department_id == dept_id)
            .first()
        )
        existing = db.get(ReminderRule, mapping.rule_id) if mapping else None
        out.append({
            "department_id": dept_id,
            "department": dept.name,
            "current_rule": existing.name if existing else None,
            "replaced": bool(existing and existing.id != proposed.id),
            "contracts": (
                db.query(Contract)
                .filter(Contract.department_id == dept_id)
                .filter(Contract.deleted_at.is_(None))
                .count()
            ),
        })
    return sorted(out, key=lambda d: d["department"])
