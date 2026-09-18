"""What an API token is allowed to do, and how a retry avoids doing it twice (R8).

The public API was read-only, so integration ran one way: an ERP or a
procurement tool could see the register but could not raise a contract request,
attach a document or close a milestone. Cloud SaaS connectors are rightly out of
scope for an air-gapped install, which makes the open API the *only* integration
route — and half of it was missing.

Two things have to be right before a write API is safe to offer.

*Least privilege.* A token issued two years ago for a BI dashboard must not gain
the ability to create records because a later release added the capability. So
scopes default to read, an absent list reads as read, and a write endpoint names
the scope it needs.

*Exactly once.* An integration whose request times out cannot tell whether it
arrived. Left alone it retries, and that means two contract requests or a
milestone closed twice. An `Idempotency-Key` header makes the retry return what
the first attempt returned instead of acting again.
"""
from __future__ import annotations

import hashlib
import json
import logging

from fastapi import HTTPException

from ..models import ApiIdempotencyKey, ApiToken

log = logging.getLogger(__name__)

READ = "read"
WRITE_REQUESTS = "write:requests"
WRITE_DOCUMENTS = "write:documents"
WRITE_OBLIGATIONS = "write:obligations"
WRITE_NOTES = "write:notes"

ALL_SCOPES = (READ, WRITE_REQUESTS, WRITE_DOCUMENTS, WRITE_OBLIGATIONS, WRITE_NOTES)

# What each scope actually lets a caller do, in the words an administrator
# issuing a token needs. Shown in the admin screen beside the checkbox.
SCOPE_HELP = {
    READ: "Read contracts, milestones and the event catalogue.",
    WRITE_REQUESTS: "Raise contract requests — the front door for a purchasing system.",
    WRITE_DOCUMENTS: "Attach documents to an existing contract.",
    WRITE_OBLIGATIONS: "Update obligations and mark them complete.",
    WRITE_NOTES: "Add notes to a contract.",
}


def scopes_of(token: ApiToken) -> set[str]:
    """The scopes a token holds.

    An empty or missing list is read-only rather than "everything". Tokens
    predate this column, and the alternative reading would have silently handed
    write access to every integration on the day it shipped.
    """
    held = {s for s in (token.scopes or []) if s in ALL_SCOPES}
    return held or {READ}


def clean_scopes(raw) -> list[str]:
    """The scopes from an admin request, dropping anything unrecognised.

    A typo narrows rather than widens, and `read` is always present: a token
    that may write but not read would be a shape nobody expects and every
    caller would trip over.
    """
    if not isinstance(raw, (list, tuple, set)):
        return [READ]
    kept = {s.strip() for s in raw if isinstance(s, str) and s.strip() in ALL_SCOPES}
    kept.add(READ)
    return sorted(kept)


def require_scope(token: ApiToken, scope: str) -> None:
    if scope not in scopes_of(token):
        raise HTTPException(
            403,
            f"This API token does not hold the {scope!r} scope. An administrator can "
            f"add it in Admin Settings → API tokens.",
        )


# ---------------------------------------------------------------------------
# Idempotency
# ---------------------------------------------------------------------------

def body_hash(payload) -> str:
    """A stable fingerprint of a request body.

    Sorted keys so the same body serialised differently by two client libraries
    still matches — otherwise a legitimate retry would look like a different
    request and act twice, which is the failure this exists to prevent.
    """
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, default=str).encode()
    ).hexdigest()


def replay(db, token: ApiToken, key: str | None, endpoint: str, payload) -> dict | None:
    """The response a previous identical request got, if there was one.

    Raises 409 when the same key arrives with a *different* body: that is a
    client bug — a key reused across two genuinely different writes — and
    replaying the first response would hide it while silently dropping the
    second write.
    """
    if not key:
        return None
    row = (
        db.query(ApiIdempotencyKey)
        .filter(ApiIdempotencyKey.token_id == token.id, ApiIdempotencyKey.key == key)
        .first()
    )
    if row is None:
        return None
    if row.endpoint != endpoint or row.request_hash != body_hash(payload):
        raise HTTPException(
            409,
            "That Idempotency-Key has already been used for a different request. "
            "Use a fresh key for each distinct write.",
        )
    return json.loads(row.response_json)


def remember(db, token: ApiToken, key: str | None, endpoint: str, payload,
             response: dict) -> None:
    """Record what a write returned, so its retry returns the same."""
    if not key:
        return
    db.add(ApiIdempotencyKey(
        token_id=token.id, key=key[:128], endpoint=endpoint,
        request_hash=body_hash(payload), response_json=json.dumps(response, default=str),
    ))
