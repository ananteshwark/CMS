"""Syncing accounts from the corporate directory, and closing them again (R9).

Accounts arrived here by three routes — an administrator typing them in, Google
sign-in, OIDC auto-provision — and left by none. When somebody resigned, their
CMS account stayed open until a person remembered to go and switch it off, and
because local password login always remains available, disabling them in Active
Directory did not close this door. On an air-gapped box that is the whole
control: there is no cloud IdP session to revoke and no SaaS admin to ring.

So this reads the directory the organisation already runs, matches it against
the register of accounts, and proposes a set of changes. Five decisions shape
it, and each one exists because the obvious alternative is dangerous.

*Nothing is deleted, only disabled.* A user is referenced by the contracts they
validated, the documents they uploaded and every audit row they wrote. Deleting
the row orphans that history — and a disable is reversible on the morning
somebody turns out to still work here.

*Only governed accounts are deprovisioned.* An account becomes governed the
first time it is matched to a directory entry, recorded as its DN. Accounts that
have never matched — the break-glass administrator, the service account — are
reported as unmanaged and never touched. Without this, switching sync on would
close every local account in the same breath.

*An empty directory result does nothing at all.* "No users found" is far more
likely a wrong base DN or an expired bind password than an organisation with no
staff, and acting on it would close every account at once.

*A run that would close too many accounts stops and asks.* Even with the filter
right, a reorganisation that moves an OU can make half the company look like
leavers. The ceiling is a percentage an administrator sets.

*The directory cannot make somebody a super administrator, nor demote one.*
Whoever administers the AD groups would otherwise be able to grant themselves
the top of this application by editing a group membership.

The LDAP client is `ldap3`, imported where it is used: an install that does not
switch this on does not need the package present.
"""
from __future__ import annotations

import json
import logging
import secrets
from datetime import datetime, timezone

from ..models import User, UserRole
from .settings_store import get_setting, set_setting

log = logging.getLogger(__name__)

# The roles a directory group may be mapped to. SUPER_ADMIN is absent on
# purpose: see the module docstring.
GRANTABLE_ROLES = tuple(r.value for r in UserRole if r is not UserRole.SUPER_ADMIN)

# Active Directory's userAccountControl bit 2 — "account disabled". Plain LDAP
# servers have no equivalent and simply do not return the attribute, which reads
# as enabled, which is the right answer for them.
_UAC_DISABLED = 0x2

DEFAULT_MAX_DISABLE_PERCENT = 20


class DirectoryError(Exception):
    """A failure an administrator can act on, phrased as one."""


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

def is_enabled(db) -> bool:
    return (get_setting(db, "directory_enabled") == "true"
            and bool(get_setting(db, "directory_server_uri"))
            and bool(get_setting(db, "directory_base_dn")))


def config(db) -> dict:
    """Everything the sync reads, gathered once."""
    return {
        "uri": (get_setting(db, "directory_server_uri") or "").strip(),
        "bind_dn": (get_setting(db, "directory_bind_dn") or "").strip(),
        "bind_password": get_setting(db, "directory_bind_password") or "",
        "base_dn": (get_setting(db, "directory_base_dn") or "").strip(),
        "user_filter": (get_setting(db, "directory_user_filter")
                        or "(&(objectClass=user)(objectCategory=person))").strip(),
        "attr_email": (get_setting(db, "directory_attr_email") or "mail").strip(),
        "attr_name": (get_setting(db, "directory_attr_name") or "displayName").strip(),
        "attr_department": (get_setting(db, "directory_attr_department") or "department").strip(),
        "attr_groups": (get_setting(db, "directory_attr_groups") or "memberOf").strip(),
        "group_map": parse_group_map(get_setting(db, "directory_group_map")),
        "default_role": _valid_role(get_setting(db, "directory_default_role"), UserRole.VIEWER),
        "deprovision": (get_setting(db, "directory_deprovision") or "disable").strip(),
        "max_disable_percent": _percent(get_setting(db, "directory_max_disable_percent")),
    }


def _percent(raw) -> int:
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        return DEFAULT_MAX_DISABLE_PERCENT
    return max(0, min(100, value))


def _valid_role(raw, fallback: UserRole) -> UserRole:
    try:
        role = UserRole(str(raw).strip().upper())
    except ValueError:
        return fallback
    # A default role of SUPER_ADMIN would hand the top of the application to
    # everyone the filter happens to return.
    return fallback if role is UserRole.SUPER_ADMIN else role


