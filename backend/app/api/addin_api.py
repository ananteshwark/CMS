"""Endpoints for the Word task pane.

Three groups, with different callers and therefore different gates:

- **Pairing from the CMS** (`/pair/start`, `/devices`) — the ordinary signed-in
  session, because the person is sitting in the browser.
- **Pairing from the pane** (`/pair/claim`) — nobody is authenticated yet; that
  is what the code is for.
- **Everything the pane does afterwards** — the pane's own credential, which
  acts as the person it was paired to and sees exactly what they see. Record
  access is not re-implemented here: these call the same services the web
  application calls.

The static files are anonymous by necessity. Word's webview fetches the page
before anybody has paired, so a gate there would mean the pane could never
load far enough to ask for a code. They contain no data.
"""
import logging
from pathlib import Path

from fastapi import APIRouter, Depends, Header, HTTPException, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from ..auth import get_current_user
from ..database import get_db
from ..models import User
from ..services import word_addin

log = logging.getLogger(__name__)

router = APIRouter(prefix="/addin", tags=["word add-in"])

STATIC = Path(__file__).resolve().parent.parent / "addin_static"

# The pane is a small page rather than the React bundle: it loads inside Word,
# it needs Office.js, and it has one job. Serving it from the SPA build would
# mean shipping the whole application into a 320px pane.
_TYPES = {".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
          ".css": "text/css; charset=utf-8", ".png": "image/png"}


