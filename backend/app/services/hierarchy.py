"""Master agreements and the contracts that sit under them (R7).

An SOW under an MSA, a work order under a framework agreement. The register had
renewal chains — which are time-successive, this year's contract replacing last
year's — and amendments as attachments, but no way to say that one contract
*operates under* another. Without it an SOW's terms have to be retyped or
guessed, portfolio value double-counts the same money, and "what is our total
exposure to this vendor" has no correct answer.

Two things follow from the link, and they are the reason it is worth having:

*Terms flow down.* An SOW rarely restates the master's governing terms — the
payment terms, the notice period, the signing entity are in the MSA and the SOW
says nothing about them. So they are resolved at read time rather than copied at
link time: copying goes stale the moment the master is amended, and a reader
needs to know a term came from the master rather than from the document in front
of them. `effective_terms` therefore returns the value *and where it came from*.

*Exposure rolls up.* A master's real commitment is its own value plus everything
underneath it. Currencies are kept apart rather than summed — an air-gapped
install has no FX rate, and a total mixing rupees and dollars is worse than no
total at all.
"""
from __future__ import annotations

from ..models import Contract

# How deep the structure may go. MSA → SOW → work order is three; anything
# deeper is almost always somebody linking the wrong way round, and a bound
# keeps every walk below terminating and cheap.
MAX_DEPTH = 4

# Terms a child inherits when it does not state its own. These are the fields an
# SOW genuinely leaves to its master — the parties, how and when money moves,
# how the relationship ends. Deliberately *not* dates, value or scope: those are
# the things an SOW exists to state, and inheriting them would invent terms.
INHERITED_FIELDS = (
    "signing_entity",
    "vendor_id",
    "vendor_name_raw",
    "vendor_address",
    "department_id",
    "currency",
    "payment_term",
    "notice_period",
    "iks_signing_authority",
    "vendor_signing_authority",
)


class HierarchyError(Exception):
    """The link cannot be made, with a reason a person can act on."""


def ancestors(db, contract: Contract) -> list[Contract]:
    """The chain above a contract, nearest first.

    Bounded by MAX_DEPTH and by a seen-set: a cycle in the data — however it got
    there — must not hang the request that reads it.
    """
    chain: list[Contract] = []
    seen = {contract.sr_no}
    current = contract
    while current.parent_sr_no and len(chain) < MAX_DEPTH:
        if current.parent_sr_no in seen:
            break
        parent = db.get(Contract, current.parent_sr_no)
        if parent is None or parent.deleted_at is not None:
            break
        chain.append(parent)
        seen.add(parent.sr_no)
        current = parent
    return chain


def children(db, contract: Contract, user=None) -> list[Contract]:
    """Direct children this user may see.

    Scoped: a child the reader cannot open must not surface through its parent,
    which would make the hierarchy a way around record-level access.
    """
    from . import record_access

    query = (
        db.query(Contract)
        .filter(Contract.parent_sr_no == contract.sr_no, Contract.deleted_at.is_(None))
        .order_by(Contract.sr_no)
    )
    return record_access.apply_visibility(query, db, user).all()


def descendants(db, contract: Contract, user=None, _depth: int = 0) -> list[Contract]:
    """Everything underneath, breadth first, without revisiting."""
    if _depth >= MAX_DEPTH:
        return []
    found: list[Contract] = []
    for child in children(db, contract, user):
        found.append(child)
        found.extend(descendants(db, child, user, _depth + 1))
    return found


def assert_can_link(db, child: Contract, parent: Contract) -> None:
    """Refuse a link that would make the structure nonsense.

    Each refusal names what is wrong rather than saying "invalid", because the
    person doing this is looking at two contract numbers and cannot otherwise
    tell which one is the problem.
    """
    if parent.sr_no == child.sr_no:
        raise HierarchyError("A contract cannot sit under itself.")
    if parent.deleted_at is not None:
        raise HierarchyError(f"Contract #{parent.sr_no} has been deleted.")
    # A cycle would make every walk above and below this contract infinite.
    for ancestor in ancestors(db, parent) + [parent]:
        if ancestor.sr_no == child.sr_no:
            raise HierarchyError(
                f"That would form a loop — #{parent.sr_no} already sits under "
                f"#{child.sr_no}, directly or through another contract.")
    depth_above = len(ancestors(db, parent)) + 1
    depth_below = _depth_below(db, child)
    if depth_above + depth_below >= MAX_DEPTH:
        raise HierarchyError(
            f"That would nest contracts more than {MAX_DEPTH} deep. A master "
            "agreement, its statements of work and their work orders is three "
            "levels — deeper than that is usually a link made the wrong way round.")


