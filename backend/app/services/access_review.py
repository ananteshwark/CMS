"""The "who can get into this system, and should they still" report (R9).

Every organisation that keeps contracts in a system is asked this at least once
a year, usually by an auditor with a deadline. Answering it here meant opening
the users screen, the API-token screen and each classified contract's access
list in turn, and assembling the answer by hand — which is slow enough that it
gets done annually and stale enough that it is wrong by February.

The report is deliberately one table with a `type` column rather than three
neat ones. A reviewer is looking for a way in, and an API token that can write
is a way in exactly as a dormant administrator account is; splitting them into
separate exports is how the second one gets skimmed.

Each row carries flags, because a list of forty accounts tells a reviewer
nothing and a list of the four that are dormant, privileged or unprotected
tells them where to look. The flags are stated, never acted on: revoking access
is a decision with consequences a report cannot see.
"""
from __future__ import annotations

import csv
import io
from datetime import datetime, timezone

from ..models import ApiToken, ContractAccessGrant, User, UserRole
from .settings_store import get_setting

# How long an account can sit unused before a reviewer should be looking at it.
# Ninety days is the common audit convention and matches a quarterly review.
DORMANT_DAYS = 90

COLUMNS = [
    "type", "identifier", "name", "status", "role", "extra_roles", "department",
    "second_factor", "source", "created", "last_used", "days_since_use",
    "contract_grants", "can_write", "flags",
]


def _aware(when):
    """Postgres hands back an aware datetime and SQLite a naive one. A naive
    value here is UTC — everything in this application is stored that way."""
    if when is None:
        return None
    return when if when.tzinfo else when.replace(tzinfo=timezone.utc)


def _days_since(when) -> int | None:
    moment = _aware(when)
    if moment is None:
        return None
    return max(0, (datetime.now(timezone.utc) - moment).days)


def _iso(when) -> str:
    return when.isoformat() if when else ""


def _source(user: User, directory_on: bool) -> str:
    """Where this account came from, in the words a reviewer needs.

    "unmanaged" is the interesting one: an account nobody's leaving process will
    ever close, because no directory governs it.
    """
    if user.directory_dn:
        return "directory"
    return "unmanaged (local)" if directory_on else "local"


def user_rows(db) -> list[dict]:
    directory_on = get_setting(db, "directory_enabled") == "true"
    required_roles = {r.strip().upper() for r in
                      (get_setting(db, "mfa_required_roles") or "").split(",") if r.strip()}

    grants: dict[int, int] = {}
    for grant in db.query(ContractAccessGrant).all():
        grants[grant.user_id] = grants.get(grant.user_id, 0) + 1

    rows = []
    for user in (db.query(User).filter(User.deleted_at.is_(None))
                 .order_by(User.email).all()):
        idle = _days_since(user.last_login_at)
        privileged = user.role in (UserRole.ADMIN, UserRole.SUPER_ADMIN)
        flags = []
        if not user.is_active:
            flags.append("closed")
        else:
            if user.last_login_at is None:
                flags.append("never signed in")
            elif idle is not None and idle >= DORMANT_DAYS:
                flags.append(f"dormant {idle}d")
            if privileged:
                flags.append("privileged")
            if (user.role.value in required_roles or privileged) and not user.mfa_enabled:
                # Privileged accounts are flagged whatever the policy says: a
                # reviewer should see an administrator with one factor whether
                # or not somebody has got round to requiring it.
                flags.append("no second factor")
            if directory_on and not user.directory_dn:
                flags.append("not governed by the directory")
        rows.append({
            "type": "user",
            "identifier": user.email,
            "name": user.name,
            "status": "active" if user.is_active else "closed",
            "role": user.role.value,
            "extra_roles": ", ".join(user.extra_roles or []),
            "department": user.department.name if user.department else "",
            "second_factor": "yes" if user.mfa_enabled else "no",
            "source": _source(user, directory_on),
            "created": _iso(user.created_at),
            "last_used": _iso(user.last_login_at),
            "days_since_use": "" if idle is None else idle,
            "contract_grants": grants.get(user.id, 0),
            "can_write": "yes" if user.role is not UserRole.VIEWER else "no",
            "flags": "; ".join(flags),
        })
    return rows


def token_rows(db) -> list[dict]:
    from . import api_scopes

    now = datetime.now(timezone.utc)
    rows = []
    for token in (db.query(ApiToken).filter(ApiToken.deleted_at.is_(None))
                  .order_by(ApiToken.name).all()):
        held = api_scopes.scopes_of(token)
        writes = sorted(s for s in held if s != api_scopes.READ)
        idle = _days_since(token.last_used_at)
        expires = _aware(token.expires_at)
        expired = bool(expires and expires < now)
        flags = []
        if not token.active:
            flags.append("revoked")
        elif expired:
            flags.append("expired")
        else:
            if token.last_used_at is None:
                flags.append("never used")
            elif idle is not None and idle >= DORMANT_DAYS:
                flags.append(f"dormant {idle}d")
            if writes:
                flags.append("can write")
            if token.expires_at is None:
                # A token with no expiry is one nobody will ever be forced to
                # look at again, which is how a forgotten integration keeps
                # write access for years.
                flags.append("no expiry")
        rows.append({
            "type": "api_token",
            "identifier": token.prefix + "…",
            "name": token.name,
            "status": "active" if (token.active and not expired) else
                      ("expired" if expired else "revoked"),
            "role": "api token",
            "extra_roles": "",
            "department": "",
            "second_factor": "n/a",
            "source": "issued locally",
            "created": _iso(token.created_at),
            "last_used": _iso(token.last_used_at),
            "days_since_use": "" if idle is None else idle,
            "contract_grants": 0,
            "can_write": ", ".join(writes) if writes else "no",
            "flags": "; ".join(flags),
        })
    return rows


def rows(db) -> list[dict]:
    return user_rows(db) + token_rows(db)


def summary(db, entries: list[dict] | None = None) -> dict:
    """The headline numbers, for the screen that offers the export."""
    entries = rows(db) if entries is None else entries
    users = [r for r in entries if r["type"] == "user"]
    tokens = [r for r in entries if r["type"] == "api_token"]
    active_users = [r for r in users if r["status"] == "active"]
    return {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "users": len(users),
        "active_users": len(active_users),
        "privileged": sum(1 for r in active_users if "privileged" in r["flags"]),
        "dormant": sum(1 for r in active_users
                       if "dormant" in r["flags"] or "never signed in" in r["flags"]),
        "without_second_factor": sum(1 for r in active_users
                                     if "no second factor" in r["flags"]),
        "unmanaged": sum(1 for r in active_users
                         if "not governed by the directory" in r["flags"]),
        "api_tokens": len(tokens),
        "writing_tokens": sum(1 for r in tokens if "can write" in r["flags"]),
        "dormant_days": DORMANT_DAYS,
    }


def csv_text(db) -> str:
    """The export itself. CSV because it is opened in Excel by somebody who
    will sort it, filter it and send it on."""
    out = io.StringIO()
    writer = csv.DictWriter(out, fieldnames=COLUMNS, lineterminator="\n")
    writer.writeheader()
    for row in rows(db):
        writer.writerow(row)
    return out.getvalue()


def filename() -> str:
    return f"access-review-{datetime.now(timezone.utc).date().isoformat()}.csv"
