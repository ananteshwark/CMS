"""Record-level visibility for contracts (R1).

Until this existed, access was enforced per *page*: any account that could reach
the register read every contract in it, including the ones flagged as involving
patient data. Page access answers "may this person use the contracts screen?",
which is a different question from "may this person read *this* contract?".

The model is deliberately small, because an access rule nobody can predict is an
access rule nobody trusts:

``STANDARD``
    Anyone who can reach the register. The default, and what every existing
    contract becomes — classifying is an explicit act, so switching this on
    changes nothing until somebody decides it should.
``CONFIDENTIAL``
    The owning department's members, the assignee, and anyone explicitly
    granted. For commercially sensitive work that is not secret.
``RESTRICTED``
    The assignee and explicit grants only — not the whole department. For HR,
    executive compensation, litigation and M&A paper.

Two roles always see everything: SUPER_ADMIN and ADMIN administer the system,
and pretending otherwise would only push people into sharing logins. Which
*other* roles bypass is a setting (`confidentiality_bypass_roles`, default
LEGAL) because a legal team that cannot see the sensitive contracts cannot
advise on them, but not every organisation draws that line in the same place.

Every read path takes the same `visible_filter`, so a new endpoint that forgets
it is visible as a missing call rather than as a silent leak. `assert_can_view`
is its single-record twin and raises 404 rather than 403 — telling someone a
contract exists but is denied to them leaks the fact of the contract, which for
an acquisition or a dismissal is most of the secret.
"""
from __future__ import annotations

import enum

from fastapi import HTTPException
from sqlalchemy import or_

from ..models import Contract, ContractAccessGrant, User, UserRole


class Confidentiality(str, enum.Enum):
    STANDARD = "STANDARD"
    CONFIDENTIAL = "CONFIDENTIAL"
    RESTRICTED = "RESTRICTED"


# Roles that always see every record, regardless of configuration.
_ALWAYS_BYPASS = {UserRole.SUPER_ADMIN, UserRole.ADMIN}

# Levels that are *not* open to everyone, in order of increasing restriction.
_CLASSIFIED = (Confidentiality.CONFIDENTIAL.value, Confidentiality.RESTRICTED.value)


def bypass_roles(db) -> set[UserRole]:
    """Roles that see every contract: the two built-ins plus any configured."""
    from .settings_store import get_setting

    roles = set(_ALWAYS_BYPASS)
    for name in (get_setting(db, "confidentiality_bypass_roles") or "").split(","):
        name = name.strip().upper()
        if not name:
            continue
        try:
            roles.add(UserRole(name))
        except ValueError:
            continue  # a role that no longer exists must not widen anything
    return roles


def sees_everything(db, user: User | None) -> bool:
    from ..auth import user_roles

    if user is None:
        return False
    return bool(user_roles(user) & bypass_roles(db))


def visible_filter(db, user: User | None):
    """A SQLAlchemy condition restricting a Contract query to what `user` may see.

    Returns None when no restriction applies, so callers can skip the extra
    clause entirely — `None` means "everything", which is the honest answer for
    an administrator and keeps the common query plan unchanged.
    """
    if sees_everything(db, user):
        return None
    if user is None:
        # No user: only the open tier. This is the safe reading for API tokens
        # and unauthenticated link flows, which have no department and no grants.
        return Contract.confidentiality == Confidentiality.STANDARD.value

    granted = (
        db.query(ContractAccessGrant.contract_sr_no)
        .filter(ContractAccessGrant.user_id == user.id)
        .scalar_subquery()
    )
    allowed = [
        Contract.confidentiality == Confidentiality.STANDARD.value,
        Contract.sr_no.in_(granted),
        Contract.assignee_id == user.id,
    ]
    if user.department_id is not None:
        # Department membership reaches CONFIDENTIAL but deliberately not
        # RESTRICTED: "my department's sensitive work" and "the three people who
        # may read this" are different needs, and collapsing them makes the
        # stricter level meaningless.
        allowed.append(
            (Contract.confidentiality == Confidentiality.CONFIDENTIAL.value)
            & (Contract.department_id == user.department_id)
        )
    return or_(*allowed)


def apply_visibility(query, db, user: User | None):
    """Apply `visible_filter` to a Contract query."""
    condition = visible_filter(db, user)
    return query if condition is None else query.filter(condition)


def can_view(db, user: User | None, contract: Contract) -> bool:
    """Whether `user` may read `contract`. Mirrors `visible_filter` in Python.

    The two are tested against each other over a matrix of levels and users, so
    a change to one that is not made to the other fails rather than opening a
    gap between the list view and the detail view.
    """
    level = getattr(contract, "confidentiality", None) or Confidentiality.STANDARD.value
    if level == Confidentiality.STANDARD.value:
        return True
    if sees_everything(db, user):
        return True
    if user is None:
        return False
    if contract.assignee_id == user.id:
        return True
    if (
        level == Confidentiality.CONFIDENTIAL.value
        and user.department_id is not None
        and contract.department_id == user.department_id
    ):
        return True
    return bool(
        db.query(ContractAccessGrant.id)
        .filter(
            ContractAccessGrant.contract_sr_no == contract.sr_no,
            ContractAccessGrant.user_id == user.id,
        )
        .first()
    )


def assert_can_view(db, user: User | None, contract: Contract) -> Contract:
    """Raise 404 unless `user` may read `contract`.

    404 and not 403: a 403 confirms the record exists. For an acquisition, a
    dismissal or a dispute, knowing that a contract with that number exists is
    most of what an attacker wanted.
    """
    if not can_view(db, user, contract):
        raise HTTPException(404, "Contract not found")
    return contract


def assert_can_classify(db, user: User, contract: Contract) -> None:
    """Only someone who can already see a contract may change its class, and
    only an administrator (or a configured bypass role) may hand out grants.

    Without the first rule a user could not raise the classification of their
    own department's contract; without the second, anyone could grant themselves
    a level they do not hold by first granting it to someone else.
    """
    assert_can_view(db, user, contract)
    if not sees_everything(db, user):
        raise HTTPException(403, "Only an administrator may change contract access")


def visible_sr_nos(db, user: User | None, sr_nos: list[int]) -> set[int]:
    """The subset of `sr_nos` that `user` may see.

    For paths that have already collected ids by some other route — AI
    retrieval, saved report rows, bulk actions — where re-running the original
    query with a filter is not possible.
    """
    if not sr_nos:
        return set()
    condition = visible_filter(db, user)
    query = db.query(Contract.sr_no).filter(Contract.sr_no.in_(sr_nos))
    if condition is not None:
        query = query.filter(condition)
    return {row[0] for row in query.all()}
