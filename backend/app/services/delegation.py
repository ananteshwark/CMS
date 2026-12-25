"""Who may decide an approval today, once cover is taken into account.

Gates are decided by role, so two people in Legal already cover each other.
This exists for the organisation with one — where leave stops every draft at
that gate until they are back.

The rule is deliberately narrow. A delegation lends the delegator's roles to
the delegate, for a date range, and nothing else: it grants no page access, no
ability to edit a contract, and no standing. It is the authority to answer a
question the delegator would have answered, for as long as they are away.

Two things it must not do, both of which the obvious implementation gets wrong:

*It must not outlive the absence.* Hence dates rather than a flag somebody has
to remember to turn off — the common failure of "temporary" access is that it
is granted once and never reviewed.

*It must not disappear afterwards.* Ending one early revokes it; nothing
deletes it. The decisions taken under a delegation are explained by it, and a
deleted row leaves an audit trail saying somebody approved something they had
no role to approve.

One deliberate limit: the delegate must already be able to reach the screen
where the decision is taken. Lending the approving role does not lend page
access, so cover for Legal has to be somebody already in the drafting workflow.
Widening page access here would be a privilege escalation dressed as an
out-of-office, and the person arranging their own leave is not the right
authority for it.
"""
from __future__ import annotations

from datetime import date

from sqlalchemy.orm import Session

from ..models import ApprovalDelegation, User, UserRole


def active_delegations_to(db: Session, user: User, on: date | None = None
                          ) -> list[ApprovalDelegation]:
    """Delegations under which ``user`` may act today."""
    today = on or date.today()
    return (
        db.query(ApprovalDelegation)
        .filter(
            ApprovalDelegation.delegate_id == user.id,
            ApprovalDelegation.revoked_at.is_(None),
            ApprovalDelegation.starts_on <= today,
            ApprovalDelegation.ends_on >= today,
        )
        .all()
    )


def delegated_roles(db: Session, user: User, on: date | None = None
                    ) -> dict[UserRole, int]:
    """``{role: delegator_id}`` — each role this person holds only as cover.

    The delegator's id travels with the role because the audit answer to "was
    this person allowed to approve it" is worth nothing if it cannot say on
    whose authority. Where two delegations lend the same role, the first found
    is recorded; which one is named matters less than that one is.
    """
    from ..auth import user_roles

    out: dict[UserRole, int] = {}
    for d in active_delegations_to(db, user, on=on):
        delegator = db.get(User, d.delegator_id)
        if delegator is None or not delegator.is_active or delegator.deleted_at is not None:
            # Cover for somebody whose account has since been closed is not
            # authority — it is a dangling grant, and the closure was probably
            # the point at which it should have ended.
            continue
        for role in user_roles(delegator):
            out.setdefault(role, d.delegator_id)
    return out


def effective_roles(db: Session, user: User, on: date | None = None
                    ) -> tuple[set[UserRole], dict[UserRole, int]]:
    """``(every role this person can act in, which of them are borrowed)``.

    Callers that only need "can they" use the first; callers that must record
    *how* they could use the second.
    """
    from ..auth import user_roles

    own = user_roles(user)
    borrowed = {r: who for r, who in delegated_roles(db, user, on=on).items() if r not in own}
    return own | set(borrowed), borrowed


def overlapping(db: Session, delegator_id: int, starts_on: date, ends_on: date,
                exclude_id: int | None = None) -> ApprovalDelegation | None:
    """An existing live delegation from the same person covering the same days.

    Two people holding the same borrowed authority over one period is not
    obviously wrong, but it is almost always a mistake made twice rather than a
    decision made once, so it is worth refusing and saying so.
    """
    q = (
        db.query(ApprovalDelegation)
        .filter(
            ApprovalDelegation.delegator_id == delegator_id,
            ApprovalDelegation.revoked_at.is_(None),
            ApprovalDelegation.starts_on <= ends_on,
            ApprovalDelegation.ends_on >= starts_on,
        )
    )
    if exclude_id is not None:
        q = q.filter(ApprovalDelegation.id != exclude_id)
    return q.first()