def _depth_below(db, contract: Contract, _depth: int = 0) -> int:
    if _depth >= MAX_DEPTH:
        return _depth
    deepest = 0
    for child in (db.query(Contract)
                  .filter(Contract.parent_sr_no == contract.sr_no,
                          Contract.deleted_at.is_(None)).all()):
        deepest = max(deepest, 1 + _depth_below(db, child, _depth + 1))
    return deepest


def link(db, child: Contract, parent: Contract) -> None:
    assert_can_link(db, child, parent)
    child.parent_sr_no = parent.sr_no


def unlink(db, child: Contract) -> None:
    child.parent_sr_no = None


def effective_terms(db, contract: Contract) -> dict:
    """Each inheritable term, its value, and where that value came from.

    Resolved on read rather than copied on link: a copy goes stale the moment
    the master is amended, and silently — which is the worst way for a contract
    term to be wrong. The source is returned alongside because a reader looking
    at an SOW needs to know that its payment terms are the master's, not this
    document's.
    """
    chain = ancestors(db, contract)
    terms: dict[str, dict] = {}
    for field in INHERITED_FIELDS:
        own = getattr(contract, field, None)
        if own not in (None, ""):
            terms[field] = {"value": own, "inherited": False, "from": None}
            continue
        for ancestor in chain:
            value = getattr(ancestor, field, None)
            if value not in (None, ""):
                terms[field] = {"value": value, "inherited": True, "from": ancestor.sr_no}
                break
        else:
            terms[field] = {"value": None, "inherited": False, "from": None}
    return terms


def exposure(db, contract: Contract, user=None) -> dict:
    """What this contract commits, including everything underneath it.

    Totals are per currency and never summed across them: this install has no
    FX rate to convert with, and one number mixing rupees and dollars is worse
    than two honest ones.
    """
    from decimal import Decimal

    own: dict[str, Decimal] = {}
    below: dict[str, Decimal] = {}

    def add(bucket: dict, c: Contract) -> None:
        if c.contract_value is None:
            return
        currency = (c.currency or "INR").upper()
        bucket[currency] = bucket.get(currency, Decimal(0)) + Decimal(str(c.contract_value))

    add(own, contract)
    kids = descendants(db, contract, user)
    for child in kids:
        add(below, child)

    currencies = sorted(set(own) | set(below))
    return {
        "children": len(kids),
        "by_currency": [
            {
                "currency": currency,
                "own": float(own.get(currency, 0)),
                "children": float(below.get(currency, 0)),
                "total": float(own.get(currency, 0) + below.get(currency, 0)),
            }
            for currency in currencies
        ],
    }


def summary(db, contract: Contract, user=None) -> dict:
    """Everything the contract page needs about this contract's place in the
    structure, in one call."""
    chain = ancestors(db, contract)
    kids = children(db, contract, user)
    return {
        "sr_no": contract.sr_no,
        "parent_sr_no": contract.parent_sr_no,
        "ancestors": [
            {"sr_no": a.sr_no, "contract_type": a.contract_type,
             "vendor_name": a.vendor.name if a.vendor else a.vendor_name_raw,
             "contract_service": a.contract_service}
            for a in chain
        ],
        "children": [
            {"sr_no": c.sr_no, "contract_type": c.contract_type,
             "contract_service": c.contract_service,
             "contract_value": float(c.contract_value) if c.contract_value is not None else None,
             "currency": c.currency,
             "start_date": c.start_date.isoformat() if c.start_date else None,
             "end_date": c.end_date.isoformat() if c.end_date else None}
            for c in kids
        ],
        "terms": {
            field: {
                "value": (float(entry["value"])
                          if hasattr(entry["value"], "quantize") else entry["value"]),
                "inherited": entry["inherited"],
                "from": entry["from"],
            }
            for field, entry in effective_terms(db, contract).items()
        },
        "exposure": exposure(db, contract, user),
    }
