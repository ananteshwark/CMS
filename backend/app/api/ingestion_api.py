from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from ..auth import require_validator, require_viewer
from ..database import get_db
from ..models import IngestionFile, IngestionStatus, User
from ..serializers import ingestion_out
from ..services.extraction_worker import extraction_queue

router = APIRouter(prefix="/ingestion", tags=["ingestion"])


@router.get("")
def list_ingestion(
    status: str | None = None,
    q: str | None = None,
    limit: int = 200,
    offset: int = 0,
    db: Session = Depends(get_db),
    _: User = Depends(require_viewer),
):
    query = db.query(IngestionFile).order_by(IngestionFile.detected_at.desc())
    if status:
        try:
            query = query.filter(IngestionFile.status == IngestionStatus(status))
        except ValueError:
            raise HTTPException(400, f"Invalid status: {status}")
    if q:
        query = query.filter(IngestionFile.filename.ilike(f"%{q}%"))
    total = query.count()
    rows = query.limit(min(limit, 500)).offset(offset).all()
    return {"total": total, "items": [ingestion_out(f) for f in rows]}


@router.get("/token-usage")
def token_usage(db: Session = Depends(get_db), _: User = Depends(require_viewer)):
    """Aggregate AI token consumption across all processed files."""
    from sqlalchemy import func
    inp, out = (
        db.query(
            func.coalesce(func.sum(IngestionFile.input_tokens), 0),
            func.coalesce(func.sum(IngestionFile.output_tokens), 0),
        ).one()
    )
    files = db.query(IngestionFile).filter(IngestionFile.input_tokens.isnot(None)).count()
    return {
        "input_tokens": int(inp),
        "output_tokens": int(out),
        "total_tokens": int(inp) + int(out),
        "files_processed": int(files),
    }


@router.get("/{ingestion_id}")
def get_ingestion(ingestion_id: int, db: Session = Depends(get_db), _: User = Depends(require_viewer)):
    record = db.get(IngestionFile, ingestion_id)
    if record is None:
        raise HTTPException(404, "Ingestion record not found")
    return ingestion_out(record)


@router.post("/{ingestion_id}/retry")
def retry_ingestion(
    ingestion_id: int, db: Session = Depends(get_db), _: User = Depends(require_validator)
):
    record = db.get(IngestionFile, ingestion_id)
    if record is None:
        raise HTTPException(404, "Ingestion record not found")
    if record.status != IngestionStatus.FAILED:
        raise HTTPException(400, "Only failed extractions can be retried")
    record.status = IngestionStatus.QUEUED
    record.error = None
    db.commit()
    extraction_queue.put(record.id)
    return ingestion_out(record)
