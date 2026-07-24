from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from sqlalchemy import func
from sqlalchemy.orm import Session

from ..audit import log_action
from ..auth import require_validator, require_viewer
from ..database import get_db
from ..models import AuditLog, Contract, User, Vendor, VendorAlias, utcnow
from ..schemas import VendorIn, VendorMerge
from ..serializers import contract_out, vendor_out
from ..services.dates import days_to_expiry
from ..services.excel_export import contracts_to_register_xlsx
from ..services.vendor_matching import normalize_vendor_name, vendor_similarity

router = APIRouter(prefix="/vendors", tags=["vendors"])


@router.get("")
def list_vendors(
    q: str | None = None,
    limit: int = 100,
    db: Session = Depends(get_db),
    _: User = Depends(require_viewer),
):
    vendors = db.query(Vendor).filter(Vendor.deleted_at.is_(None)).all()
    if q:
        # Fuzzy autocomplete against names and aliases
        scored = []
        for v in vendors:
            names = [v.name] + [a.alias for a in v.aliases]
            score = max(vendor_similarity(q, n) for n in names)
            if score >= 60 or q.lower() in v.name.lower():
                scored.append((score, v))
        scored.sort(key=lambda t: -t[0])
        vendors = [v for _, v in scored]
    counts = dict(
        db.query(Contract.vendor_id, func.count(Contract.sr_no))
        .filter(Contract.deleted_at.is_(None))
        .group_by(Contract.vendor_id)
        .all()
    )
    return [vendor_out(v, counts.get(v.id, 0)) for v in vendors[:limit]]


@router.post("")
def create_vendor(payload: VendorIn, db: Session = Depends(get_db), user: User = Depends(require_validator)):
    vendor = Vendor(
        name=payload.name,
        normalized_name=normalize_vendor_name(payload.name),
        addresses=payload.addresses,
        contacts=payload.contacts,
    )
    db.add(vendor)
    db.flush()
    for alias in payload.aliases:
        db.add(VendorAlias(vendor_id=vendor.id, alias=alias, normalized_alias=normalize_vendor_name(alias)))
    log_action(db, "vendor", vendor.id, "CREATE", user_id=user.id, new_value=payload.name)
    db.commit()
    db.refresh(vendor)
    return vendor_out(vendor)


@router.put("/{vendor_id}")
def update_vendor(
    vendor_id: int, payload: VendorIn, db: Session = Depends(get_db), user: User = Depends(require_validator)
):
    vendor = db.get(Vendor, vendor_id)
    if vendor is None or vendor.deleted_at is not None:
        raise HTTPException(404, "Vendor not found")
    log_action(db, "vendor", vendor.id, "UPDATE", user_id=user.id,
               old_value=vendor.name, new_value=payload.name)
    vendor.name = payload.name
    vendor.normalized_name = normalize_vendor_name(payload.name)
    vendor.addresses = payload.addresses
    vendor.contacts = payload.contacts
    for a in list(vendor.aliases):
        db.delete(a)
    for alias in payload.aliases:
        db.add(VendorAlias(vendor_id=vendor.id, alias=alias, normalized_alias=normalize_vendor_name(alias)))
    db.commit()
    db.refresh(vendor)
    return vendor_out(vendor)


@router.post("/{target_id}/merge")
def merge_vendors(
    target_id: int, payload: VendorMerge, db: Session = Depends(get_db), user: User = Depends(require_validator)
):
    """Fold one or more source vendors into the target: re-point their contracts,
    absorb their names/aliases/addresses/contacts, then soft-delete the sources."""
    target = db.get(Vendor, target_id)
    if target is None or target.deleted_at is not None:
        raise HTTPException(404, "Target vendor not found")

    moved = 0
    absorbed: list[str] = []
    existing_aliases = {a.normalized_alias for a in target.aliases} | {target.normalized_name}
    for source_id in payload.source_ids:
        if source_id == target_id:
            continue
        source = db.get(Vendor, source_id)
        if source is None or source.deleted_at is not None:
            continue

        for contract in db.query(Contract).filter(Contract.vendor_id == source_id).all():
            contract.vendor_id = target_id
            moved += 1

        # The source name and its aliases become aliases of the survivor
        for alias_name in [source.name] + [a.alias for a in source.aliases]:
            na = normalize_vendor_name(alias_name)
            if na and na not in existing_aliases:
                db.add(VendorAlias(vendor_id=target_id, alias=alias_name, normalized_alias=na))
                existing_aliases.add(na)

        target.addresses = list(dict.fromkeys((target.addresses or []) + (source.addresses or [])))
        merged_contacts = list(target.contacts or [])
        for c in source.contacts or []:
            if c not in merged_contacts:
                merged_contacts.append(c)
        target.contacts = merged_contacts

        source.deleted_at = utcnow()
        absorbed.append(source.name)
        log_action(db, "vendor", source.id, "MERGE_INTO", user_id=user.id,
                   new_value=f"Merged into vendor #{target_id} ({target.name})")
        log_action(db, "vendor", target_id, "MERGE_FROM", user_id=user.id,
                   new_value=f"Absorbed vendor #{source.id} ({source.name})")

    db.commit()
    db.refresh(target)
    return {"target": vendor_out(target), "contracts_moved": moved, "absorbed": absorbed}


