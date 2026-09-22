"""What a contract says now, after everything that has been agreed since.

Before this, an amendment was one of two things and neither answered the
question. Uploaded as an attachment it changed nothing — the register went on
reporting the original value and the original end date, and the effective value
after three amendments could only be had by opening three PDFs and doing the
arithmetic by hand. Authored in the drafting module it became a second contract
in the same renewal thread, which is worse: the money is now counted twice in
every portfolio total, two rows compete to be the current agreement, and the
expiry reminder fires on whichever end date happens to be on the row it found.

An amendment here is a dated record of which terms it changed. Three judgements
decide how it behaves, and each is a place this goes wrong quietly.

**The change is applied to the contract, not resolved on every read.**
``hierarchy.effective_terms`` made the opposite call for terms inherited from a
master agreement, and for good reason: the master is a *different* contract,
its terms are borrowed, and it can change independently, so copying them would
go stale. An amendment is not borrowed. It is a change to this contract, agreed
and signed, and after it takes effect the register should say what the contract
now says. Resolving at read time instead would leave every existing reader
wrong — the expiry scan, the portfolio totals, the exports, the search index —
and each would have to be found and rewritten to ask a question it does not
currently know to ask. The amendment row keeps the provenance the column loses:
it records what the value was before it, so the history is not destroyed by
being applied.

**The effective date decides when, not the signature date.** An amendment
signed in March to take effect in April is not true in March, and applying it on
signature would move an end date or a value a month early. Future-dated
amendments are executed and wait; the nightly sweep applies them on the day.

**Voiding undoes only what nothing else has changed since.** Restoring the
recorded ``from`` value unconditionally would be wrong the moment a later
amendment touched the same field: reverting Amendment 1 would silently throw
away Amendment 2's value and leave the contract stating a figure nobody ever
agreed. So a void restores a field only where the contract still holds exactly
what this amendment set, and says plainly which fields it therefore left alone.
"""
from __future__ import annotations

import logging
from datetime import date, datetime

from sqlalchemy.orm import Session

from ..models import Contract, ContractAmendment, utcnow

log = logging.getLogger(__name__)

DRAFT = "DRAFT"
EXECUTED = "EXECUTED"
VOID = "VOID"

#: The terms an amendment may change, and how to read a submitted value back
#: into the column's type.
#:
#: Deliberately absent: the vendor, the signing entity and the signing
#: authorities. Changing who the agreement is *with* is a novation, not an
#: amendment — a different document, usually a three-way one, and letting it in
#: here would quietly rewrite the counterparty on a signed contract. Also absent
#: is the currency: an amendment that changed it would reinterpret the value
#: rather than restate it, turning ₹500,000 into $500,000 with no arithmetic
#: anywhere. And the start date, because a contract does not retroactively begin
#: somewhere else.
AMENDABLE_FIELDS: dict[str, str] = {
    "contract_value": "number",
    "end_date": "date",
    "contract_tenure": "text",
    "payment_term": "text",
    "notice_period": "text",
    "contract_service": "text",
    "service_summary": "text",
    "location": "text",
    "line_items": "list",
    "phi_shared": "bool",
}


class AmendmentError(Exception):
    """The amendment cannot be made, with a reason a person can act on."""


def _as_date(value):
    if value in (None, ""):
        return None
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    return date.fromisoformat(str(value)[:10])


def coerce(field: str, value):
    """Read a submitted value into the type its column expects.

    Amendments arrive as JSON, so a date is a string and a number may be one.
    Storing "2027-03-31" into a Date column works on SQLite's type affinity and
    fails on Postgres, which is exactly the class of bug that only shows up in
    production.
    """
    kind = AMENDABLE_FIELDS.get(field)
    if kind is None:
        raise AmendmentError(f"“{field}” is not a term an amendment can change.")
    if value in (None, ""):
        return None
    try:
        if kind == "date":
            return _as_date(value)
        if kind == "number":
            return float(value)
        if kind == "bool":
            return value if isinstance(value, bool) else str(value).lower() in ("true", "1", "yes")
        if kind == "list":
            if not isinstance(value, list):
                raise AmendmentError(f"“{field}” must be a list.")
            return value
        return str(value)
    except AmendmentError:
        raise
    except (TypeError, ValueError) as exc:
        raise AmendmentError(f"“{field}”: {exc}") from exc


def _readable(value):
    """A JSON-safe copy of a column value, in the same shape ``coerce`` produces.

    Same shape matters more than it looks: ``revert`` decides whether to restore
    a field by comparing what the contract holds now against what this amendment
    set it to. contract_value is a Numeric, so it reads back as a Decimal while
    the amendment stored a float — leave that unnormalised and the two never
    compare equal, and a void silently restores nothing while reporting success.
    """
    from decimal import Decimal

    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, (str, int, float, list, dict)):
        return value
    return str(value)


def next_number(db: Session, contract_id: int) -> int:
    """One past the highest ever used on this contract, including voided ones.

    Reusing the number of a voided amendment would make "Amendment No. 2" mean
    two different documents, and people cite these numbers in correspondence.
    """
    rows = (db.query(ContractAmendment.number)
              .filter(ContractAmendment.contract_id == contract_id).all())
    return max((r[0] or 0) for r in rows) + 1 if rows else 1