def addin_user(
    x_cms_addin_token: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> User:
    """The person whose Word this is.

    A header rather than a cookie: the pane is on the same origin but Word's
    webview handles cookies inconsistently across platforms, and a credential
    that silently rides along is one an embedded page can be tricked into
    spending.
    """
    user = word_addin.user_for_token(db, x_cms_addin_token)
    if user is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Not paired")
    return user


# --------------------------------------------------------------------------
# Pairing


@router.post("/pair/start")
def pair_start(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Issue a pairing code to the person in the browser."""
    return word_addin.start_pairing(db, user)


class ClaimIn(BaseModel):
    code: str = Field(min_length=1, max_length=32)
    label: str = Field(default="Word", max_length=200)


@router.post("/pair/claim")
def pair_claim(payload: ClaimIn, db: Session = Depends(get_db)):
    """Trade a code for the pane's credential. Anonymous by design."""
    token = word_addin.claim_pairing(db, payload.code, payload.label)
    if token is None:
        # One answer for unknown, expired and already-used: anything more
        # specific tells somebody guessing codes which guesses were close.
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "That code is not valid any more")
    return {"token": token}


@router.get("/devices")
def devices(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    return word_addin.list_devices(db, user)


@router.delete("/devices/{token_id}")
def revoke_device(token_id: int, db: Session = Depends(get_db),
                  user: User = Depends(get_current_user)):
    if not word_addin.revoke(db, user, token_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such device")
    return {"ok": True}


# --------------------------------------------------------------------------
# What the pane does once paired


@router.get("/me")
def me(user: User = Depends(addin_user)):
    """Who the pane is acting as — shown in the pane so nobody edits a
    contract believing they are somebody else."""
    return {"name": user.name, "email": user.email, "role": user.role.value}


@router.get("/drafts")
def drafts(db: Session = Depends(get_db), _: User = Depends(addin_user)):
    """The drafts on the go, newest first.

    Drafts have no per-record gate in this application — the authoring screens
    show every live draft to anybody who may author — so this matches them
    rather than inventing a stricter rule that would make the pane show less
    than the page beside it.
    """
    from ..models import ContractDraft

    rows = (
        db.query(ContractDraft)
        .filter(ContractDraft.deleted_at.is_(None))
        .order_by(ContractDraft.updated_at.desc())
        .limit(50)
        .all()
    )
    return [{
        "id": d.id,
        "title": d.title,
        "status": d.status.value if hasattr(d.status, "value") else str(d.status),
        "updated_at": d.updated_at.isoformat() if d.updated_at else None,
    } for d in rows]


@router.get("/drafts/{draft_id}/text")
def draft_text(draft_id: int, db: Session = Depends(get_db), _: User = Depends(addin_user)):
    """A draft as plain paragraphs, for inserting into the open document.

    Rendered through the same `render_text` the rest of the application uses,
    with the draft's own field values filled in — otherwise the pane would
    paste `{vendor}` into a contract.
    """
    from ..models import ContractDraft
    from ..services.authoring import render_text

    draft = db.get(ContractDraft, draft_id)
    if draft is None or draft.deleted_at is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such draft")
    text = render_text(draft.document or {}, draft.fields or {})
    return {
        "id": draft.id,
        "title": draft.title,
        "paragraphs": [p for p in text.split("\n")],
    }


@router.get("/clauses")
def clauses(q: str = "", db: Session = Depends(get_db), _: User = Depends(addin_user)):
    """Search the clause library — the point of the pane, really: a drafter
    reaching for approved language without leaving the document.

    Approved wording first. A library search that puts an unapproved variant
    at the top of a drafter's list is worse than no search, because the point
    of the playbook is that the standard wording is the easy one to reach.
    """
    from ..models import ClauseLibraryEntry, ClauseVersion

    query = (
        db.query(ClauseVersion, ClauseLibraryEntry)
        .join(ClauseLibraryEntry, ClauseLibraryEntry.id == ClauseVersion.entry_id)
        .filter(ClauseVersion.deleted_at.is_(None))
        .filter(ClauseLibraryEntry.deleted_at.is_(None))
    )
    term = (q or "").strip()
    if term:
        like = f"%{term}%"
        query = query.filter(
            ClauseVersion.text.ilike(like) | ClauseLibraryEntry.clause_type.ilike(like)
        )
    rows = (
        query.order_by(
            ClauseVersion.legal_approved.desc(),
            ClauseVersion.usage_count.desc(),
        )
        .limit(25)
        .all()
    )
    return [{
        "id": version.id,
        "clause_type": entry.clause_type,
        "title": entry.title or entry.clause_type,
        "label": version.label,
        # polished_text is what an author curated; text is what was learned.
        "body": version.polished_text or version.text,
        "approved": bool(version.legal_approved),
        "playbook_tier": version.playbook_tier,
    } for version, entry in rows]


# --------------------------------------------------------------------------
# Manifest and static files


@router.get("/manifest.xml")
def manifest():
    """The manifest Word reads, carrying this install's own base URL.

    Anonymous: it holds no data, only URLs the caller already knows — they
    just connected to this server to ask — and an administrator downloading it
    to put on a file share should not have to script a login to do so.
    """
    return Response(
        content=word_addin.manifest_xml(),
        media_type="application/xml",
        headers={"Content-Disposition": 'attachment; filename="cms-word-addin.xml"'},
    )


@router.get("/{filename}")
def static_file(filename: str):
    """The pane, its script, and the vendored Office.js.

    The name is matched against a fixed list rather than joined onto a path:
    an unauthenticated endpoint that takes a filename is the classic way to
    read `../../etc/passwd`, and a list cannot be traversed.
    """
    allowed = {"taskpane.html", "taskpane.js", "taskpane.css", "office.js",
               "icon-32.png", "icon-80.png"}
    if filename not in allowed:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Not found")
    path = STATIC / filename
    if not path.is_file():
        # office.js is vendored at build time; say so plainly rather than
        # letting the pane fail with a blank screen and nothing in the log.
        log.warning("Word add-in asset missing: %s", path)
        raise HTTPException(
            status.HTTP_404_NOT_FOUND,
            f"{filename} is not installed on this server — see docs/WORD_ADDIN.md",
        )
    suffix = path.suffix.lower()
    return Response(content=path.read_bytes(), media_type=_TYPES.get(suffix, "application/octet-stream"))
