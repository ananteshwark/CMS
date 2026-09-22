"""Who may decide an approval on *this* draft, and on what basis.

Two questions live here, and they were previously answered in two different
places that had quietly drifted apart.

**May this person decide it at all?** The role check was duplicated: once in the
in-app endpoint and once in the one-tap email link, whose docstring claimed they
shared "the same role check" and no longer did. A control implemented in one of
two paths is not a control — it is a path somebody will find. Both now call
:func:`eligibility`.

**Should they, given what they already did to it?** Until now nothing stopped
the person who raised a contract from clearing its gates: the endpoint checked
the approver's role and the stage order and never authorship, and an
administrator was permitted on every gate. In an organisation of one
administrator that is not a loophole, it is the normal case — the same person
writes the contract and approves it, and the approval records nothing anybody
could audit.

So separation of duties is configurable, in three settings of one knob:

``off``
    Anybody holding the role may decide. This is the default, and it is the
    default because an upgrade must not stop work in a running system: turning
    the rule on can leave drafts that nobody present is allowed to clear, and
    that is a decision for the organisation, not for a release.

``author``
    The person who created the draft may not decide any gate on it.

``strict``
    Nor may anybody who shaped what is being approved — edited the body, pulled
    in a clause, accepted a redline, finalised it, or asked for the approvals.

Two judgements inside ``strict`` are worth stating because the obvious
implementation gets them wrong:

*Commenting is not shaping.* A reviewer who leaves a note on a clause has not
changed the contract, and if commenting disqualified somebody from approving,
approvers would stop commenting — the rule would buy a weaker document in
exchange for a cleaner-looking audit trail.

*Administrators are not exempt.* Exempting them would leave the rule true of
everybody except the one person most able to raise and clear a contract alone,
which is the case it exists for. The cost is that a single-administrator
deployment cannot turn ``author`` on without a second approver, and the refusal
says so by name rather than making them guess.

And the decision records *why* the approver was eligible, which the audit trail
could not previously answer: whether Legal decided the Legal gate, an
administrator waved it through, or a stand-in decided it on somebody's behalf.
Those are three different events and were one indistinguishable row.
"""
from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy.orm import Session

from ..models import AuditLog, ContractDraft, User, UserRole
from .settings_store import get_setting

OFF = "off"
AUTHOR = "author"
STRICT = "strict"
MODES = (OFF, AUTHOR, STRICT)

#: Audit actions that changed what is now being approved. Deliberately not
#: COMMENT, REVIEW_REQUESTED or SHARE_VENDOR — see the module docstring.
SHAPING_ACTIONS = frozenset({
    "CREATE", "UPDATE", "AUTO_REDLINE", "RESTORE", "RESTORE_VERSION",
    "IMPORT_TRACKED", "INSERT_CLAUSE", "SWAP_CLAUSE",
    "REVIEW_SUGGESTION_ACCEPTED", "REVIEWER_INLINE_SUGGEST",
    "FINALIZE", "REQUEST_APPROVAL", "REQUEST_APPROVALS",
})

#: How the approver came to be allowed. Stored on the decision.
BY_ROLE = "role"
BY_ADMIN = "admin"
BY_DELEGATION = "delegation"


@dataclass
class Eligibility:
    """The answer, and enough of the reasoning to record or to explain."""

    allowed: bool
    basis: str | None = None
    on_behalf_of: int | None = None
    refusal: str | None = None
    #: 403 for "not your gate", 409 for "you are too close to this one" — the
    #: first is about the person, the second about this draft in particular.
    status: int = 403


def separation_mode(db: Session) -> str:
    mode = (get_setting(db, "approval_separation") or "").strip().lower()
    return mode if mode in MODES else OFF


def disqualified(db: Session, draft: ContractDraft, mode: str | None = None) -> set[int]:
    """Everybody too close to this draft to approve it, under the current mode."""
    mode = mode or separation_mode(db)
    if mode == OFF or draft is None:
        return set()

    out: set[int] = set()
    if draft.created_by_id:
        out.add(draft.created_by_id)
    if mode == STRICT:
        rows = (
            db.query(AuditLog.user_id)
            .filter(AuditLog.entity_type == "contract_draft",
                    AuditLog.entity_id == draft.id,
                    AuditLog.action.in_(list(SHAPING_ACTIONS)),
                    AuditLog.user_id.isnot(None))
            .distinct()
            .all()
        )
        out.update(r[0] for r in rows)
    return out


def _others_who_could(db: Session, role_name: str, exclude: set[int]) -> list[str]:
    """Names of people who can decide this gate and are not disqualified.

    A refusal that only says no leaves the author to guess who to chase; the
    point of separation is that somebody else decides, so the message should
    say who that could be.
    """
    from ..api.esign_api import _stage_role

    roles = {UserRole.ADMIN, UserRole.SUPER_ADMIN, _stage_role(role_name)}
    rows = (
        db.query(User)
        .filter(User.role.in_(list(roles)), User.is_active.is_(True),
                User.deleted_at.is_(None), User.id.notin_(list(exclude) or [0]))
        .order_by(User.name)
        .limit(4)
        .all()
    )
    return [u.name or u.email for u in rows]


def eligibility(db: Session, draft: ContractDraft, stage: dict | None,
                user: User) -> Eligibility:
    """May ``user`` decide ``stage`` on ``draft``, and on whose authority?

    The single answer for both decision paths. Callers raise the HTTP error;
    this decides, so that the two cannot disagree about what the rule is.
    """
    from ..api.esign_api import _stage_role
    from .delegation import effective_roles

    stage = stage or {}
    role_name = stage.get("approver_role") or "APPROVER"
    stage_name = stage.get("name") or stage.get("gate") or "approval"
    wanted = _stage_role(role_name)
    allowed = {UserRole.ADMIN, UserRole.SUPER_ADMIN, wanted}

    held, borrowed = effective_roles(db, user)
    if held.isdisjoint(allowed):
        return Eligibility(
            False,
            refusal=f"The “{stage_name}” approval must be decided by "
                    f"{role_name.title()} (or an admin).")

    # Which claim is being used, strongest first. Holding the stage's own role
    # outright is a better answer than "an administrator may do anything", and
    # an audit trail that records the weaker one where the stronger was true is
    # misleading in the direction that matters.
    on_behalf_of = None
    if wanted in held and wanted not in borrowed:
        basis = BY_ROLE
    elif wanted in borrowed:
        basis, on_behalf_of = BY_DELEGATION, borrowed[wanted]
    elif held & ({UserRole.ADMIN, UserRole.SUPER_ADMIN} - set(borrowed)):
        basis = BY_ADMIN
    else:
        basis = BY_DELEGATION
        on_behalf_of = next((borrowed[r] for r in allowed if r in borrowed), None)

    mode = separation_mode(db)
    blocked = disqualified(db, draft, mode)
    if user.id in blocked:
        others = _others_who_could(db, role_name, blocked)
        who = ", ".join(others) if others else None
        tail = (f" {who} can decide it." if who else
                " Nobody else currently holds that role — ask an administrator to "
                "add an approver, or to change the separation-of-duties setting.")
        what = ("raised this contract" if mode == AUTHOR else
                "worked on this contract")
        return Eligibility(
            False, status=409,
            refusal=f"You {what}, so you cannot decide its “{stage_name}” "
                    f"approval.{tail}")

    return Eligibility(True, basis=basis, on_behalf_of=on_behalf_of)
