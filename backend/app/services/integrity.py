"""Tamper-evidence for the audit log and the stored documents (R12).

Two questions get asked when a contract is disputed, and neither had an answer
better than "it was on our server":

*Is this the document that was signed?* Files sit on a filesystem that
administrators, backup software and restore procedures can all write to. A hash
was computed at ingestion and then never looked at again. Now it is checked
when the document is served — the moment it is being relied upon.

*Has the history been edited?* `audit.py` called itself an immutable audit
trail, but nothing enforced that: a row could be updated or deleted with one
statement and nothing would show. Each entry now carries a hash covering its
own contents *and the previous entry's hash*, so changing or removing any row
breaks every hash after it. That does not prevent tampering — nothing in the
database can — but it makes it visible, which is what an auditor is asking for.

The chain is sealed at flush time, in insertion order, by a session hook rather
than by each caller, because a call site that forgets would leave a hole in the
one structure whose value is having no holes.
"""
from __future__ import annotations

import hashlib
import logging
from datetime import datetime, timezone
from typing import TYPE_CHECKING
from pathlib import Path

from sqlalchemy import event
from sqlalchemy.orm import Session

# Models are imported inside the functions, not here. The sealing hook is
# attached where the session factory is created, so a module-level import would
# make database → integrity → models → database a cycle.
if TYPE_CHECKING:                                   # pragma: no cover
    from ..models import AuditLog, Contract

log = logging.getLogger(__name__)

# Read in blocks rather than whole: a scanned contract can be tens of megabytes
# and there is no reason to hold one in memory to hash it.
_CHUNK = 1024 * 1024

GENESIS = "0" * 64


def file_sha256(path: str | Path) -> str | None:
    """The hash of a file on disk, or None if it is not readable."""
    try:
        digest = hashlib.sha256()
        with open(path, "rb") as handle:
            while chunk := handle.read(_CHUNK):
                digest.update(chunk)
        return digest.hexdigest()
    except OSError:
        return None


# ---------------------------------------------------------------------------
# Audit hash chain
# ---------------------------------------------------------------------------

def _canonical_time(value: datetime | None) -> str:
    """A timestamp that reads the same before and after the database.

    Sealing happens before the row exists, verification after it comes back, and
    the two must produce identical text. SQLite hands back a naive datetime
    where Postgres hands back an aware one, so both are normalised to naive UTC
    — otherwise every entry verifies on one backend and none on the other.
    """
    if value is None:
        return ""
    if value.tzinfo is not None:
        value = value.astimezone(timezone.utc).replace(tzinfo=None)
    return value.isoformat(timespec="microseconds")


def entry_payload(row: "AuditLog") -> str:
    """The canonical string an entry's hash covers.

    Every field a reader would rely on, joined by a character that cannot occur
    in any of them. Without the separator, moving text from one field to the
    next would leave the hash unchanged — "old_value=ab, new_value=c" and
    "old_value=a, new_value=bc" must not agree.

    The row's own id is deliberately *not* covered. Sealing happens in
    `before_flush`, where the database has not assigned one yet; including it
    hashed an empty id at write time and a real one at read time, so every
    entry failed verification the moment it was written. The chain's position
    is what fixes an entry in the history, not its primary key.
    """
    parts = [
        row.entity_type or "", str(row.entity_id or ""),
        row.action or "", row.field or "", row.old_value or "", row.new_value or "",
        str(row.user_id or ""), _canonical_time(row.created_at),
    ]
    return "\x1f".join(parts)


def compute_hash(row: "AuditLog", prev_hash: str) -> str:
    return hashlib.sha256(f"{prev_hash}\x1e{entry_payload(row)}".encode()).hexdigest()


def chain_tip(db: Session) -> str:
    """The hash of the most recent sealed entry, or the genesis value."""
    from ..models import AuditLog

    row = (
        db.query(AuditLog.entry_hash)
        .filter(AuditLog.entry_hash.isnot(None))
        .order_by(AuditLog.id.desc())
        .first()
    )
    return row[0] if row else GENESIS


def seal_pending(db: Session) -> int:
    """Hash every audit row this session is about to insert, in order.

    Called from a `before_flush` hook so no caller has to remember. The rows do
    not have ids yet at that point, which is why `entry_payload` tolerates a
    missing one: the id is assigned by the database and a row's own id is not
    what a reader relies on — the chain position is.
    """
    from ..models import AuditLog

    pending = [o for o in db.new if isinstance(o, AuditLog) and o.entry_hash is None]
    if not pending:
        return 0
    prev = chain_tip(db)
    for row in pending:
        if row.created_at is None:
            # Normally filled by the column default at flush; set it here so the
            # hash covers the same value the row ends up storing.
            row.created_at = datetime.now(timezone.utc)
        row.prev_hash = prev
        row.entry_hash = compute_hash(row, prev)
        prev = row.entry_hash
    return len(pending)


