"""Producing a redacted copy of a contract (R13).

Two endpoints and a deliberate gap between them. `preview` proposes spans and
changes nothing; `produce` takes the spans a person approved and returns the
file. Detection never decides on its own — an automatic redaction that silently
misses a name is worse than none, because it gets trusted.

The produced file is checked before it is handed over: the text of every
approved span is looked for in the finished PDF, and the download is refused if
any of it can still be read. That check is cheap and it is the difference
between "the rectangle is drawn" and "the words are gone".
"""
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ..audit import log_action
from ..auth import require_validator
from ..database import get_db
from ..models import Contract, User
from ..services import record_access, redaction

router = APIRouter(prefix="/contracts", tags=["redaction"])


class PreviewIn(BaseModel):
    categories: list[str] | None = None
    terms: list[str] | None = None


class SpanIn(BaseModel):
    start: int
    end: int
    category: str = "custom"


class ProduceIn(BaseModel):
    spans: list[SpanIn]
    reason: str


def _contract_text(db: Session, sr_no: int, user: User) -> tuple[Contract, str]:
    contract = db.get(Contract, sr_no)
    if contract is None or contract.deleted_at is not None:
        raise HTTPException(404, "Contract not found")
    record_access.assert_can_view(db, user, contract)
    text = contract.extracted_text or ""
    if not text.strip():
        raise HTTPException(
            400,
            "There is no extracted text for this contract, so there is nothing to "
            "redact from. Re-run extraction first — a redacted copy is built from "
            "the text, not from the original file.")
    return contract, text


@router.post("/{sr_no}/redaction/preview")
def preview(sr_no: int, payload: PreviewIn, db: Session = Depends(get_db),
            user: User = Depends(require_validator)):
    """What would be removed, with the surrounding words so a person can judge.

    Returns the text as well: the spans are offsets into it, and a reviewer
    ticking them off needs to see them in place rather than as a list of
    fragments out of context.
    """
    contract, text = _contract_text(db, sr_no, user)
    categories = set(payload.categories) if payload.categories is not None else None
    spans = redaction.detect(text, categories=categories, terms=payload.terms)
    return {
        "text": text,
        "spans": spans,
        "summary": redaction.summarise(spans),
        "categories": [{"key": k, "label": v} for k, v in redaction.CATEGORIES.items()],
    }


@router.post("/{sr_no}/redaction")
def produce(sr_no: int, payload: ProduceIn, db: Session = Depends(get_db),
            user: User = Depends(require_validator)):
    """Build the approved copy and hand it back.

    Recorded in the audit log with the reason and the count: a redacted copy is
    a contract leaving the building, and "who gave this to whom, and why" is the
    question asked afterwards.
    """
    contract, text = _contract_text(db, sr_no, user)
    reason = (payload.reason or "").strip()
    if not reason:
        # The reason goes on the copy itself. A redacted document that does not
        # say why it exists invites the reader to guess.
        raise HTTPException(400, "Say what this copy is being produced for.")

    spans = [s.model_dump() for s in payload.spans]
    for span in spans:
        span["text"] = text[span["start"]:span["end"]]
    try:
        spans = redaction.merge(spans, text)
        pdf = redaction.build_pdf(contract, text, spans, reason=reason,
                                  by=user.name or user.email,
                                  when=datetime.now(timezone.utc))
        leaked = redaction.verify(pdf, [s["text"] for s in spans])
    except redaction.RedactionError as exc:
        raise HTTPException(400, str(exc))
    if leaked:
        # Should be impossible — the copy is built from redacted text and the
        # original is never embedded. If it ever happens, nothing goes out.
        raise HTTPException(
            500,
            f"{len(leaked)} redacted passage(s) are still readable in the generated "
            f"copy, so it has not been produced. Please report this.")

    log_action(db, "contract", sr_no, "REDACTED_COPY", user_id=user.id,
               field="reason", new_value=f"{reason} ({len(spans)} passages removed)")
    db.commit()
    filename = f"contract-{sr_no}-redacted.pdf"
    return Response(
        content=pdf, media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
