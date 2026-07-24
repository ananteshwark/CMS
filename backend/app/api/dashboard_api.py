from datetime import date, timedelta

from fastapi import APIRouter, Depends
from sqlalchemy import func
from sqlalchemy.orm import Session

from ..auth import require_viewer
from ..database import get_db
from ..models import (
    Contract,
    ContractStatus,
    Department,
    IngestionFile,
    IngestionStatus,
    LifecycleStatus,
    User,
)
from ..serializers import contract_out, ingestion_out

router = APIRouter(prefix="/dashboard", tags=["dashboard"])


@router.get("")
def dashboard(db: Session = Depends(get_db), _: User = Depends(require_viewer)):
    today = date.today()
    active = (
        db.query(Contract)
        .filter(Contract.status == ContractStatus.VALIDATED)
        .filter(Contract.deleted_at.is_(None))
        .filter(Contract.lifecycle_status.in_([LifecycleStatus.ACTIVE, LifecycleStatus.EXPIRED]))
    )

    def expiring(days: int):
        return (
            active.filter(Contract.end_date.isnot(None))
            .filter(Contract.end_date >= today)
            .filter(Contract.end_date <= today + timedelta(days=days))
            .all()
        )

    exp30, exp60, exp90 = expiring(30), expiring(60), expiring(90)

    def grouped_by_dept(contracts):
        groups: dict[str, list] = {}
        for c in contracts:
            key = c.department.name if c.department else "(unassigned)"
            groups.setdefault(key, []).append(contract_out(c))
        return groups

    dept_stats = (
        db.query(
            Department.name,
            func.count(Contract.sr_no),
            func.coalesce(func.sum(Contract.contract_value), 0),
        )
        .outerjoin(Contract, (Contract.department_id == Department.id) & Contract.deleted_at.is_(None))
        .filter(Department.deleted_at.is_(None))
        .group_by(Department.name)
        .all()
    )

    # Expiries per month for the next 12 months (for the trend chart)
    month_keys: list[str] = []
    y, mo = today.year, today.month
    for _ in range(12):
        month_keys.append(f"{y:04d}-{mo:02d}")
        mo += 1
        if mo > 12:
            mo = 1
            y += 1
    month_counts = {k: 0 for k in month_keys}
    for c in active.filter(Contract.end_date.isnot(None)).filter(Contract.end_date >= today).all():
        key = c.end_date.strftime("%Y-%m")
        if key in month_counts:
            month_counts[key] += 1
    expiry_by_month = [{"month": k, "count": month_counts[k]} for k in month_keys]

    recent_ingestion = (
        db.query(IngestionFile).order_by(IngestionFile.detected_at.desc()).limit(15).all()
    )
    failed = (
        db.query(IngestionFile)
        .filter(IngestionFile.status == IngestionStatus.FAILED)
        .order_by(IngestionFile.detected_at.desc())
        .limit(15)
        .all()
    )

    return {
        "pending_validation": db.query(Contract)
        .filter(Contract.status == ContractStatus.PENDING_VALIDATION, Contract.deleted_at.is_(None))
        .count(),
        "total_validated": active.count(),
        "expiring": {
            "30": {"count": len(exp30), "by_department": grouped_by_dept(exp30)},
            "60": {"count": len(exp60), "by_department": grouped_by_dept(exp60)},
            "90": {"count": len(exp90), "by_department": grouped_by_dept(exp90)},
        },
        "departments": [
            {"name": name, "contract_count": count, "total_value": float(value)}
            for name, count, value in dept_stats
        ],
        "expiry_by_month": expiry_by_month,
        "recent_ingestion": [ingestion_out(f) for f in recent_ingestion],
        "failed_extractions": [ingestion_out(f) for f in failed],
    }