def parse_group_map(raw) -> list[tuple[str, UserRole]]:
    """`[{"group": "<dn>", "role": "VALIDATOR"}, …]` → pairs, in order.

    Order is kept because a person is usually in several groups and the first
    match wins; an administrator who puts the most privileged group first gets
    the behaviour they expect. Unparseable entries are dropped rather than
    guessed at — a mapping nobody can read should grant nothing.
    """
    try:
        rows = json.loads(raw) if isinstance(raw, str) else raw
    except (TypeError, ValueError):
        return []
    if not isinstance(rows, list):
        return []
    out = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        group = str(row.get("group") or "").strip()
        role_name = str(row.get("role") or "").strip().upper()
        if not group or role_name not in GRANTABLE_ROLES:
            continue
        out.append((group.lower(), UserRole(role_name)))
    return out


# ---------------------------------------------------------------------------
# Talking to the directory
# ---------------------------------------------------------------------------

def _connect(cfg: dict):
    """Bind to the directory, or raise a DirectoryError naming what to fix.

    The configuration is checked before the import, so a half-filled settings
    page is reported as a half-filled settings page rather than as a missing
    Python package — which is a much longer and less useful thing to chase.
    """
    if not cfg["uri"]:
        raise DirectoryError("No directory server address is configured.")
    if not cfg["base_dn"]:
        raise DirectoryError("No search base (base DN) is configured.")

    try:
        from ldap3 import ALL, Connection, Server
        from ldap3.core.exceptions import LDAPException
    except ImportError as exc:      # pragma: no cover - depends on the install
        raise DirectoryError(
            "The ldap3 package is not installed on this server. Install it "
            "(pip install ldap3) and restart, or turn directory sync off."
        ) from exc

    try:
        server = Server(cfg["uri"], get_info=ALL)
        conn = Connection(
            server,
            user=cfg["bind_dn"] or None,
            password=cfg["bind_password"] or None,
            auto_bind=True,
            raise_exceptions=True,
        )
    except LDAPException as exc:
        raise DirectoryError(_bind_help(cfg, exc)) from exc
    except Exception as exc:        # socket/TLS errors are not LDAPException
        raise DirectoryError(
            f"Could not reach {cfg['uri']}: {exc}. Check the address, the port "
            f"and that this server is allowed to connect to it."
        ) from exc
    return conn


def _bind_help(cfg: dict, exc: Exception) -> str:
    """Turn an LDAP bind failure into the sentence that fixes it."""
    text = str(exc).lower()
    if "invalidcredentials" in text.replace(" ", "") or "49" in text.split():
        return ("The directory refused the service account. Check the bind DN "
                "and password — the DN is a full distinguished name "
                "(CN=svc-cms,OU=Service,DC=example,DC=com), not a username.")
    if "confidentiality" in text or "strongerauth" in text.replace(" ", ""):
        return ("The directory requires an encrypted connection. Use an "
                "ldaps:// address (port 636) rather than ldap://.")
    return f"Could not bind to {cfg['uri']}: {exc}"


def _first(entry_attrs, name: str) -> str:
    value = entry_attrs.get(name)
    if isinstance(value, (list, tuple)):
        value = value[0] if value else None
    return str(value).strip() if value not in (None, "") else ""


def _as_list(entry_attrs, name: str) -> list[str]:
    value = entry_attrs.get(name)
    if value in (None, ""):
        return []
    if isinstance(value, (list, tuple)):
        return [str(v).strip() for v in value if str(v).strip()]
    return [str(value).strip()]


def entry_from(dn: str, attrs: dict, cfg: dict) -> dict | None:
    """One directory entry in this application's terms, or None if unusable.

    An entry with no email address cannot be matched to an account and cannot
    be signed in with, so it is skipped rather than imported as a blank.
    """
    email = _first(attrs, cfg["attr_email"]).lower()
    if not email or "@" not in email:
        return None
    try:
        uac = int(_first(attrs, "userAccountControl") or 0)
    except ValueError:
        uac = 0
    return {
        "dn": dn,
        "email": email,
        "name": _first(attrs, cfg["attr_name"]) or email,
        "department": _first(attrs, cfg["attr_department"]),
        "groups": [g.lower() for g in _as_list(attrs, cfg["attr_groups"])],
        "disabled": bool(uac & _UAC_DISABLED),
    }


