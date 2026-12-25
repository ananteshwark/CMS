"""What the register already knows about a counterparty, assembled (R17).

The pieces existed and none of them met. Spend concentration was a report,
uncapped liability was a portfolio filter, service-level breaches were a tab on
one contract, an expired insurance certificate was a row on another screen, and
the vendor's risk rating was a word somebody typed in 2024. Nobody could answer
"what is our exposure to this supplier, and what is the evidence" without
opening five pages and holding the answer in their head.

That question gets asked at exactly two moments — before a renewal and after
something has gone wrong — and both are moments when an impression is a poor
substitute for a list of facts.

Three decisions shape this.

*Every point is attributable.* A score nobody can interrogate is either ignored
or over-trusted, and both are worse than no score. So each factor carries the
sentence that earned it and the contracts it came from, and the total is
arithmetic a person can check rather than a model they must believe.

*The typed rating is not overwritten.* Somebody's judgement about a supplier may
rest on things this system will never hold — a conversation, a site visit, a
regulator's letter. The derived view is shown beside it, and the two disagreeing
is itself worth seeing rather than something to resolve automatically.

*It is about our relationship with them, not their solvency.* There is no credit
rating here, no sanctions screening, no news feed: this install has no network
and inventing those from contract data would be worse than leaving them out. The
report says what it covers, so nobody mistakes a low score for a clean bill of
financial health.
"""
from __future__ import annotations

import logging
from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal

from ..models import (
    ClaimStatus,
    ComplianceDocument,
    Contract,
    ContractMilestone,
    ContractStatus,
    LifecycleStatus,
    MilestoneStatus,
    ServiceLevel,
    ServiceLevelReading,
    Vendor,
)
from . import record_access
from .clause_attributes import attribute_value

log = logging.getLogger(__name__)

# Each factor, with the most it can contribute. The weights are deliberately
# round numbers and deliberately visible: this is a prioritisation aid, and
# pretending to a precision it does not have would invite the score to be quoted
# as though it were measured.
FACTORS = {
    "concentration": ("Share of our spend", 25),
    "legal_terms": ("Terms in their favour", 20),
    "delivery": ("Missed service levels", 20),
    "compliance": ("Compliance documents", 15),
    "obligations": ("Overdue obligations", 10),
    "continuity": ("Renewal exposure", 10),
}

MAX_SCORE = sum(weight for _, weight in FACTORS.values())

# Bands, as a share of the maximum. Three of them, because five invites an
# argument about the boundary between two adjacent ones that nobody can settle.
BANDS = ((0.55, "high"), (0.30, "medium"), (0.0, "low"))

# A supplier taking more than this share of total contracted value is a
# dependency whether or not anybody has called it one.
CONCENTRATION_FULL = 0.25
# Contracts ending within this window, with nothing decided, are exposure.
RENEWAL_WINDOW_DAYS = 120


def band_for(score: int) -> str:
    share = score / MAX_SCORE if MAX_SCORE else 0
    for floor, name in BANDS:
        if share >= floor:
            return name
    return "low"


def _visible_contracts(db, user, vendor_id: int):
    return record_access.apply_visibility(
        db.query(Contract).filter(Contract.deleted_at.is_(None),
                                  Contract.vendor_id == vendor_id),
        db, user).all()


def _live(contract: Contract) -> bool:
    return (contract.status == ContractStatus.VALIDATED
            and contract.lifecycle_status in (LifecycleStatus.ACTIVE, LifecycleStatus.EXPIRED))


def _factor(key: str, points: int, detail: str, evidence: list[int] | None = None) -> dict:
    label, weight = FACTORS[key]
    return {
        "factor": key, "label": label,
        "points": max(0, min(weight, int(round(points)))),
        "weight": weight, "detail": detail,
        "contracts": sorted(set(evidence or [])),
    }


# ---------------------------------------------------------------------------
# The factors
# ---------------------------------------------------------------------------

def concentration(db, user, vendor_id: int, contracts: list[Contract]) -> dict:
    """How much of our contracted value sits with this one counterparty.

    Measured per currency and reported on the largest share rather than a sum,
    for the same reason the rest of this application never adds currencies
    together: there is no exchange rate here, and a made-up total would be the
    number people quoted.
    """
    theirs: dict[str, Decimal] = defaultdict(Decimal)
    for row in contracts:
        if _live(row) and row.contract_value is not None:
            theirs[row.currency or ""] += Decimal(str(row.contract_value))
    if not theirs:
        return _factor("concentration", 0,
                       "No contracted value recorded against this counterparty.")

    everyone: dict[str, Decimal] = defaultdict(Decimal)
    others = record_access.apply_visibility(
        db.query(Contract).filter(Contract.deleted_at.is_(None),
                                  Contract.contract_value.isnot(None)),
        db, user).all()
    for row in others:
        if _live(row):
            everyone[row.currency or ""] += Decimal(str(row.contract_value))

    best_share, best_currency = 0.0, ""
    for currency, value in theirs.items():
        total = everyone.get(currency, Decimal(0))
        share = float(value / total) if total else 0.0
        if share > best_share:
            best_share, best_currency = share, currency

    points = FACTORS["concentration"][1] * min(1.0, best_share / CONCENTRATION_FULL)
    amounts = ", ".join(f"{cur or '—'} {value:,.0f}" for cur, value in sorted(theirs.items()))
    return _factor(
        "concentration", points,
        f"{best_share:.0%} of live contracted value in {best_currency or 'the main currency'} "
        f"sits with this counterparty ({amounts}).",
        [c.sr_no for c in contracts if _live(c)])


