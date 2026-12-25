"""Documented, read-only REST API (G17) authenticated by an API token, plus the
event catalog for the outbound webhooks. Intended for internal integrations
(BI tools, iPaaS on the internal network). Token is passed as `X-API-Key`."""
import hashlib
from datetime import date, datetime, timezone

from fastapi import APIRouter, Depends, File, Form, Header, HTTPException, Query, UploadFile
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import ApiToken, Contract, ContractMilestone, ContractStatus, MilestoneStatus
from ..serializers import contract_out
from ..services import record_access
from ..services.event_webhooks import EVENT_TYPES

router = APIRouter(prefix="/v1", tags=["public-api"])


def hash_token(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


def require_api_token(x_api_key: str | None = Header(default=None),
                      db: Session = Depends(get_db)) -> ApiToken:
    if not x_api_key:
        raise HTTPException(401, "Missing X-API-Key header")
    tok = (
        db.query(ApiToken)
        .filter(ApiToken.token_hash == hash_token(x_api_key.strip()),
                ApiToken.deleted_at.is_(None), ApiToken.active.is_(True))
        .first()
    )
    if tok is None:
        raise HTTPException(401, "Invalid API token")
    if tok.expires_at and tok.expires_at.replace(tzinfo=None) < datetime.now(timezone.utc).replace(tzinfo=None):
        raise HTTPException(401, "API token has expired")
    tok.last_used_at = datetime.now(timezone.utc)
    db.commit()
    return tok


@router.get("/ping")
def ping(_: ApiToken = Depends(require_api_token)):
    return {"ok": True, "service": "contract-ms", "api": "v1"}


@router.get("/contracts")
def api_list_contracts(
    status: str | None = None, contract_type: str | None = None, vendor_id: int | None = None,
    limit: int = Query(50, le=200), offset: int = 0,
    db: Session = Depends(get_db), _: ApiToken = Depends(require_api_token),
):
    # An API token is not a person: it has no department and no grants, so
    # record_access gives it the open tier only. An integration that needs a
    # classified contract should be given a named account, not a wider token.
    q = record_access.apply_visibility(
        db.query(Contract).filter(Contract.deleted_at.is_(None)), db, None)
    if status:
        try:
            q = q.filter(Contract.status == ContractStatus(status))
        except ValueError:
            raise HTTPException(400, "Invalid status")
    else:
        q = q.filter(Contract.status == ContractStatus.VALIDATED)
    if contract_type:
        q = q.filter(Contract.contract_type == contract_type)
    if vendor_id:
        q = q.filter(Contract.vendor_id == vendor_id)
    total = q.count()
    rows = q.order_by(Contract.sr_no.desc()).offset(offset).limit(limit).all()
    return {"total": total, "limit": limit, "offset": offset,
            "items": [contract_out(c) for c in rows]}


@router.get("/contracts/{sr_no}")
def api_get_contract(sr_no: int, db: Session = Depends(get_db), _: ApiToken = Depends(require_api_token)):
    c = db.get(Contract, sr_no)
    if c is None or c.deleted_at is not None:
        raise HTTPException(404, "Contract not found")
    record_access.assert_can_view(db, None, c)
    return contract_out(c, detail=True)


@router.get("/obligations")
def api_list_obligations(
    status: str | None = None, contract_id: int | None = None, limit: int = Query(100, le=500),
    db: Session = Depends(get_db), _: ApiToken = Depends(require_api_token),
):
    q = (
        db.query(ContractMilestone)
        .join(Contract, Contract.sr_no == ContractMilestone.contract_id)
        .filter(ContractMilestone.deleted_at.is_(None), Contract.deleted_at.is_(None))
        .filter(record_access.visible_filter(db, None))
    )
    if contract_id:
        q = q.filter(ContractMilestone.contract_id == contract_id)
    if status:
        try:
            q = q.filter(ContractMilestone.status == MilestoneStatus(status))
        except ValueError:
            raise HTTPException(400, "Invalid status")
    rows = q.order_by(ContractMilestone.due_date.is_(None), ContractMilestone.due_date).limit(limit).all()
    return {"items": [{
        "id": m.id, "contract_id": m.contract_id, "title": m.title,
        "obligation_type": m.obligation_type, "owner_party": m.owner_party,
        "due_date": m.due_date.isoformat() if m.due_date else None, "status": m.status.value,
    } for m in rows]}


@router.get("/events/catalog")
def api_event_catalog(_: ApiToken = Depends(require_api_token)):
    return {"events": _event_catalog()}


def _event_catalog() -> list[dict]:
    descriptions = {
        "contract.validated": "A contract passed validation and entered the active register.",
        "contract.rejected": "A contract was rejected during validation.",
        "contract.renewed": "A contract was renewed (a renewal thread advanced).",
        "contract.terminated": "A contract was terminated before its natural expiry.",
    }
    sample_data = {"sr_no": 123, "status": "VALIDATED", "vendor": "Acme Corp",
                   "contract_type": "MSA", "contract_value": 250000, "currency": "INR",
                   "start_date": "2026-01-01", "end_date": "2026-12-31"}
    return [{
        "event": e, "description": descriptions.get(e, ""),
        "sample_payload": {"event": e, "timestamp": "2026-01-01T00:00:00Z", "data": sample_data},
    } for e in sorted(EVENT_TYPES)]


# ---------------------------------------------------------------------------
# Writes (R8)
#
# Integration was one-directional: an ERP or procurement tool could read the
# register but not raise a request, attach a document or close a milestone. For
# an air-gapped install the open API is the only integration route, so half of
# it being missing meant half the integrations were impossible.
#
# Every write names the scope it needs and honours an Idempotency-Key, because
# an integration whose request times out cannot tell whether it arrived.
# ---------------------------------------------------------------------------

class RequestIn(BaseModel):
    title: str
    counterparty_name: str | None = None
    contract_type: str | None = None
    description: str | None = None
    estimated_value: float | None = None
    currency: str | None = None
    needed_by: date | None = None
    priority: str = "normal"
    department_id: int | None = None


class ObligationUpdate(BaseModel):
    status: str | None = None            # PENDING | DONE
    due_date: date | None = None
    note: str | None = None


class NoteIn(BaseModel):
    body: str


def _idempotent(db, token, key, endpoint, payload, produce):
    """Run a write once per Idempotency-Key, replaying the first response after.

    The key row is written in the same transaction as the write it describes, so
    the two cannot come apart: either both are there or neither is. Two copies
    of the same retry arriving at once are settled by the unique constraint —
    the loser's write rolls back with it and it replays the winner's response,
    which is what the caller would have got had they not overlapped.
    """
    from sqlalchemy.exc import IntegrityError

    from ..services import api_scopes

    cached = api_scopes.replay(db, token, key, endpoint, payload)
    if cached is not None:
        return cached
    response = produce()
    api_scopes.remember(db, token, key, endpoint, payload, response)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        cached = api_scopes.replay(db, token, key, endpoint, payload)
        if cached is None:
            raise
        return cached
    return response


@router.post("/contract-requests", status_code=201)
def api_create_request(
    payload: RequestIn,
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    db: Session = Depends(get_db),
    token: ApiToken = Depends(require_api_token),
):
    """Raise a contract request — the front door, for a purchasing system."""
    from ..audit import log_action
    from ..models import ContractRequest
    from ..services import api_scopes

    api_scopes.require_scope(token, api_scopes.WRITE_REQUESTS)
    if not (payload.title or "").strip():
        raise HTTPException(400, "A title is required.")

    def produce():
        row = ContractRequest(
            title=payload.title.strip(),
            counterparty_name=payload.counterparty_name,
            contract_type=payload.contract_type,
            description=payload.description,
            estimated_value=payload.estimated_value,
            currency=payload.currency,
            needed_by=payload.needed_by,
            priority=payload.priority if payload.priority in ("low", "normal", "high") else "normal",
            department_id=payload.department_id,
        )
        db.add(row)
        db.flush()
        # Attributed to the token, not to a person: nobody signed in, and
        # recording a user here would put a name against something they did not do.
        log_action(db, "contract_request", row.id, "CREATE", user_id=None,
                   field="api_token", new_value=token.name)
        return {"id": row.id, "status": row.status.value, "title": row.title}

    return _idempotent(db, token, idempotency_key, "POST /contract-requests",
                       payload.model_dump(), produce)


@router.post("/contracts/{sr_no}/documents", status_code=201)
def api_attach_document(
    sr_no: int,
    file: UploadFile = File(...),
    # Read from the multipart body, not the query string: that is where a
    # client library puts it when the caller passes it alongside the file.
    kind: str = Form("other"),
    db: Session = Depends(get_db),
    token: ApiToken = Depends(require_api_token),
):
    """Attach a document to a contract.

    Not idempotent by key: a file upload is not a JSON body to fingerprint, and
    a document that arrives twice is visible in the attachment list and can be
    removed, unlike a state change that happened twice.
    """
    from pathlib import Path

    from ..audit import log_action
    from ..config import settings as app_settings
    from ..models import ContractAttachment
    from ..services import api_scopes
    from ..services.upload_guard import ATTACHMENT_EXTS, save_upload

    api_scopes.require_scope(token, api_scopes.WRITE_DOCUMENTS)
    contract = db.get(Contract, sr_no)
    if contract is None or contract.deleted_at is not None:
        raise HTTPException(404, "Contract not found")
    record_access.assert_can_view(db, None, contract)

    folder = Path(app_settings.ATTACHMENTS_DIR) / str(sr_no)
    folder.mkdir(parents=True, exist_ok=True)
    name = Path(file.filename or "document.pdf").name
    # Written under a unique name. The screen overwrites a same-named file
    # because a person can see what they are replacing; an integration cannot,
    # and silently losing the earlier document is the worse failure.
    dest = folder / f"{int(datetime.now(timezone.utc).timestamp() * 1000)}__{name}"
    written = save_upload(file, dest, allowed_exts=ATTACHMENT_EXTS)

    row = ContractAttachment(
        contract_id=sr_no, filename=name, path=str(dest.resolve()),
        kind=kind if kind in ("amendment", "annexure", "signed", "other") else "other",
        size_bytes=written, uploaded_by_id=None,
    )
    db.add(row)
    db.flush()
    log_action(db, "contract", sr_no, "ADD_ATTACHMENT", user_id=None,
               field="api_token", new_value=f"{token.name}: {name}")
    db.commit()
    return {"id": row.id, "filename": name, "kind": row.kind, "size_bytes": written}


@router.patch("/obligations/{obligation_id}")
def api_update_obligation(
    obligation_id: int,
    payload: ObligationUpdate,
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    db: Session = Depends(get_db),
    token: ApiToken = Depends(require_api_token),
):
    """Update an obligation — the "close the milestone from our system" case."""
    from ..audit import log_action
    from ..models import MilestoneStatus
    from ..services import api_scopes, record_access

    api_scopes.require_scope(token, api_scopes.WRITE_OBLIGATIONS)
    row = db.get(ContractMilestone, obligation_id)
    if row is None or row.deleted_at is not None:
        raise HTTPException(404, "Obligation not found")
    contract = db.get(Contract, row.contract_id)
    if contract is None or contract.deleted_at is not None:
        raise HTTPException(404, "Obligation not found")
    # An obligation carries its contract's terms, so it inherits its visibility.
    record_access.assert_can_view(db, None, contract)

    def produce():
        if payload.status is not None:
            wanted = payload.status.strip().upper()
            if wanted not in ("PENDING", "DONE"):
                raise HTTPException(400, "status must be PENDING or DONE")
            row.status = MilestoneStatus[wanted]
            # Completion is a date as well as a flag: the obligation register and
            # every report read completed_at, so a milestone closed through the
            # API has to look exactly like one closed on the screen.
            if row.status is MilestoneStatus.DONE:
                row.completed_at = datetime.now(timezone.utc)
            else:
                row.completed_at = None
            # completed_by_id stays null — no person did this.
            row.completed_by_id = None
        if payload.due_date is not None:
            row.due_date = payload.due_date
        if payload.note:
            stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d")
            line = f"[{stamp} via {token.name}] {payload.note.strip()}"
            row.description = f"{row.description}\n{line}" if row.description else line
        log_action(db, "contract", row.contract_id, "OBLIGATION_UPDATE", user_id=None,
                   field="api_token", new_value=f"{token.name}: #{row.id} {row.status.value}")
        return {"id": row.id, "status": row.status.value,
                "due_date": row.due_date.isoformat() if row.due_date else None}

    return _idempotent(db, token, idempotency_key, f"PATCH /obligations/{obligation_id}",
                       payload.model_dump(), produce)


@router.post("/contracts/{sr_no}/notes", status_code=201)
def api_add_note(
    sr_no: int,
    payload: NoteIn,
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    db: Session = Depends(get_db),
    token: ApiToken = Depends(require_api_token),
):
    """Write a note back onto a contract — how an external system reports what
    it did with one."""
    from ..audit import log_action
    from ..models import ContractNote
    from ..services import api_scopes, record_access

    api_scopes.require_scope(token, api_scopes.WRITE_NOTES)
    contract = db.get(Contract, sr_no)
    if contract is None or contract.deleted_at is not None:
        raise HTTPException(404, "Contract not found")
    record_access.assert_can_view(db, None, contract)
    if not (payload.body or "").strip():
        raise HTTPException(400, "A note body is required.")

    def produce():
        row = ContractNote(contract_id=sr_no, body=payload.body.strip(), author_id=None)
        db.add(row)
        db.flush()
        log_action(db, "contract", sr_no, "NOTE", user_id=None,
                   field="api_token", new_value=token.name)
        return {"id": row.id, "body": row.body}

    return _idempotent(db, token, idempotency_key, f"POST /contracts/{sr_no}/notes",
                       payload.model_dump(), produce)


@router.get("/scopes")
def api_scopes_catalog(token: ApiToken = Depends(require_api_token)):
    """What this token may do, and what every scope means.

    Present so an integrator can find out why a call was refused without
    guessing or asking an administrator.
    """
    from ..services import api_scopes

    held = api_scopes.scopes_of(token)
    return {
        "token": token.name,
        "scopes": sorted(held),
        "available": [{"scope": s, "description": api_scopes.SCOPE_HELP[s],
                       "held": s in held}
                      for s in api_scopes.ALL_SCOPES],
    }