def fetch_entries(db, cfg: dict | None = None) -> list[dict]:
    """Every person the directory returns for the configured filter."""
    cfg = cfg or config(db)
    conn = _connect(cfg)
    attributes = [cfg["attr_email"], cfg["attr_name"], cfg["attr_department"],
                  cfg["attr_groups"], "userAccountControl"]
    entries: list[dict] = []
    try:
        from ldap3.core.exceptions import LDAPException
        try:
            # Paged, because a directory will not return ten thousand people in
            # one response and silently truncating would look like a mass of
            # leavers.
            generator = conn.extend.standard.paged_search(
                search_base=cfg["base_dn"], search_filter=cfg["user_filter"],
                attributes=attributes, paged_size=500, generator=True,
            )
            for item in generator:
                if item.get("type") != "searchResEntry":
                    continue
                parsed = entry_from(item.get("dn", ""), dict(item.get("attributes") or {}), cfg)
                if parsed is not None:
                    entries.append(parsed)
        except LDAPException as exc:
            raise DirectoryError(
                f"The directory refused the search: {exc}. Check the search base "
                f"and the user filter."
            ) from exc
    finally:
        try:
            conn.unbind()
        except Exception:
            pass
    return entries


def test_connection(db) -> dict:
    """Bind, search, and report what came back — without changing anything."""
    cfg = config(db)
    try:
        entries = fetch_entries(db, cfg)
    except DirectoryError as exc:
        return {"ok": False, "message": str(exc), "found": 0}
    if not entries:
        return {
            "ok": False, "found": 0,
            "message": ("The directory answered but returned no people. That is "
                        "almost always the search base or the user filter rather "
                        "than an empty directory — nothing will be synced until "
                        "this returns somebody."),
        }
    sample = ", ".join(e["email"] for e in entries[:3])
    return {"ok": True, "found": len(entries),
            "message": f"Found {len(entries)} people. For example: {sample}."}


# ---------------------------------------------------------------------------
# Working out what should change
# ---------------------------------------------------------------------------

def role_for(entry: dict, cfg: dict) -> UserRole:
    """The role this person's group memberships earn them."""
    for group_dn, role in cfg["group_map"]:
        if group_dn in entry["groups"]:
            return role
    return cfg["default_role"]


def _department_id(db, name: str):
    if not name:
        return None
    from ..models import Department
    row = (db.query(Department)
           .filter(Department.name.ilike(name), Department.deleted_at.is_(None))
           .first())
    return row.id if row else None


def _protected(user: User, actor_id: int | None, admin_ids: set[int]) -> str:
    """Why this account must not be closed by a sync, or ''.

    The two cases are the ones that are unrecoverable on an air-gapped box: the
    person running the sync locking themselves out mid-run, and the last
    administrator disappearing along with any way of putting them back.
    """
    if actor_id is not None and user.id == actor_id:
        return "this is the account running the sync"
    if user.role is UserRole.SUPER_ADMIN:
        return "super administrators are not governed by the directory"
    if user.id in admin_ids and len(admin_ids) <= 1:
        return "this is the last active administrator"
    return ""