def _vendor_history(db: Session, vendor: Vendor) -> dict:
    contracts = (
        db.query(Contract)
        .filter(Contract.vendor_id == vendor.id, Contract.deleted_at.is_(None))
        .order_by(Contract.start_date.asc().nullslast(), Contract.sr_no.asc())
        .all()
    )

    def display_status(c: Contract) -> str:
        if c.lifecycle_status.value in ("RENEWED", "TERMINATED"):
            return c.lifecycle_status.value
        d = days_to_expiry(c.end_date)
        if d is None:
            return c.lifecycle_status.value
        if d < 0:
            return "EXPIRED"
        if d <= 90:
            return f"EXPIRING_IN_{d}_DAYS"
        return "ACTIVE"

    totals_per_year: dict[str, float] = {}
    for c in contracts:
        if c.contract_value is not None and c.start_date is not None:
            year = str(c.start_date.year)
            totals_per_year[year] = totals_per_year.get(year, 0) + float(c.contract_value)

    # Renewal chains grouped by thread
    threads: dict[int, list[int]] = {}
    for c in contracts:
        tid = c.thread_id or c.sr_no
        threads.setdefault(tid, []).append(c.sr_no)

    audit = (
        db.query(AuditLog, User)
        .outerjoin(User, AuditLog.user_id == User.id)
        .filter(
            ((AuditLog.entity_type == "vendor") & (AuditLog.entity_id == vendor.id))
            | ((AuditLog.entity_type == "contract") & (AuditLog.entity_id.in_([c.sr_no for c in contracts])))
        )
        .order_by(AuditLog.created_at.desc())
        .limit(200)
        .all()
    )
    return {
        "vendor": vendor_out(vendor),
        "contracts": [
            {**contract_out(c), "display_status": display_status(c),
             "days_to_expiry": days_to_expiry(c.end_date)}
            for c in contracts
        ],
        "totals_per_year": totals_per_year,
        "renewal_chains": list(threads.values()),
        "audit": [
            {
                "entity_type": a.entity_type, "entity_id": a.entity_id, "action": a.action,
                "field": a.field, "old_value": a.old_value, "new_value": a.new_value,
                "user": u.name if u else None, "created_at": a.created_at.isoformat(),
            }
            for a, u in audit
        ],
    }


@router.get("/{vendor_id}/history")
def vendor_history(vendor_id: int, db: Session = Depends(get_db), _: User = Depends(require_viewer)):
    vendor = db.get(Vendor, vendor_id)
    if vendor is None or vendor.deleted_at is not None:
        raise HTTPException(404, "Vendor not found")
    return _vendor_history(db, vendor)


@router.get("/{vendor_id}/export")
def vendor_export(vendor_id: int, db: Session = Depends(get_db), _: User = Depends(require_viewer)):
    vendor = db.get(Vendor, vendor_id)
    if vendor is None:
        raise HTTPException(404, "Vendor not found")
    contracts = (
        db.query(Contract)
        .filter(Contract.vendor_id == vendor.id, Contract.deleted_at.is_(None))
        .order_by(Contract.sr_no)
        .all()
    )
    data = contracts_to_register_xlsx(contracts, title=f"{vendor.name} contracts")
    return Response(
        content=data,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="vendor_{vendor.id}_history.xlsx"'},
    )