def validate_changes(changes: dict) -> dict:
    """Check and coerce a submitted change set, or say what is wrong with it."""
    if not isinstance(changes, dict) or not changes:
        raise AmendmentError("An amendment has to change at least one term.")
    unknown = sorted(set(changes) - set(AMENDABLE_FIELDS))
    if unknown:
        raise AmendmentError(
            "An amendment cannot change " + ", ".join(f"“{u}”" for u in unknown) +
            ". Changing the counterparty or the currency is a new agreement, "
            "not an amendment to this one.")
    # Stored in the same {from, to} shape it will have once applied, so the row
    # a screen reads has one shape whatever state it is in. `from` waits until
    # apply time, when it is actually true.
    return {f: {"from": None, "to": _readable(coerce(f, v))} for f, v in changes.items()}


def is_due(amendment: ContractAmendment, on: date | None = None) -> bool:
    """Should this amendment be in force as of ``on``?"""
    if amendment.status != EXECUTED or amendment.applied_at is not None:
        return False
    if amendment.effective_date is None:
        return True          # no date given means it applies as soon as signed
    return _as_date(amendment.effective_date) <= (on or date.today())


def apply(db: Session, amendment: ContractAmendment, on: date | None = None) -> dict:
    """Write an executed amendment's terms onto the contract.

    Idempotent: an amendment is applied once, and ``applied_at`` is what says
    so. Returns the change set actually written, with each ``from`` captured
    here rather than when the amendment was drafted — the contract may have
    moved in between, and a stale ``from`` would misreport the history the row
    exists to keep.
    """
    if amendment.applied_at is not None:
        return amendment.changes or {}
    contract = db.get(Contract, amendment.contract_id)
    if contract is None:
        raise AmendmentError("The contract this amends no longer exists.")

    written: dict[str, dict] = {}
    for field, spec in (amendment.changes or {}).items():
        if field not in AMENDABLE_FIELDS:
            continue
        new = coerce(field, spec.get("to") if isinstance(spec, dict) else spec)
        before = _readable(getattr(contract, field, None))
        setattr(contract, field, new)
        written[field] = {"from": before, "to": _readable(new)}

    amendment.changes = written
    amendment.applied_at = utcnow()
    log.info("Amendment #%s applied to contract %s: %s",
             amendment.number, contract.sr_no, ", ".join(written))
    return written


def revert(db: Session, amendment: ContractAmendment) -> tuple[list[str], list[str]]:
    """Undo what this amendment did, where nothing has changed it since.

    Returns ``(restored, left_alone)``. A field is restored only where the
    contract still holds exactly what this amendment set it to; where a later
    amendment (or an editor) has moved it on, restoring would throw that change
    away and leave the contract stating a figure nobody agreed, so it is left as
    it is and named in the second list for whoever has to sort it out.
    """
    contract = db.get(Contract, amendment.contract_id)
    restored: list[str] = []
    left: list[str] = []
    if contract is None or amendment.applied_at is None:
        return restored, left

    for field, spec in (amendment.changes or {}).items():
        if field not in AMENDABLE_FIELDS or not isinstance(spec, dict):
            continue
        current = _readable(getattr(contract, field, None))
        if current != spec.get("to"):
            left.append(field)
            continue
        setattr(contract, field, coerce(field, spec.get("from")))
        restored.append(field)
    amendment.applied_at = None
    return restored, left


def sweep(db: Session, on: date | None = None) -> dict:
    """Apply every executed amendment whose effective date has arrived.

    Runs nightly next to the other scheduled jobs. An amendment with no
    effective date is applied when it is executed and never reaches here; this
    is only for the ones agreed in advance.
    """
    today = on or date.today()
    due = (db.query(ContractAmendment)
             .filter(ContractAmendment.status == EXECUTED,
                     ContractAmendment.applied_at.is_(None))
             .all())
    applied = 0
    for a in due:
        if not is_due(a, today):
            continue
        try:
            apply(db, a, on=today)
            applied += 1
        except AmendmentError:
            log.exception("Could not apply amendment #%s on contract %s",
                          a.number, a.contract_id)
    if applied:
        log.info("Amendment sweep applied %s amendment(s)", applied)
    return {"applied": applied, "considered": len(due)}


def history(db: Session, contract: Contract) -> list[dict]:
    """Every amendment on a contract, oldest first, for the record screen.

    Voided ones are included rather than hidden. An amendment that was signed
    and then withdrawn is part of what happened to this contract, and a history
    that quietly omits it is the kind of tidiness that loses arguments later.
    """
    rows = (db.query(ContractAmendment)
              .filter(ContractAmendment.contract_id == contract.sr_no)
              .order_by(ContractAmendment.number)
              .all())
    return [as_dict(a) for a in rows]


def as_dict(a: ContractAmendment) -> dict:
    return {
        "id": a.id,
        "contract_id": a.contract_id,
        "number": a.number,
        "title": a.title,
        "reason": a.reason,
        "effective_date": a.effective_date.isoformat() if a.effective_date else None,
        "signed_date": a.signed_date.isoformat() if a.signed_date else None,
        "changes": a.changes or {},
        "status": a.status,
        # "Signed, waiting for its effective date" is a state people ask about,
        # and it is not visible from the status alone.
        "in_force": a.applied_at is not None,
        "pending_effective": (a.status == EXECUTED and a.applied_at is None),
        "applied_at": a.applied_at.isoformat() if a.applied_at else None,
        "voided_at": a.voided_at.isoformat() if a.voided_at else None,
        "void_reason": a.void_reason,
        "attachment_id": a.attachment_id,
        "created_at": a.created_at.isoformat() if a.created_at else None,
    }