def plan(db, entries: list[dict] | None = None, cfg: dict | None = None,
         actor_id: int | None = None) -> dict:
    """What a sync would do, without doing any of it.

    Returned rather than applied because the first run against a real directory
    is where the filter turns out to be wrong, and an administrator should read
    that as a list of names rather than discover it from the support queue.
    """
    cfg = cfg or config(db)
    if entries is None:
        entries = fetch_entries(db, cfg)

    if not entries:
        # Nothing is proposed, not even for review. Every governed account would
        # otherwise appear in the closure list, and a list like that is read as
        # a finding rather than as the symptom of a broken filter it is.
        return {
            "create": [], "update": [], "closed_locally": [], "disable": [],
            "protected": [], "unmanaged": [], "directory_count": 0,
            "governed_count": 0, "deprovision": cfg["deprovision"],
            "blocked": ("The directory returned nobody. Refusing to act: an "
                        "empty result is a broken filter or an expired bind far "
                        "more often than an empty company, and acting on it "
                        "would close every account at once."),
        }

    blocked = ""
    users = db.query(User).filter(User.deleted_at.is_(None)).all()
    by_dn = {u.directory_dn: u for u in users if u.directory_dn}
    by_email = {u.email.lower(): u for u in users}
    admin_ids = {u.id for u in users
                 if u.is_active and u.role in (UserRole.ADMIN, UserRole.SUPER_ADMIN)}

    create, update, closed_locally, disable, protected = [], [], [], [], []
    seen_users: set[int] = set()

    for entry in entries:
        user = by_dn.get(entry["dn"]) or by_email.get(entry["email"])
        role = role_for(entry, cfg)
        if user is None:
            create.append({"email": entry["email"], "name": entry["name"],
                           "role": role.value, "department": entry["department"],
                           "dn": entry["dn"]})
            continue
        seen_users.add(user.id)
        if entry["disabled"]:
            # Disabled in the directory is the same signal as absent from it.
            reason = _protected(user, actor_id, admin_ids)
            if reason:
                protected.append({"email": user.email, "reason": reason,
                                  "would": "disable"})
            elif user.is_active:
                disable.append({"email": user.email, "name": user.name,
                                "why": "disabled in the directory"})
            continue
        changes = _changes_for(db, user, entry, role)
        if not user.is_active:
            # Reported, never reopened. An account closed here was closed by a
            # person, sometimes for a reason the directory knows nothing about,
            # and quietly reopening it on the next nightly run would undo that
            # decision without anyone being told.
            closed_locally.append({"email": user.email, "name": user.name})
        if changes:
            update.append({"email": user.email, "changes": changes})

    governed = [u for u in users if u.directory_dn]
    for user in governed:
        if user.id in seen_users or not user.is_active:
            continue
        reason = _protected(user, actor_id, admin_ids)
        if reason:
            protected.append({"email": user.email, "reason": reason, "would": "disable"})
        else:
            disable.append({"email": user.email, "name": user.name,
                            "why": "no longer in the directory"})

    unmanaged = [{"email": u.email, "role": u.role.value}
                 for u in users if not u.directory_dn and u.is_active
                 and u.email.lower() not in {e["email"] for e in entries}]

    # The blast-radius guard. Measured against the accounts the directory
    # governs, because that is the population a sync can act on.
    # A ceiling of 0 turns the guard off, for a site that would rather a big
    # departure went through than be stopped by it.
    ceiling = cfg["max_disable_percent"]
    governed_active = [u for u in governed if u.is_active]
    share = (100 * len(disable) / len(governed_active)) if governed_active else 0
    if disable and ceiling and share > ceiling:
        blocked = (
            f"This run would close {len(disable)} of {len(governed_active)} "
            f"directory accounts ({share:.0f}%), above the {ceiling}% ceiling. "
            f"Check the search base and filter; raise the ceiling in Settings if "
            f"this really is a large departure."
        )

    return {
        "create": create, "update": update, "closed_locally": closed_locally,
        "disable": disable, "protected": protected, "unmanaged": unmanaged,
        "directory_count": len(entries), "governed_count": len(governed),
        "deprovision": cfg["deprovision"], "blocked": blocked,
    }


def _changes_for(db, user: User, entry: dict, role: UserRole) -> dict:
    """The fields this sync would alter on an existing account."""
    changes: dict[str, dict] = {}
    if entry["name"] and user.name != entry["name"]:
        changes["name"] = {"from": user.name, "to": entry["name"]}
    # A super administrator is never demoted by a group membership: whoever
    # administers the directory would otherwise control this application.
    if user.role is not UserRole.SUPER_ADMIN and user.role is not role:
        changes["role"] = {"from": user.role.value, "to": role.value}
    dept_id = _department_id(db, entry["department"])
    if dept_id is not None and user.department_id != dept_id:
        changes["department"] = {"from": user.department_id, "to": dept_id,
                                 "name": entry["department"]}
    if user.directory_dn != entry["dn"]:
        changes["directory_dn"] = {"from": user.directory_dn, "to": entry["dn"]}
    return changes


# ---------------------------------------------------------------------------
# Applying it
# ---------------------------------------------------------------------------

