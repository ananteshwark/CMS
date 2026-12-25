"""Where a contract portfolio quietly loses money (R14).

"Value leakage" is the industry's word for the gap between what a contract
entitles an organisation to and what it actually gets. It is rarely one big
failure. It is a service credit nobody claimed, an auto-renewal that rolled
because the notice date passed unnoticed, an invoice paid against a contract
that ended in March. Each is small; together they are the number a CLM tool is
bought to recover.

Most of what is needed was already in this register — payment lines, end dates,
notice periods, the renewal chain. What was missing was anything that *looked*.
This looks, and states each finding as a specific sentence about a specific
contract, because "£240,000 of estimated leakage" persuades nobody and "invoice
INV-4471 was paid against contract #812, which ended on 31 March" gets acted on
the same afternoon.

Two rules the numbers follow.

*Currencies are never summed.* This install has no exchange rate, and one total
mixing rupees and dollars is worse than several honest ones — the same rule the
hierarchy roll-up follows.

*Nothing is estimated.* Every amount here is either on a payment line or
computed from a contracted credit table. There is no modelled leakage, no
assumed rate, no benchmark. A finance team will check the first three numbers
against their ledger, and one invented figure ends the conversation.
"""
from __future__ import annotations

import logging
from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal

from ..models import (
    ClaimStatus,
    Contract,
    ContractStatus,
    LifecycleStatus,
    PaymentScheduleItem,
    PaymentStatus,
    ServiceLevel,
    ServiceLevelReading,
)
from . import record_access
from .clause_attributes import attribute_value

log = logging.getLogger(__name__)

# Each category, with what it means and what to do about it. The wording is
# aimed at whoever has to act, not at whoever built it.
CATEGORIES = {
    "unclaimed_credit": (
        "Service credits earned but not claimed",
        "The contract entitles us to a credit and nobody has asked for it. "
        "Still recoverable — the claim window has not closed.",
    ),
    "expired_credit": (
        "Service credits lost to a closed claim window",
        "The credit was earned and the contract's deadline for claiming it has "
        "passed. This money is gone; it is here so the pattern can be stopped.",
    ),
    "missed_notice": (
        "Auto-renewals that rolled without a decision",
        "The notice window closed with no termination or renewal decision "
        "recorded, so the term renewed by default.",
    ),
    "payment_after_expiry": (
        "Paid against a contract that had ended",
        "A payment line falls after the contract's end date and no renewal "
        "covers it, so it was paid with no contract behind it.",
    ),
    "overspend": (
        "Spend above the contracted value",
        "Invoiced and paid lines exceed the value the contract was signed for.",
    ),
}

# How long after a contract ends a payment is still plausibly a final invoice
# for work done inside the term rather than spend with no contract behind it.
TRAILING_INVOICE_DAYS = 45


def _visible_contracts(db, user):
    return record_access.apply_visibility(
        db.query(Contract).filter(Contract.deleted_at.is_(None)), db, user)


def _finding(contract: Contract, category: str, amount, currency: str,
             detail: str, due: date | None = None) -> dict:
    return {
        "sr_no": contract.sr_no,
        "vendor": contract.vendor_name_raw,
        "contract_type": contract.contract_type,
        "category": category,
        "amount": float(amount) if amount is not None else None,
        "currency": currency,
        "detail": detail,
        "act_by": due.isoformat() if due else None,
    }


# ---------------------------------------------------------------------------
# The sources
# ---------------------------------------------------------------------------

def unclaimed_credits(db, user) -> list[dict]:
    """Credits earned, split by whether they can still be claimed."""
    visible = {c.sr_no: c for c in _visible_contracts(db, user).all()}
    if not visible:
        return []
    rows = (
        db.query(ServiceLevelReading, ServiceLevel)
        .join(ServiceLevel, ServiceLevel.id == ServiceLevelReading.service_level_id)
        .filter(ServiceLevelReading.deleted_at.is_(None),
                ServiceLevel.deleted_at.is_(None),
                ServiceLevel.contract_id.in_(visible.keys()),
                ServiceLevelReading.claim_status.in_(
                    [ClaimStatus.CLAIMABLE, ClaimStatus.EXPIRED]))
        .all()
    )
    out = []
    for reading, level in rows:
        contract = visible[level.contract_id]
        expired = reading.claim_status is ClaimStatus.EXPIRED
        shortfall = (f"{reading.value}{level.unit} against a target of "
                     f"{level.target}{level.unit}")
        detail = (f"{level.name} was {shortfall} in "
                  f"{reading.period_start:%B %Y}.")
        if reading.credit_amount is None:
            detail += (f" The contract sets a credit of {reading.credit_pct}% but no "
                       f"period fee is recorded here, so the amount cannot be stated.")
        out.append(_finding(
            contract, "expired_credit" if expired else "unclaimed_credit",
            reading.credit_amount, reading.currency or level.currency, detail,
            due=None if expired else reading.claim_by))
    return out


