"""Service levels, their readings, and the leakage report (R14).

The shape follows the work: a validator writes the contract's commitments down
once, somebody records what the vendor delivered each period, and the system
says what that earned and by when it has to be claimed. The leakage report reads
across the portfolio and is deliberately in the same module — a credit nobody
claimed and an invoice paid after expiry are the same problem seen twice.
"""
from datetime import date

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ..audit import log_action
from ..auth import require_validator, require_viewer
from ..database import get_db
from ..models import Contract, ServiceLevel, ServiceLevelReading, User
from ..services import leakage, record_access, service_levels

# Two routers on purpose. The per-contract endpoints belong to a contract and
# are gated by its own role and record-level checks; the portfolio report is a
# page an administrator can take away from a role. Putting both behind the page
# gate would mean hiding the report from validators also stopped them recording
# a reading, which is not what anybody choosing that setting intends.
router = APIRouter(tags=["service-levels"])
report_router = APIRouter(tags=["value-leakage"])


class LevelIn(BaseModel):
    name: str
    metric: str = "uptime_pct"
    unit: str = "%"
    target: float
    direction: str | None = None
    period: str = "monthly"
    credit_tiers: list | None = None
    period_fee: float | None = None
    currency: str | None = None
    claim_window_days: int | None = None
    source_text: str | None = None


class ReadingIn(BaseModel):
    period_start: date
    value: float
    note: str | None = None


class ClaimIn(BaseModel):
    status: str                 # CLAIMED | WAIVED | CLAIMABLE
    reference: str | None = None
    reason: str | None = None


def _contract(db: Session, sr_no: int, user: User) -> Contract:
    row = db.get(Contract, sr_no)
    if row is None or row.deleted_at is not None:
        raise HTTPException(404, "Contract not found")
    record_access.assert_can_view(db, user, row)
    return row


def _level(db: Session, level_id: int, user: User) -> ServiceLevel:
    row = db.get(ServiceLevel, level_id)
    if row is None or row.deleted_at is not None:
        raise HTTPException(404, "Service level not found")
    # A service level names the contract's commercial terms, so it is exactly as
    # sensitive as the contract it belongs to.
    _contract(db, row.contract_id, user)
    return row


def _level_out(level: ServiceLevel, readings: list[ServiceLevelReading]) -> dict:
    return {
        "id": level.id, "contract_id": level.contract_id, "name": level.name,
        "metric": level.metric, "unit": level.unit, "target": level.target,
        "direction": level.direction, "period": level.period,
        "credit_tiers": service_levels.clean_tiers(level.credit_tiers),
        "period_fee": float(level.period_fee) if level.period_fee is not None else None,
        "currency": level.currency, "claim_window_days": level.claim_window_days,
        "source_text": level.source_text, "ai_generated": level.ai_generated,
        "readings": [_reading_out(r) for r in readings],
    }


def _reading_out(row: ServiceLevelReading) -> dict:
    return {
        "id": row.id, "service_level_id": row.service_level_id,
        "period_start": row.period_start.isoformat(),
        "period_end": row.period_end.isoformat() if row.period_end else None,
        "value": row.value, "note": row.note, "met": row.met,
        "credit_pct": row.credit_pct,
        "credit_amount": float(row.credit_amount) if row.credit_amount is not None else None,
        "currency": row.currency,
        "claim_status": row.claim_status.value,
        "claim_by": row.claim_by.isoformat() if row.claim_by else None,
        "claimed_at": row.claimed_at.isoformat() if row.claimed_at else None,
        "claim_reference": row.claim_reference, "waived_reason": row.waived_reason,
    }


def _readings_for(db: Session, level_ids: list[int]) -> dict[int, list]:
    if not level_ids:
        return {}
    rows = (
        db.query(ServiceLevelReading)
        .filter(ServiceLevelReading.service_level_id.in_(level_ids),
                ServiceLevelReading.deleted_at.is_(None))
        .order_by(ServiceLevelReading.period_start.desc())
        .all()
    )
    out: dict[int, list] = {}
    for row in rows:
        out.setdefault(row.service_level_id, []).append(row)
    return out


@router.get("/contracts/{sr_no}/service-levels")
def list_levels(sr_no: int, db: Session = Depends(get_db),
                user: User = Depends(require_viewer)):
    _contract(db, sr_no, user)
    # Expiring overdue claims on read keeps the screen honest without a job:
    # a credit whose window closed yesterday should not still say "claimable"
    # the first time somebody looks at it this morning.
    if service_levels.expire_overdue(db):
        db.commit()
    levels = (db.query(ServiceLevel)
              .filter(ServiceLevel.contract_id == sr_no, ServiceLevel.deleted_at.is_(None))
              .order_by(ServiceLevel.id).all())
    readings = _readings_for(db, [lv.id for lv in levels])
    return {"metrics": [{"metric": k, "label": v[0], "unit": v[1], "direction": v[2]}
                        for k, v in service_levels.KNOWN_METRICS.items()],
            "levels": [_level_out(lv, readings.get(lv.id, [])) for lv in levels]}