def apply(db, actor_id: int | None = None, entries: list[dict] | None = None) -> dict:
    """Run a sync. Returns the report, which is also stored for the screen."""
    from ..audit import log_action
    from ..auth import hash_password

    cfg = config(db)
    if entries is None:
        entries = fetch_entries(db, cfg)
    proposed = plan(db, entries=entries, cfg=cfg, actor_id=actor_id)
    if proposed["blocked"]:
        report = {**_empty_counts(), "at": _now_iso(), "ok": False,
                  "message": proposed["blocked"]}
        _store_report(db, report)
        return report

    by_email = {u.email.lower(): u for u in
                db.query(User).filter(User.deleted_at.is_(None)).all()}
    created = updated = disabled = 0

    for row in proposed["create"]:
        user = User(
            email=row["email"], name=row["name"], role=UserRole(row["role"]),
            # A password nobody holds. The account signs in through SSO; this
            # exists because the column is not nullable, and a guessable
            # placeholder would be a back door on every provisioned account.
            hashed_password=hash_password(secrets.token_urlsafe(32)),
            department_id=_department_id(db, row["department"]),
            directory_dn=row["dn"], directory_synced_at=_now(),
        )
        db.add(user)
        db.flush()
        by_email[user.email.lower()] = user
        log_action(db, "user", user.id, "DIRECTORY_CREATE", user_id=actor_id,
                   field="email", new_value=user.email)
        created += 1

    for row in proposed["update"]:
        user = by_email.get(row["email"])
        if user is None:
            continue
        for field, change in row["changes"].items():
            if field == "name":
                user.name = change["to"]
            elif field == "role":
                user.role = UserRole(change["to"])
            elif field == "department":
                user.department_id = change["to"]
            elif field == "directory_dn":
                user.directory_dn = change["to"]
            log_action(db, "user", user.id, "DIRECTORY_UPDATE", user_id=actor_id,
                       field=field, old_value=str(change["from"]), new_value=str(change["to"]))
        user.directory_synced_at = _now()
        updated += 1

    # "report" names the leavers without closing anything, for a site that wants
    # a person to make that call. The list is the point either way.
    if cfg["deprovision"] == "disable":
        for row in proposed["disable"]:
            user = by_email.get(row["email"])
            if user is None:
                continue
            user.is_active = False
            log_action(db, "user", user.id, "DIRECTORY_DISABLE", user_id=actor_id,
                       field="reason", new_value=row["why"])
            disabled += 1

    # Stamp everyone the directory still lists, so "last seen in the directory"
    # is answerable for accounts nothing changed about.
    for entry in entries:
        user = by_email.get(entry["email"])
        if user is not None and user.directory_dn == entry["dn"]:
            user.directory_synced_at = _now()

    report = {
        "at": _now_iso(), "ok": True, "created": created, "updated": updated,
        "disabled": disabled, "closed_locally": len(proposed["closed_locally"]),
        "would_disable": len(proposed["disable"]),
        "protected": proposed["protected"], "unmanaged": len(proposed["unmanaged"]),
        "directory_count": len(entries),
        "deprovision": cfg["deprovision"],
        "message": _summary(created, updated, disabled, proposed, cfg["deprovision"]),
    }
    _store_report(db, report)
    db.commit()
    return report


def _summary(created, updated, disabled, proposed, mode) -> str:
    parts = [f"{created} created", f"{updated} updated"]
    if mode == "disable":
        parts.append(f"{disabled} closed")
    else:
        parts.append(f"{len(proposed['disable'])} leavers reported but not closed")
    if proposed["protected"]:
        parts.append(f"{len(proposed['protected'])} protected from closure")
    if proposed["closed_locally"]:
        parts.append(f"{len(proposed['closed_locally'])} in the directory but "
                     f"closed here, left closed")
    return ", ".join(parts) + "."


def _empty_counts() -> dict:
    return {"created": 0, "updated": 0, "disabled": 0, "closed_locally": 0,
            "would_disable": 0, "protected": [], "unmanaged": 0,
            "directory_count": 0}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _now_iso() -> str:
    return _now().isoformat()


def _store_report(db, report: dict) -> None:
    try:
        set_setting(db, "directory_last_sync", json.dumps(report, default=str))
        db.commit()
    except Exception:
        db.rollback()
        log.exception("Could not record the directory sync report")


def last_sync(db) -> dict | None:
    raw = get_setting(db, "directory_last_sync")
    if not raw:
        return None
    try:
        return json.loads(raw)
    except ValueError:
        return None


def run_scheduled() -> None:
    """The nightly run, from the scheduler on the leader process."""
    from ..database import SessionLocal

    db = SessionLocal()
    try:
        if not is_enabled(db) or get_setting(db, "directory_sync_enabled") != "true":
            return
        report = apply(db, actor_id=None)
        log.info("Directory sync: %s", report.get("message"))
    except DirectoryError as exc:
        log.error("Directory sync failed: %s", exc)
        db.rollback()
        _store_report(db, {**_empty_counts(), "at": _now_iso(), "ok": False,
                           "message": str(exc)})
    except Exception:
        log.exception("Directory sync failed")
        db.rollback()
    finally:
        db.close()