def legal_terms(contracts: list[Contract]) -> dict:
    """Contracts whose terms sit in the counterparty's favour.

    Read from the structured clause attributes rather than the text, so this
    says "three of their contracts leave our liability uncapped" — a sentence
    somebody can act on — rather than "risk: elevated".
    """
    uncapped, one_sided, evergreen, scored_high = [], [], [], []
    live = [c for c in contracts if _live(c)]
    for row in live:
        attrs = row.clause_attributes or {}
        if attribute_value(attrs, "liability_capped") is False:
            uncapped.append(row.sr_no)
        if str(attribute_value(attrs, "indemnity_direction") or "") == "us_to_vendor":
            one_sided.append(row.sr_no)
        notice = _int_or_none(attribute_value(attrs, "notice_days"))
        if _truthy(attribute_value(attrs, "auto_renews")) and notice and notice >= 90:
            evergreen.append(row.sr_no)
        if (row.risk_level or "").lower() == "high":
            scored_high.append(row.sr_no)

    flagged = set(uncapped) | set(one_sided) | set(evergreen) | set(scored_high)
    if not live:
        return _factor("legal_terms", 0, "No live contracts to assess.")
    share = len(flagged) / len(live)
    points = FACTORS["legal_terms"][1] * min(1.0, share * 2)

    parts = []
    if uncapped:
        parts.append(f"{len(uncapped)} with our liability uncapped")
    if one_sided:
        parts.append(f"{len(one_sided)} where we indemnify them")
    if evergreen:
        parts.append(f"{len(evergreen)} auto-renewing on 90+ days' notice")
    if scored_high:
        parts.append(f"{len(scored_high)} scored high against the playbook")
    detail = (f"{len(flagged)} of {len(live)} live contracts carry terms in their favour: "
              + ", ".join(parts) + ".") if parts else \
        f"None of the {len(live)} live contracts carry flagged terms."
    return _factor("legal_terms", points, detail, list(flagged))


def delivery(db, contracts: list[Contract]) -> dict:
    """Did they do what they promised, where anybody measured it?

    A counterparty with no service levels recorded scores nothing here rather
    than well. Absence of evidence is not evidence of good delivery, and a score
    that rewards not measuring would tell people to stop measuring.
    """
    sr_nos = [c.sr_no for c in contracts]
    if not sr_nos:
        return _factor("delivery", 0, "No contracts to assess.")
    rows = (
        db.query(ServiceLevelReading, ServiceLevel)
        .join(ServiceLevel, ServiceLevel.id == ServiceLevelReading.service_level_id)
        .filter(ServiceLevel.contract_id.in_(sr_nos),
                ServiceLevel.deleted_at.is_(None),
                ServiceLevelReading.deleted_at.is_(None))
        .all()
    )
    if not rows:
        return _factor("delivery", 0,
                       "No service levels are measured against this counterparty, "
                       "so their delivery cannot be assessed from here.")
    missed = [(r, lv) for r, lv in rows if not r.met]
    share = len(missed) / len(rows)
    points = FACTORS["delivery"][1] * min(1.0, share * 3)
    unclaimed = sum(1 for r, _ in missed if r.claim_status is ClaimStatus.CLAIMABLE)
    lost = sum(1 for r, _ in missed if r.claim_status is ClaimStatus.EXPIRED)
    detail = (f"{len(missed)} of {len(rows)} measured periods missed the agreed level")
    if unclaimed:
        detail += f", {unclaimed} with a credit still to claim"
    if lost:
        detail += f", {lost} whose claim window closed"
    return _factor("delivery", points, detail + ".",
                   [lv.contract_id for _, lv in missed])


def compliance(db, vendor_id: int, today: date | None = None) -> dict:
    """Insurance, DPAs and certifications — present, current, or neither."""
    today = today or date.today()
    docs = (db.query(ComplianceDocument)
            .filter(ComplianceDocument.vendor_id == vendor_id,
                    ComplianceDocument.deleted_at.is_(None))
            .all())
    if not docs:
        return _factor("compliance", FACTORS["compliance"][1] // 2,
                       "No compliance documents are held for this counterparty. "
                       "That may be right for them, or nobody may have asked.")
    expired = [d for d in docs if d.expiry_date and d.expiry_date < today]
    soon = [d for d in docs if d.expiry_date and today <= d.expiry_date <= today + timedelta(days=30)]
    if not expired and not soon:
        return _factor("compliance", 0,
                       f"All {len(docs)} compliance documents are current.")
    weight = FACTORS["compliance"][1]
    points = weight * min(1.0, (len(expired) + 0.4 * len(soon)) / max(1, len(docs)))
    parts = []
    if expired:
        parts.append(f"{len(expired)} expired ({', '.join(d.name for d in expired[:3])})")
    if soon:
        parts.append(f"{len(soon)} expiring within 30 days")
    return _factor("compliance", points,
                   f"Of {len(docs)} compliance documents, " + " and ".join(parts) + ".")