def missed_notice(db, user, today: date | None = None) -> list[dict]:
    """Auto-renewing contracts whose notice window closed with nothing decided.

    The cost is not on any invoice — it is another term of a contract somebody
    might not have wanted — so no amount is claimed here. The annual value is
    reported as context, clearly labelled, rather than added to a recovery
    total it does not belong in.
    """
    today = today or date.today()
    findings = []
    for contract in _visible_contracts(db, user).filter(
            Contract.status == ContractStatus.VALIDATED,
            Contract.end_date.isnot(None)).all():
        attrs = contract.clause_attributes or {}
        # Read through the accessor: the column stores each attribute as
        # {"value": …, "evidence": …}, and reading it directly compares a dict
        # against True, which is quietly always false.
        if not _truthy(attribute_value(attrs, "auto_renews")):
            continue
        notice_days = _int_or_none(attribute_value(attrs, "notice_days"))
        if not notice_days:
            continue
        deadline = contract.end_date - timedelta(days=notice_days)
        if deadline > today or contract.end_date < today - timedelta(days=365):
            # Not yet due, or so long ago that it is history rather than a
            # finding somebody can still act on.
            continue
        if _renewal_decided(db, contract):
            continue
        findings.append(_finding(
            contract, "missed_notice", None, contract.currency or "",
            f"Auto-renews, with {notice_days} days' notice required. The window "
            f"closed on {deadline:%d %b %Y} and no renewal or termination decision "
            f"is recorded. Annual value "
            f"{contract.currency or ''} {contract.contract_value or '—'}.",
            due=contract.end_date))
    return findings


def _renewal_decided(db, contract: Contract) -> bool:
    """Has somebody actually decided about this contract's next term?

    A successor in the renewal chain, or a contract that is no longer simply
    running, both count — the question is whether a person engaged with it, not
    which way they went.
    """
    if contract.lifecycle_status in (LifecycleStatus.TERMINATED, LifecycleStatus.RENEWED):
        return True
    if contract.status in (ContractStatus.ARCHIVED, ContractStatus.REJECTED):
        return True
    successor = (
        db.query(Contract.sr_no)
        .filter(Contract.renews_contract_id == contract.sr_no,
                Contract.deleted_at.is_(None))
        .first()
    )
    return successor is not None


def payments_after_expiry(db, user, today: date | None = None) -> list[dict]:
    """Money going out against a contract that had already ended."""
    today = today or date.today()
    visible = {c.sr_no: c for c in _visible_contracts(db, user)
               .filter(Contract.end_date.isnot(None)).all()}
    if not visible:
        return []
    rows = (
        db.query(PaymentScheduleItem)
        .filter(PaymentScheduleItem.deleted_at.is_(None),
                PaymentScheduleItem.contract_id.in_(visible.keys()),
                PaymentScheduleItem.status.in_([PaymentStatus.INVOICED, PaymentStatus.PAID]))
        .all()
    )
    out = []
    for item in rows:
        contract = visible[item.contract_id]
        when = item.paid_date or item.due_date
        if when is None or when <= contract.end_date + timedelta(days=TRAILING_INVOICE_DAYS):
            continue
        if _renewal_covers(db, contract, when):
            continue
        reference = item.invoice_reference or item.po_reference or item.description or "a line"
        out.append(_finding(
            contract, "payment_after_expiry", item.amount,
            item.currency or contract.currency or "",
            f"{reference} is dated {when:%d %b %Y}, after the contract ended on "
            f"{contract.end_date:%d %b %Y}, and no renewal covers that date.",
            due=None))
    return out


def _renewal_covers(db, contract: Contract, when: date) -> bool:
    """Is there a successor contract that was running on that date?

    Without this, every organisation that renews properly would see its whole
    payment history reported as leakage — and a report that is wrong about the
    normal case is not read again.
    """
    successors = (
        db.query(Contract)
        .filter(Contract.renews_contract_id == contract.sr_no,
                Contract.deleted_at.is_(None))
        .all()
    )
    for row in successors:
        starts = row.start_date or contract.end_date
        ends = row.end_date
        if starts <= when and (ends is None or when <= ends):
            return True
    return False