@router.post("/contracts/{sr_no}/service-levels", status_code=201)
def create_level(sr_no: int, payload: LevelIn, db: Session = Depends(get_db),
                 user: User = Depends(require_validator)):
    contract = _contract(db, sr_no, user)
    if not payload.name.strip():
        raise HTTPException(400, "Give the service level a name.")
    level = ServiceLevel(
        contract_id=contract.sr_no, name=payload.name.strip(),
        metric=payload.metric.strip() or "uptime_pct", unit=payload.unit.strip() or "%",
        target=payload.target,
        direction=service_levels.normalise_direction(payload.direction, payload.metric),
        period=payload.period if payload.period in service_levels.PERIODS else "monthly",
        credit_tiers=service_levels.clean_tiers(payload.credit_tiers),
        period_fee=payload.period_fee,
        currency=payload.currency or contract.currency or "INR",
        claim_window_days=payload.claim_window_days,
        source_text=payload.source_text,
    )
    db.add(level)
    db.flush()
    log_action(db, "contract", sr_no, "SLA_ADD", user_id=user.id,
               field="service_level", new_value=level.name)
    db.commit()
    return _level_out(level, [])


@router.patch("/service-levels/{level_id}")
def update_level(level_id: int, payload: LevelIn, db: Session = Depends(get_db),
                 user: User = Depends(require_validator)):
    """Change a commitment.

    Readings already taken keep the verdict and the credit they were given. The
    stored figure is a claim against a counterparty, and rewriting history
    because the tier table was corrected afterwards would leave the register
    disagreeing with what was invoiced.
    """
    level = _level(db, level_id, user)
    level.name = payload.name.strip() or level.name
    level.metric = payload.metric.strip() or level.metric
    level.unit = payload.unit.strip() or level.unit
    level.target = payload.target
    level.direction = service_levels.normalise_direction(payload.direction, payload.metric)
    if payload.period in service_levels.PERIODS:
        level.period = payload.period
    level.credit_tiers = service_levels.clean_tiers(payload.credit_tiers)
    level.period_fee = payload.period_fee
    level.currency = payload.currency or level.currency
    level.claim_window_days = payload.claim_window_days
    level.source_text = payload.source_text
    log_action(db, "contract", level.contract_id, "SLA_UPDATE", user_id=user.id,
               field="service_level", new_value=level.name)
    db.commit()
    readings = _readings_for(db, [level.id]).get(level.id, [])
    return _level_out(level, readings)


@router.delete("/service-levels/{level_id}")
def delete_level(level_id: int, db: Session = Depends(get_db),
                 user: User = Depends(require_validator)):
    from datetime import datetime, timezone

    level = _level(db, level_id, user)
    level.deleted_at = datetime.now(timezone.utc)
    log_action(db, "contract", level.contract_id, "SLA_REMOVE", user_id=user.id,
               field="service_level", old_value=level.name)
    db.commit()
    return {"ok": True}


@router.post("/service-levels/{level_id}/readings", status_code=201)
def add_reading(level_id: int, payload: ReadingIn, db: Session = Depends(get_db),
                user: User = Depends(require_validator)):
    """Record what the vendor delivered in a period.

    A breach raises an obligation with the claim deadline on it. That is the
    step that recovers the money: a leakage report is read quarterly at best,
    while an obligation is chased by the reminder run that already exists.
    """
    level = _level(db, level_id, user)
    try:
        reading = service_levels.record_reading(
            db, level, payload.period_start, payload.value,
            note=payload.note, user_id=user.id)
    except service_levels.ServiceLevelError as exc:
        raise HTTPException(400, str(exc))
    db.flush()
    raised = service_levels.raise_claim_obligation(db, level, reading, user_id=user.id)
    log_action(db, "contract", level.contract_id, "SLA_READING", user_id=user.id,
               field=level.name,
               new_value=f"{payload.period_start:%Y-%m} {payload.value}{level.unit}"
                         f"{'' if reading.met else ' — breach'}")
    db.commit()
    return {**_reading_out(reading), "obligation_raised": raised is not None}


@router.patch("/readings/{reading_id}/claim")
def set_claim(reading_id: int, payload: ClaimIn, db: Session = Depends(get_db),
              user: User = Depends(require_validator)):
    reading = db.get(ServiceLevelReading, reading_id)
    if reading is None or reading.deleted_at is not None:
        raise HTTPException(404, "Reading not found")
    level = _level(db, reading.service_level_id, user)
    before = reading.claim_status.value
    try:
        service_levels.set_claim(db, reading, payload.status,
                                 reference=payload.reference, reason=payload.reason)
    except service_levels.ServiceLevelError as exc:
        raise HTTPException(400, str(exc))
    log_action(db, "contract", level.contract_id, "SLA_CLAIM", user_id=user.id,
               field=level.name, old_value=before, new_value=reading.claim_status.value)
    db.commit()
    return _reading_out(reading)


@report_router.get("/leakage")
def leakage_report(db: Session = Depends(get_db), user: User = Depends(require_viewer)):
    if service_levels.expire_overdue(db):
        db.commit()
    return leakage.report(db, user)


@report_router.get("/leakage/export.csv")
def leakage_csv(db: Session = Depends(get_db), user: User = Depends(require_viewer)):
    text = leakage.csv_text(db, user)
    return Response(
        content=text, media_type="text/csv",
        headers={"Content-Disposition":
                 f'attachment; filename="value-leakage-{date.today().isoformat()}.csv"'},
    )