def obligations(db, contracts: list[Contract], today: date | None = None) -> dict:
    """What they owe us and have not delivered, past its date."""
    today = today or date.today()
    sr_nos = [c.sr_no for c in contracts]
    if not sr_nos:
        return _factor("obligations", 0, "No contracts to assess.")
    rows = (db.query(ContractMilestone)
            .filter(ContractMilestone.contract_id.in_(sr_nos),
                    ContractMilestone.deleted_at.is_(None),
                    ContractMilestone.status == MilestoneStatus.PENDING,
                    ContractMilestone.due_date.isnot(None),
                    ContractMilestone.due_date < today)
            .all())
    # Only what *they* owe. An obligation of ours that has slipped is our
    # failure, and scoring the counterparty for it would be both unfair and
    # useless — it tells us nothing about them.
    theirs = [r for r in rows if (r.owner_party or "") == "counterparty"]
    if not theirs:
        return _factor("obligations", 0, "Nothing they owe us is overdue.")
    points = FACTORS["obligations"][1] * min(1.0, len(theirs) / 5)
    return _factor("obligations", points,
                   f"{len(theirs)} obligation(s) they owe us are past their due date, "
                   f"the oldest since {min(r.due_date for r in theirs):%d %b %Y}.",
                   [r.contract_id for r in theirs])


def continuity(contracts: list[Contract], today: date | None = None) -> dict:
    """How much is up for renewal, and how soon."""
    today = today or date.today()
    horizon = today + timedelta(days=RENEWAL_WINDOW_DAYS)
    ending = [c for c in contracts if _live(c) and c.end_date and today <= c.end_date <= horizon]
    live = [c for c in contracts if _live(c)]
    if not live:
        return _factor("continuity", 0, "No live contracts.")
    if not ending:
        return _factor("continuity", 0,
                       f"Nothing ends in the next {RENEWAL_WINDOW_DAYS} days.")
    share = len(ending) / len(live)
    points = FACTORS["continuity"][1] * min(1.0, share)
    soonest = min(c.end_date for c in ending)
    return _factor("continuity", points,
                   f"{len(ending)} of {len(live)} live contracts end within "
                   f"{RENEWAL_WINDOW_DAYS} days, the first on {soonest:%d %b %Y}.",
                   [c.sr_no for c in ending])


# ---------------------------------------------------------------------------
# Putting it together
# ---------------------------------------------------------------------------

def profile(db, vendor_id: int, user, today: date | None = None) -> dict:
    """The whole picture for one counterparty, with its workings."""
    vendor = db.get(Vendor, vendor_id)
    if vendor is None or vendor.deleted_at is not None:
        return {}
    contracts = _visible_contracts(db, user, vendor_id)
    factors = [
        concentration(db, user, vendor_id, contracts),
        legal_terms(contracts),
        delivery(db, contracts),
        compliance(db, vendor_id, today),
        obligations(db, contracts, today),
        continuity(contracts, today),
    ]
    score = sum(f["points"] for f in factors)
    derived = band_for(score)
    stated = (vendor.risk_rating or "").lower() or None
    return {
        "vendor_id": vendor.id,
        "vendor": vendor.name,
        "score": score,
        "max_score": MAX_SCORE,
        "band": derived,
        # Kept apart on purpose. Somebody's judgement may rest on things this
        # system will never hold, and the two disagreeing is worth seeing.
        "stated_rating": stated,
        "disagrees": bool(stated and stated != derived),
        "risk_notes": vendor.risk_notes,
        "factors": factors,
        "contract_count": len([c for c in contracts if _live(c)]),
        "covers": ("Built only from what this register holds about our dealings with "
                   "this counterparty. It is not a credit rating, a sanctions check "
                   "or a view of their finances — none of which this installation "
                   "can see."),
    }


def portfolio(db, user, today: date | None = None, limit: int = 100) -> list[dict]:
    """Every counterparty we hold a live contract with, worst first."""
    vendor_ids = [
        row[0] for row in
        record_access.apply_visibility(
            db.query(Contract.vendor_id).filter(Contract.deleted_at.is_(None),
                                                Contract.vendor_id.isnot(None)),
            db, user).distinct().all()
    ]
    out = []
    for vendor_id in vendor_ids[:limit]:
        row = profile(db, vendor_id, user, today)
        if row:
            out.append({k: row[k] for k in
                        ("vendor_id", "vendor", "score", "max_score", "band",
                         "stated_rating", "disagrees", "contract_count")})
    out.sort(key=lambda r: (-r["score"], r["vendor"] or ""))
    return out


def _truthy(value) -> bool:
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in ("true", "yes", "1")


def _int_or_none(value):
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return None