def install(session_factory) -> None:
    """Attach the sealing hook to a sessionmaker."""
    @event.listens_for(session_factory, "before_flush")
    def _seal(session, _flush_context, _instances):   # pragma: no cover - thin hook
        try:
            seal_pending(session)
        except Exception:
            # An audit row that cannot be hashed must still be written: losing
            # the entry entirely is strictly worse than losing its seal, and
            # the verifier reports an unsealed row rather than ignoring it.
            log.exception("Could not seal audit entries; writing them unsealed")


def verify_chain(db: Session, limit: int | None = None) -> dict:
    """Walk the chain and report the first entry that does not agree with it.

    Reports three states rather than a boolean, because they have different
    causes and different responses: `ok` verified, `unsealed` written before the
    chain existed (or while sealing failed), and `broken` — an entry whose
    stored hash does not match its contents, or whose link to the previous entry
    does not match. Only the last one means somebody changed the history.
    """
    from ..models import AuditLog

    query = db.query(AuditLog).order_by(AuditLog.id.asc())
    if limit:
        query = query.limit(limit)
    rows = query.all()

    checked = unsealed = 0
    prev = GENESIS
    problems: list[dict] = []
    for row in rows:
        if row.entry_hash is None:
            unsealed += 1
            continue
        expected = compute_hash(row, row.prev_hash or GENESIS)
        if expected != row.entry_hash:
            problems.append({"id": row.id, "reason": "contents do not match the stored hash",
                             "created_at": row.created_at.isoformat() if row.created_at else None})
        elif prev != GENESIS and row.prev_hash != prev:
            # The link is what catches a *deleted* row: the contents of every
            # surviving entry still hash correctly, but the chain skips.
            problems.append({"id": row.id, "reason": "chain is broken before this entry — "
                                                     "an earlier entry was changed or removed",
                             "created_at": row.created_at.isoformat() if row.created_at else None})
        checked += 1
        prev = row.entry_hash

    return {
        "ok": not problems,
        "entries": len(rows),
        "verified": checked,
        "unsealed": unsealed,
        "problems": problems[:20],
        "problem_count": len(problems),
        "tip": prev if prev != GENESIS else None,
    }


# ---------------------------------------------------------------------------
# Document integrity
# ---------------------------------------------------------------------------

def record_document_hash(db: Session, contract: "Contract") -> str | None:
    """Store the hash of a contract's document as filed.

    Taken from the ingestion record where there is one — that hash was computed
    when the file arrived, which is earlier and therefore better evidence than
    one computed now.
    """
    if not contract.contract_link:
        return None
    digest = None
    if contract.ingestion_file_id:
        from ..models import IngestionFile
        row = db.get(IngestionFile, contract.ingestion_file_id)
        if row is not None and row.sha256 and row.path == contract.contract_link:
            digest = row.sha256
    if digest is None:
        digest = file_sha256(contract.contract_link)
    if digest:
        contract.document_sha256 = digest
        contract.document_verified_at = datetime.now(timezone.utc)
    return digest


def check_document(db: Session, contract: "Contract") -> dict:
    """Compare the document on disk with the hash recorded for it.

    Returns a verdict rather than raising: a mismatch has to be *reported*, not
    used to withhold the document. Someone investigating a suspected alteration
    needs to see the file more than anyone, and refusing to serve it would hide
    the evidence along with the problem.
    """
    if not contract.contract_link:
        return {"status": "no_document"}
    actual = file_sha256(contract.contract_link)
    if actual is None:
        return {"status": "missing", "expected": contract.document_sha256}
    if not contract.document_sha256:
        # First look at a document filed before hashing existed: record what is
        # there now. It establishes a baseline going forward and is honest about
        # being one — `first_seen`, not `ok`.
        contract.document_sha256 = actual
        contract.document_verified_at = datetime.now(timezone.utc)
        db.commit()
        return {"status": "first_seen", "sha256": actual}
    if actual != contract.document_sha256:
        return {"status": "modified", "expected": contract.document_sha256, "actual": actual}
    contract.document_verified_at = datetime.now(timezone.utc)
    db.commit()
    return {"status": "ok", "sha256": actual}


def sweep_documents(db: Session, limit: int = 500) -> dict:
    """Check every stored document. For the scheduled integrity report."""
    from ..models import Contract

    rows = (
        db.query(Contract)
        .filter(Contract.deleted_at.is_(None), Contract.contract_link.isnot(None))
        .order_by(Contract.sr_no)
        .limit(limit)
        .all()
    )
    counts: dict[str, int] = {}
    modified: list[dict] = []
    for contract in rows:
        verdict = check_document(db, contract)
        counts[verdict["status"]] = counts.get(verdict["status"], 0) + 1
        if verdict["status"] in ("modified", "missing"):
            modified.append({"sr_no": contract.sr_no, "status": verdict["status"],
                             "filename": Path(contract.contract_link).name})
    return {"checked": len(rows), "by_status": counts, "problems": modified[:50],
            "ok": not modified}
