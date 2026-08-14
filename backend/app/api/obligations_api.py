"""Obligation portfolio (G4/D1): a cross-contract view of every obligation in
the milestone register, with owner/status/type filters and a summary. Individual
obligations are created/edited via the contract milestones endpoints; this router
is the read-across-the-repository layer plus portfolio stats."""
from datetime import date

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session, joinedload

from ..auth import require_viewer
from ..database import get_db
from ..models import Contract, ContractMilestone, ContractStatus, MilestoneStatus, User

router = APIRouter(prefix="/obligations", tags=["obligations"])


def _out(m: ContractMilestone) -> dict:
    c = m.contract
    return {
        "id": m.id, "contract_id": m.contract_id,
        "vendor_name": (c.signing_entity or c.vendor_name_raw) if c else None,
        "contract_type": c.contract_type if c else None,
        "title": m.title, "obligation_type": m.obligation_type,
        "owner_party": m.owner_party, "owner_user_id": m.owner_user_id,
        "owner_user_name": m.owner_user.name if m.owner_user_id and m.owner_user else None,
        "frequency": m.frequency,
        "due_date": m.due_date.isoformat() if m.due_date else None,
        "status": m.status.value,
        "overdue": bool(m.status == MilestoneStatus.PENDING and m.due_date and m.due_date < date.today()),
        "ai_generated": bool(m.ai_generated),
    }


def _base_query(db: Session):
    return (
        db.query(ContractMilestone)
        .join(Contract, Contract.sr_no == ContractMilestone.contract_id)
        .options(joinedload(ContractMilestone.contract), joinedload(ContractMilestone.owner_user))
        .filter(ContractMilestone.deleted_at.is_(None))
        .filter(Contract.deleted_at.is_(None))
        .filter(Contract.status == ContractStatus.VALIDATED)
    )


@router.get("")
def list_obligations(
    owner: str | None = None,          # "me" to limit to obligations assigned to the caller
    status: str | None = None,         # PENDING | DONE
    obligation_type: str | None = None,
    owner_party: str | None = None,    # us | counterparty | both
    overdue: bool = False,
    contract_id: int | None = None,
    limit: int = 500,
    db: Session = Depends(get_db), user: User = Depends(require_viewer),
):
    q = _base_query(db)
    if owner == "me":
        q = q.filter(ContractMilestone.owner_user_id == user.id)
    if status:
        try:
            q = q.filter(ContractMilestone.status == MilestoneStatus(status))
        except ValueError:
            pass
    if obligation_type:
        q = q.filter(ContractMilestone.obligation_type == obligation_type)
    if owner_party:
        q = q.filter(ContractMilestone.owner_party == owner_party)
    if contract_id:
        q = q.filter(ContractMilestone.contract_id == contract_id)
    if overdue:
        q = q.filter(ContractMilestone.status == MilestoneStatus.PENDING,
                     ContractMilestone.due_date.isnot(None),
                     ContractMilestone.due_date < date.today())
    rows = (
        q.order_by(ContractMilestone.due_date.is_(None), ContractMilestone.due_date,
                   ContractMilestone.id)
        .limit(min(limit, 2000)).all()
    )
    return {"obligations": [_out(m) for m in rows]}


@router.get("/stats")
def obligation_stats(db: Session = Depends(get_db), user: User = Depends(require_viewer)):
    """Portfolio summary: open/done/overdue counts, a per-type breakdown, and how
    many are assigned to the caller."""
    rows = _base_query(db).all()
    today = date.today()
    total = len(rows)
    done = sum(1 for m in rows if m.status == MilestoneStatus.DONE)
    open_ = total - done
    overdue = sum(1 for m in rows
                  if m.status == MilestoneStatus.PENDING and m.due_date and m.due_date < today)
    mine_open = sum(1 for m in rows
                    if m.owner_user_id == user.id and m.status == MilestoneStatus.PENDING)
    by_type: dict[str, int] = {}
    for m in rows:
        if m.status == MilestoneStatus.PENDING:
            by_type[m.obligation_type or "other"] = by_type.get(m.obligation_type or "other", 0) + 1
    return {"total": total, "open": open_, "done": done, "overdue": overdue,
            "mine_open": mine_open,
            "by_type": [{"type": k, "count": v} for k, v in sorted(by_type.items(), key=lambda x: -x[1])]}
