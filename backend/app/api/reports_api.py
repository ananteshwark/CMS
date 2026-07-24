from datetime import date, timedelta

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from sqlalchemy import func
from sqlalchemy.orm import Session

from ..auth import require_viewer
from ..database import get_db
from ..models import Contract, ContractStatus, Department, User, Vendor
from ..serializers import contract_out, vendor_out
from ..services.excel_export import contracts_to_register_xlsx
from ..services.text_search import make_snippet

router = APIRouter(tags=["reports"])


def _xlsx_response(data: bytes, filename: str) -> Response:
    return Response(
        content=data,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


def _base_query(db: Session):
    return db.query(Contract).filter(Contract.deleted_at.is_(None))


@router.get("/reports/register")
def register_export(db: Session = Depends(get_db), _: User = Depends(require_viewer)):
    contracts = _base_query(db).order_by(Contract.sr_no).all()
    return _xlsx_response(contracts_to_register_xlsx(contracts), "contract_register.xlsx")


@router.get("/reports/expiry")
def expiry_report(days: int = 90, db: Session = Depends(get_db), _: User = Depends(require_viewer)):
    today = date.today()
    contracts = (
        _base_query(db)
        .filter(Contract.status == ContractStatus.VALIDATED)
        .filter(Contract.end_date.isnot(None))
        .filter(Contract.end_date <= today + timedelta(days=days))
        .order_by(Contract.end_date)
        .all()
    )
    return _xlsx_response(
        contracts_to_register_xlsx(contracts, title=f"Expiring in {days} days"),
        f"expiry_report_{days}d.xlsx",
    )


@router.get("/reports/department/{dept_id}")
def department_report(dept_id: int, db: Session = Depends(get_db), _: User = Depends(require_viewer)):
    dept = db.get(Department, dept_id)
    if dept is None:
        raise HTTPException(404, "Department not found")
    contracts = _base_query(db).filter(Contract.department_id == dept_id).order_by(Contract.sr_no).all()
    return _xlsx_response(
        contracts_to_register_xlsx(contracts, title=dept.name), f"department_{dept_id}_report.xlsx"
    )


@router.get("/reports/vendor-spend")
def vendor_spend(db: Session = Depends(get_db), _: User = Depends(require_viewer)):
    rows = (
        db.query(
            Vendor.id,
            Vendor.name,
            func.count(Contract.sr_no),
            func.coalesce(func.sum(Contract.contract_value), 0),
        )
        .join(Contract, Contract.vendor_id == Vendor.id)
        .filter(Contract.deleted_at.is_(None))
        .group_by(Vendor.id, Vendor.name)
        .order_by(func.sum(Contract.contract_value).desc())
        .all()
    )
    return [
        {"vendor_id": vid, "vendor": name, "contract_count": count, "total_value": float(value)}
        for vid, name, count, value in rows
    ]


@router.get("/search")
def global_search(q: str, db: Session = Depends(get_db), _: User = Depends(require_viewer)):
    """Global search across vendors, PO numbers, departments and contract services."""
    like = f"%{q}%"
    vendors = (
        db.query(Vendor)
        .filter(Vendor.deleted_at.is_(None))
        .filter(Vendor.name.ilike(like) | Vendor.normalized_name.ilike(like))
        .limit(10)
        .all()
    )
    contracts = (
        _base_query(db)
        .outerjoin(Vendor, Contract.vendor_id == Vendor.id)
        .outerjoin(Department, Contract.department_id == Department.id)
        .filter(
            Contract.po_number.ilike(like)
            | Contract.contract_service.ilike(like)
            | Contract.vendor_name_raw.ilike(like)
            | Vendor.name.ilike(like)
            | Department.name.ilike(like)
        )
        .limit(25)
        .all()
    )
    # Full-text matches in the extracted document body, with a snippet
    contract_ids = {c.sr_no for c in contracts}
    text_hits = (
        _base_query(db)
        .filter(Contract.extracted_text.ilike(like))
        .filter(Contract.sr_no.notin_(contract_ids) if contract_ids else True)
        .limit(15)
        .all()
    )
    text_matches = [
        {**contract_out(c), "snippet": make_snippet(c.extracted_text, q)}
        for c in text_hits
    ]
    return {
        "vendors": [vendor_out(v) for v in vendors],
        "contracts": [contract_out(c) for c in contracts],
        "text_matches": text_matches,
    }
