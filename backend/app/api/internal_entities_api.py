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
from ..models import Contract, InternalEntity, User
from ..services.vendor_matching import normalize_vendor_name

router = APIRouter(prefix="/internal-entities", tags=["internal-entities"])


class EntityIn(BaseModel):
    name: str
    aliases: list[str] = []


class EntityMerge(BaseModel):
    source_ids: list[int]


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


@router.post("/{target_id}/merge")
def merge_entities(
    target_id: int, payload: EntityMerge, db: Session = Depends(get_db),
    user: User = Depends(require_admin),
):
    """Fold one or more source entities into the target: re-point every contract
    whose signing entity matches a source (by canonical name or alias) to the
    target's canonical name, absorb the sources' names/aliases as target aliases,
    then soft-delete the sources."""
    target = db.get(InternalEntity, target_id)
    if target is None or target.deleted_at is not None:
        raise HTTPException(404, "Target entity not found")

    existing_aliases = {normalize_vendor_name(a) for a in (target.aliases or [])}
    existing_aliases.add(normalize_vendor_name(target.name))
    absorbed: list[str] = []
    moved = 0

    for source_id in payload.source_ids:
        if source_id == target_id:
            continue
        source = db.get(InternalEntity, source_id)
        if source is None or source.deleted_at is not None:
            continue

        # Every string that could appear as this source's signing entity.
        variants = [source.name] + list(source.aliases or [])
        variant_norms = {normalize_vendor_name(v) for v in variants if v}
        for contract in (
            db.query(Contract)
            .filter(Contract.signing_entity.isnot(None), Contract.deleted_at.is_(None))
            .all()
        ):
            if normalize_vendor_name(contract.signing_entity) in variant_norms:
                old = contract.signing_entity
                contract.signing_entity = target.name
                moved += 1
                log_action(db, "contract", contract.sr_no, "ENTITY_MERGE_REPOINT",
                           user_id=user.id, field="signing_entity",
                           old_value=old, new_value=target.name)

        # The source name + its aliases become aliases of the survivor.
        new_aliases = list(target.aliases or [])
        for v in variants:
            nv = normalize_vendor_name(v)
            if v and nv and nv not in existing_aliases:
                new_aliases.append(v)
                existing_aliases.add(nv)
        target.aliases = new_aliases

        from datetime import datetime, timezone
        source.deleted_at = datetime.now(timezone.utc)
        absorbed.append(source.name)
        log_action(db, "internal_entity", source.id, "MERGE_INTO", user_id=user.id,
                   new_value=f"Merged into #{target_id} ({target.name})")
        log_action(db, "internal_entity", target_id, "MERGE_FROM", user_id=user.id,
                   new_value=f"Absorbed #{source.id} ({source.name})")

    db.commit()
    return {"target": _out(target), "absorbed": absorbed, "contracts_moved": moved}


@router.delete("/{entity_id}")
def delete_entity(entity_id: int, db: Session = Depends(get_db), user: User = Depends(require_admin)):
    e = db.get(InternalEntity, entity_id)
    if e is None or e.deleted_at is not None:
        raise HTTPException(404, "Internal entity not found")
    e.deleted_at = datetime.now(timezone.utc)
    log_action(db, "internal_entity", e.id, "SOFT_DELETE", user_id=user.id)
    db.commit()
    return {"ok": True}