def overspend(db, user) -> list[dict]:
    """Contracts billed above the value they were signed for."""
    visible = {c.sr_no: c for c in _visible_contracts(db, user)
               .filter(Contract.contract_value.isnot(None)).all()}
    if not visible:
        return []
    rows = (
        db.query(PaymentScheduleItem)
        .filter(PaymentScheduleItem.deleted_at.is_(None),
                PaymentScheduleItem.contract_id.in_(visible.keys()),
                PaymentScheduleItem.status.in_([PaymentStatus.INVOICED, PaymentStatus.PAID]))
        .all()
    )
    # Per contract *and* per currency: a contract billed in two currencies has
    # two separate questions to answer, not one meaningless sum.
    totals: dict[tuple[int, str], Decimal] = defaultdict(Decimal)
    for item in rows:
        contract = visible[item.contract_id]
        currency = item.currency or contract.currency or ""
        totals[(item.contract_id, currency)] += Decimal(str(item.amount or 0))

    out = []
    for (sr_no, currency), billed in totals.items():
        contract = visible[sr_no]
        # Only compared where the currencies agree. Billing in a currency the
        # contract was not valued in is a different finding, and reporting it as
        # overspend would be arithmetic on two unrelated numbers.
        if (contract.currency or "") != currency:
            continue
        value = Decimal(str(contract.contract_value))
        if billed <= value:
            continue
        out.append(_finding(
            contract, "overspend", billed - value, currency,
            f"Invoiced and paid lines total {currency} {billed}, against a contract "
            f"value of {currency} {value}.",
            due=None))
    return out


# ---------------------------------------------------------------------------
# Putting it together
# ---------------------------------------------------------------------------

def findings(db, user) -> list[dict]:
    rows = (unclaimed_credits(db, user) + missed_notice(db, user)
            + payments_after_expiry(db, user) + overspend(db, user))
    # Largest first within a category, so the page opens on the money.
    rows.sort(key=lambda r: (r["category"], -(r["amount"] or 0)))
    return rows


def report(db, user) -> dict:
    rows = findings(db, user)
    by_category: dict[str, dict] = {}
    for row in rows:
        bucket = by_category.setdefault(row["category"], {
            "category": row["category"],
            "label": CATEGORIES[row["category"]][0],
            "meaning": CATEGORIES[row["category"]][1],
            "count": 0,
            "by_currency": defaultdict(Decimal),
        })
        bucket["count"] += 1
        if row["amount"] is not None:
            bucket["by_currency"][row["currency"] or ""] += Decimal(str(row["amount"]))

    summary = []
    for category in CATEGORIES:
        bucket = by_category.get(category)
        if not bucket:
            continue
        summary.append({
            "category": bucket["category"], "label": bucket["label"],
            "meaning": bucket["meaning"], "count": bucket["count"],
            "amounts": [{"currency": cur, "amount": float(total)}
                        for cur, total in sorted(bucket["by_currency"].items())],
        })
    recoverable = defaultdict(Decimal)
    lost = defaultdict(Decimal)
    for row in rows:
        if row["amount"] is None:
            continue
        target = lost if row["category"] == "expired_credit" else recoverable
        target[row["currency"] or ""] += Decimal(str(row["amount"]))
    return {
        "findings": rows,
        "summary": summary,
        # Split, because they call for different responses: one is an invoice to
        # raise this week, the other is a process to change.
        "recoverable": [{"currency": c, "amount": float(a)}
                        for c, a in sorted(recoverable.items())],
        "already_lost": [{"currency": c, "amount": float(a)}
                         for c, a in sorted(lost.items())],
    }


def csv_text(db, user) -> str:
    import csv
    import io

    columns = ["sr_no", "vendor", "contract_type", "category", "amount",
               "currency", "act_by", "detail"]
    out = io.StringIO()
    writer = csv.DictWriter(out, fieldnames=columns, lineterminator="\n")
    writer.writeheader()
    for row in findings(db, user):
        writer.writerow({k: row.get(k) for k in columns})
    return out.getvalue()


def _truthy(value) -> bool:
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in ("true", "yes", "1")


def _int_or_none(value):
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return None
