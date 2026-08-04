"""Internal (organization) entity master — admin CRUD.

Each entity has a canonical `name` and a list of `aliases` (abbreviations /
legal‑name variants). The extractor is guided to output the canonical name and
the pipeline snaps similar‑looking names to it.
"""
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ..audit import log_action
from ..auth import require_admin, require_viewer
from ..database import get_db
from ..models import InternalEntity, User

router = APIRouter(prefix="/internal-entities", tags=["internal-entities"])


class EntityIn(BaseModel):
    name: str
    aliases: list[str] = []


def _clean_aliases(aliases: list[str]) -> list[str]:
    out, seen = [], set()
    for a in aliases or []:
        a = (a or "").strip()
        if a and a.lower() not in seen:
            out.append(a)
            seen.add(a.lower())
    return out


def _out(e: InternalEntity) -> dict:
    return {"id": e.id, "name": e.name, "aliases": list(e.aliases or [])}


@router.get("")
def list_entities(db: Session = Depends(get_db), _: User = Depends(require_viewer)):
    rows = (
        db.query(InternalEntity)
        .filter(InternalEntity.deleted_at.is_(None))
        .order_by(InternalEntity.name)
        .all()
    )
    return [_out(e) for e in rows]


@router.post("")
def create_entity(payload: EntityIn, db: Session = Depends(get_db), user: User = Depends(require_admin)):
    name = payload.name.strip()
    if not name:
        raise HTTPException(400, "Name is required")
    if db.query(InternalEntity).filter(InternalEntity.name == name, InternalEntity.deleted_at.is_(None)).first():
        raise HTTPException(400, "An internal entity with that name already exists")
    e = InternalEntity(name=name, aliases=_clean_aliases(payload.aliases))
    db.add(e)
    db.flush()
    log_action(db, "internal_entity", e.id, "CREATE", user_id=user.id, new_value=name)
    db.commit()
    return _out(e)


@router.put("/{entity_id}")
def update_entity(entity_id: int, payload: EntityIn, db: Session = Depends(get_db),
                  user: User = Depends(require_admin)):
    e = db.get(InternalEntity, entity_id)
    if e is None or e.deleted_at is not None:
        raise HTTPException(404, "Internal entity not found")
    name = payload.name.strip()
    if not name:
        raise HTTPException(400, "Name is required")
    clash = (
        db.query(InternalEntity)
        .filter(InternalEntity.name == name, InternalEntity.id != entity_id, InternalEntity.deleted_at.is_(None))
        .first()
    )
    if clash:
        raise HTTPException(400, "Another internal entity already uses that name")
    e.name = name
    e.aliases = _clean_aliases(payload.aliases)
    log_action(db, "internal_entity", e.id, "UPDATE", user_id=user.id, new_value=name)
    db.commit()
    return _out(e)


@router.delete("/{entity_id}")
def delete_entity(entity_id: int, db: Session = Depends(get_db), user: User = Depends(require_admin)):
    e = db.get(InternalEntity, entity_id)
    if e is None or e.deleted_at is not None:
        raise HTTPException(404, "Internal entity not found")
    e.deleted_at = datetime.now(timezone.utc)
    log_action(db, "internal_entity", e.id, "SOFT_DELETE", user_id=user.id)
    db.commit()
    return {"ok": True}
