"""Service levels, and the money a missed one is worth (R14).

A contract's service levels were text. The register could find "99.5% uptime" in
a document and could not answer the question that follows it — did the vendor
deliver it, and if not, what do they owe us? In practice nobody asked, because
asking meant reading the clause, working out the credit by hand, and noticing
that the claim window had closed three weeks ago.

That is value leakage: money the contract already entitles us to, lost because
no system was counting. It is the part of CLM that pays for itself, and this is
the arithmetic behind it.

Three decisions are worth stating.

*The verdict is stored, not recomputed.* A service credit is a claim against a
counterparty. It must be the number that was calculated when the period closed,
not one that changes quietly because somebody corrected the tier table later.

*A credit earned becomes a deadline, not a line in a report.* Most credit
clauses require the claim within N days of the period closing. A report nobody
opens recovers nothing, so a breach raises an obligation with the claim date on
it and the existing reminder machinery chases it.

*Direction is explicit.* Uptime must be at least the target; a response time
must be at most. Guessing from the unit gets this wrong for exactly the metrics
that matter most.
"""
from __future__ import annotations

import logging
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP

from ..models import ClaimStatus, ServiceLevel, ServiceLevelReading

log = logging.getLogger(__name__)

# What a target can mean. Kept small and explicit: a metric this does not know
# is still measurable, it just has no special handling.
DIRECTIONS = ("at_least", "at_most")

PERIODS = ("monthly", "quarterly", "annual")

# Suggested metrics, offered in the UI. Any string is accepted — contracts
# promise things nobody anticipated, and refusing them would send the number
# back into the free-text field this feature exists to replace.
KNOWN_METRICS = {
    "uptime_pct": ("Uptime / availability", "%", "at_least"),
    "response_hours": ("Response time", "hours", "at_most"),
    "resolution_hours": ("Resolution time", "hours", "at_most"),
    "accuracy_pct": ("Accuracy / quality", "%", "at_least"),
    "defect_rate_pct": ("Defect rate", "%", "at_most"),
    "delivery_days": ("Delivery time", "days", "at_most"),
}


class ServiceLevelError(Exception):
    """Something an administrator or validator can fix, phrased as such."""


def normalise_direction(raw, metric: str | None = None) -> str:
    if raw in DIRECTIONS:
        return raw
    known = KNOWN_METRICS.get(metric or "")
    return known[2] if known else "at_least"


def met(level: ServiceLevel, value: float) -> bool:
    """Did this reading meet the commitment?

    Exactly at target counts as met: a contract promising "at least 99.5%"
    is honoured by 99.5%, and a system that reads that as a breach invents
    claims that will be argued and lost.
    """
    if level.direction == "at_most":
        return value <= level.target
    return value >= level.target


def clean_tiers(raw) -> list[dict]:
    """Tidy a credit table: `[{"threshold": 99.0, "credit_pct": 10}, …]`.

    Entries that cannot be read are dropped rather than guessed at. A tier
    nobody can parse should earn nothing — inventing a credit percentage is how
    a claim gets made for the wrong amount and the whole exercise loses
    credibility with the counterparty.
    """
    if not isinstance(raw, (list, tuple)):
        return []
    tiers = []
    for row in raw:
        if not isinstance(row, dict):
            continue
        try:
            threshold = float(row["threshold"])
            credit = float(row["credit_pct"])
        except (KeyError, TypeError, ValueError):
            continue
        if credit < 0 or credit > 100:
            continue
        tiers.append({"threshold": threshold, "credit_pct": credit})
    return tiers


def credit_pct_for(level: ServiceLevel, value: float) -> float:
    """The percentage this reading earns, taking the worst tier it falls into.

    Credit tables are written as a ladder — below 99.5% credit 5%, below 99%
    credit 10%, below 98% credit 25% — and a reading of 97% satisfies all three.
    The contract means the largest, and taking the first match instead would
    under-claim by exactly the amount that makes a bad month bad.
    """
    tiers = clean_tiers(level.credit_tiers)
    if not tiers:
        return 0.0
    worst = 0.0
    for tier in tiers:
        hit = (value > tier["threshold"] if level.direction == "at_most"
               else value < tier["threshold"])
        if hit:
            worst = max(worst, tier["credit_pct"])
    return worst


def credit_amount_for(level: ServiceLevel, pct: float) -> Decimal | None:
    """What that percentage is worth, or None when nobody has said.

    A percentage with no fee behind it is not money, and reporting it as though
    it were would put a number in a recovery total that cannot be invoiced.
    """
    if not pct or level.period_fee in (None, ""):
        return None
    fee = Decimal(str(level.period_fee))
    return (fee * Decimal(str(pct)) / Decimal(100)).quantize(
        Decimal("0.01"), rounding=ROUND_HALF_UP)


def claim_deadline(level: ServiceLevel, period_end: date) -> date | None:
    if not level.claim_window_days:
        return None
    return period_end + timedelta(days=int(level.claim_window_days))


def period_bounds(period: str, start: date) -> tuple[date, date]:
    """The start and end of the period `start` falls in.

    Readings are per period and per level, so two people recording the same
    month from different days must land on the same row rather than create two.
    """
    if period == "annual":
        return date(start.year, 1, 1), date(start.year, 12, 31)
    if period == "quarterly":
        first_month = 3 * ((start.month - 1) // 3) + 1
        begin = date(start.year, first_month, 1)
        end_month = first_month + 2
        return begin, _month_end(start.year, end_month)
    return date(start.year, start.month, 1), _month_end(start.year, start.month)


def _month_end(year: int, month: int) -> date:
    if month == 12:
        return date(year, 12, 31)
    return date(year, month + 1, 1) - timedelta(days=1)


def evaluate(level: ServiceLevel, reading: ServiceLevelReading) -> None:
    """Fill in the verdict, the credit and the claim deadline on a reading."""
    reading.met = met(level, reading.value)
    if reading.met:
        reading.credit_pct = None
        reading.credit_amount = None
        reading.currency = None
        reading.claim_status = ClaimStatus.NONE
        reading.claim_by = None
        return
    pct = credit_pct_for(level, reading.value)
    reading.credit_pct = pct or None
    amount = credit_amount_for(level, pct)
    reading.credit_amount = amount
    reading.currency = level.currency if amount is not None else None
    reading.claim_by = claim_deadline(level, reading.period_end)
    # A breach with no credit tier is still a breach worth recording — it is
    # evidence in a renewal negotiation even when it buys nothing this month.
    reading.claim_status = ClaimStatus.CLAIMABLE if pct else ClaimStatus.NONE


def expire_overdue(db, today: date | None = None) -> int:
    """Move claimable credits past their window to EXPIRED.

    Kept as a state change rather than a calculation at read time so the loss is
    recorded once and can be reported on: "we lost £40,000 in unclaimed credits
    last year" is a sentence somebody has to answer for, and it should not
    quietly re-derive itself into a different number next quarter.
    """
    today = today or date.today()
    rows = (
        db.query(ServiceLevelReading)
        .filter(ServiceLevelReading.claim_status == ClaimStatus.CLAIMABLE,
                ServiceLevelReading.claim_by.isnot(None),
                ServiceLevelReading.claim_by < today,
                ServiceLevelReading.deleted_at.is_(None))
        .all()
    )
    for row in rows:
        row.claim_status = ClaimStatus.EXPIRED
    return len(rows)


def record_reading(db, level: ServiceLevel, period_start: date, value: float,
                   *, note: str | None = None, user_id: int | None = None,
                   period_end: date | None = None) -> ServiceLevelReading:
    """Record what happened in a period, replacing a correction of the same one.

    A corrected reading overwrites rather than adds: two rows for one month
    would double-count the credit, and the second figure is a correction of the
    first, not another month of service.
    """
    begin, end = period_bounds(level.period, period_start)
    if period_end:
        end = period_end
    row = (
        db.query(ServiceLevelReading)
        .filter(ServiceLevelReading.service_level_id == level.id,
                ServiceLevelReading.period_start == begin,
                ServiceLevelReading.deleted_at.is_(None))
        .first()
    )
    if row is None:
        row = ServiceLevelReading(service_level_id=level.id, period_start=begin)
        db.add(row)
    elif row.claim_status in (ClaimStatus.CLAIMED, ClaimStatus.WAIVED):
        # The credit has already been settled with the counterparty. Silently
        # recomputing it would leave the register disagreeing with what was
        # invoiced, and nobody would know which number was real.
        raise ServiceLevelError(
            f"The credit for {begin:%B %Y} has already been "
            f"{row.claim_status.value.lower()}. Reopen it before correcting the reading."
        )
    row.period_end = end
    row.value = float(value)
    row.note = note
    row.recorded_by_id = user_id
    row.recorded_at = datetime.now(timezone.utc)
    evaluate(level, row)
    return row


def set_claim(db, reading: ServiceLevelReading, status: str, *,
              reference: str | None = None, reason: str | None = None) -> None:
    """Move a credit between claimed, waived and back to claimable."""
    try:
        wanted = ClaimStatus(status.strip().upper())
    except (AttributeError, ValueError):
        raise ServiceLevelError(
            "A credit can be marked claimed, waived, or put back to claimable.")
    if wanted in (ClaimStatus.NONE,):
        raise ServiceLevelError("A credit cannot be set back to 'no credit'.")
    if reading.claim_status is ClaimStatus.NONE:
        raise ServiceLevelError("This period earned no credit, so there is nothing to claim.")
    if wanted is ClaimStatus.WAIVED and not (reason or "").strip():
        # Waiving is giving money away. An unexplained one is the entry an
        # auditor asks about, and the answer should be in the record.
        raise ServiceLevelError("Say why the credit is being waived.")
    reading.claim_status = wanted
    reading.claim_reference = reference or reading.claim_reference
    reading.waived_reason = reason if wanted is ClaimStatus.WAIVED else None
    reading.claimed_at = (datetime.now(timezone.utc)
                          if wanted is ClaimStatus.CLAIMED else None)


def raise_claim_obligation(db, level: ServiceLevel, reading: ServiceLevelReading,
                           user_id: int | None = None):
    """Put a claimable credit on somebody's list, with the deadline on it.

    This is the step that actually recovers money. A leakage report is read
    quarterly at best; an obligation with a due date is chased by the reminder
    run that already exists, which is why the credit gets claimed at all.
    """
    from ..models import ContractMilestone, MilestoneStatus

    if reading.claim_status is not ClaimStatus.CLAIMABLE:
        return None
    title = f"Claim service credit — {level.name} ({reading.period_start:%b %Y})"
    existing = (
        db.query(ContractMilestone)
        .filter(ContractMilestone.contract_id == level.contract_id,
                ContractMilestone.title == title,
                ContractMilestone.deleted_at.is_(None))
        .first()
    )
    if existing is not None:
        return existing
    amount = (f"{reading.currency} {reading.credit_amount}"
              if reading.credit_amount is not None else f"{reading.credit_pct}% of the fee")
    row = ContractMilestone(
        contract_id=level.contract_id,
        title=title,
        description=(f"{level.name} was {reading.value}{level.unit} against a target of "
                     f"{level.target}{level.unit}. Credit due: {amount}."
                     + (f" The contract requires the claim by "
                        f"{reading.claim_by:%d %b %Y}." if reading.claim_by else "")),
        due_date=reading.claim_by,
        obligation_type="sla",
        owner_party="us",
        status=MilestoneStatus.PENDING,
        owner_user_id=user_id,
    )
    db.add(row)
    return row
