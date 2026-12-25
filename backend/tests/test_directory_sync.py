"""Directory sync, deprovisioning, and the access review (R9).

Accounts could be created three ways and closed none, so a leaver kept working
access until somebody remembered. The dangerous part of fixing that is the fix
itself: a sync that reads the directory wrongly closes everybody at once, on a
machine with no network, no password-reset email and no cloud console to get
back in with. Most of what follows is about that — the guards that decide when
*not* to act are tested harder than the changes themselves.

The LDAP conversation is not simulated. `plan` and `apply` take the directory
entries as an argument precisely so the decisions can be tested without a
server, and the parsing of a real AD entry is tested separately against the
attribute shapes ldap3 actually returns.
"""
import uuid
from datetime import datetime, timedelta, timezone

import pytest

from app.models import AuditLog, Department, User, UserRole
from app.services import access_review, directory
from app.services.settings_store import set_setting


@pytest.fixture
def session(client):
    from app.database import SessionLocal
    s = SessionLocal()
    try:
        yield s
    finally:
        s.rollback()
        s.close()


@pytest.fixture
def tag():
    return uuid.uuid4().hex[:8]


@pytest.fixture
def settings_guard(session):
    """Restore whatever the directory settings were, whatever the test did."""
    keys = ["directory_enabled", "directory_deprovision", "directory_group_map",
            "directory_default_role", "directory_max_disable_percent",
            "directory_server_uri", "directory_base_dn", "mfa_required_roles"]
    from app.services.settings_store import get_setting
    before = {k: get_setting(session, k) for k in keys}
    yield
    for key, value in before.items():
        set_setting(session, key, value)
    session.commit()


@pytest.fixture
def people(session, tag):
    """A handful of local accounts to sync against, removed afterwards."""
    from app.auth import hash_password

    made = []

    def _make(local, role=UserRole.VIEWER, **kwargs):
        user = User(email=f"{local}-{tag}@example.com", name=local.title(),
                    hashed_password=hash_password("localpass123"), role=role, **kwargs)
        session.add(user)
        session.flush()
        made.append(user.id)
        return user

    yield _make

    # Soft-deleted, the way the application retires an account, rather than
    # removed. Their audit rows are links in a hash chain (R12) and deleting one
    # from the middle breaks it for every test that runs afterwards — and the
    # rows cannot be kept while the user row goes, because Postgres holds a
    # foreign key from the log to the actor.
    session.expire_all()
    for user_id in made:
        user = session.get(User, user_id)
        if user is not None:
            user.deleted_at = datetime.now(timezone.utc)
            user.is_active = False
    session.commit()


@pytest.fixture
def no_ceiling(session, settings_guard):
    """Turn the blast-radius guard off for tests about what a sync *does*.

    The guard is measured against the whole governed population, and a test
    fixture of two or three people is by definition a large share of it. The
    guard has its own tests; leaving it on here would mean these tests passed
    for the wrong reason.
    """
    set_setting(session, "directory_max_disable_percent", "0")
    session.commit()


def entry(email, dn=None, name="Someone", department="", groups=(), disabled=False):
    return {"dn": dn or f"CN={name},OU=Staff,DC=example,DC=com", "email": email,
            "name": name, "department": department,
            "groups": [g.lower() for g in groups], "disabled": disabled}


def _cfg(db, **overrides):
    cfg = directory.config(db)
    cfg.update(overrides)
    return cfg


# ---------------------------------------------------------------------------
# Reading a directory entry
# ---------------------------------------------------------------------------

class TestReadingTheDirectory:
    def test_an_entry_becomes_the_fields_this_app_uses(self, session):
        cfg = directory.config(session)
        parsed = directory.entry_from(
            "CN=Asha,OU=Staff,DC=example,DC=com",
            {"mail": ["asha@example.com"], "displayName": "Asha Rao",
             "department": "Legal",
             "memberOf": ["CN=CMS-Validators,OU=Groups,DC=example,DC=com"]},
            cfg,
        )
        assert parsed["email"] == "asha@example.com"
        assert parsed["name"] == "Asha Rao"
        assert parsed["department"] == "Legal"
        # Lower-cased because a DN's case is not significant and an administrator
        # pasting one from a different tool would otherwise map nothing.
        assert parsed["groups"] == ["cn=cms-validators,ou=groups,dc=example,dc=com"]
        assert parsed["disabled"] is False

    def test_an_entry_without_an_email_is_skipped(self, session):
        """It cannot be matched to an account or signed in with, so importing it
        would create a blank nobody can use or explain."""
        cfg = directory.config(session)
        assert directory.entry_from("CN=Printer,DC=example,DC=com",
                                    {"displayName": "Printer"}, cfg) is None
        assert directory.entry_from("CN=Odd,DC=example,DC=com",
                                    {"mail": ["not-an-address"]}, cfg) is None

    def test_an_account_disabled_in_ad_is_read_as_disabled(self, session):
        """userAccountControl 514 is 512 (normal account) plus bit 2."""
        cfg = directory.config(session)
        parsed = directory.entry_from("CN=Gone,DC=example,DC=com", {
            "mail": "gone@example.com", "userAccountControl": 514}, cfg)
        assert parsed["disabled"] is True
        still_here = directory.entry_from("CN=Here,DC=example,DC=com", {
            "mail": "here@example.com", "userAccountControl": 512}, cfg)
        assert still_here["disabled"] is False

    def test_a_server_without_that_attribute_reads_as_enabled(self, session):
        """Plain LDAP has no userAccountControl, and treating its absence as
        'disabled' would close every account on an OpenLDAP site."""
        cfg = directory.config(session)
        parsed = directory.entry_from("uid=lee,dc=example,dc=com",
                                      {"mail": "lee@example.com"}, cfg)
        assert parsed["disabled"] is False


class TestGroupsToRoles:
    def test_the_first_matching_group_wins(self, session):
        cfg = _cfg(session, group_map=directory.parse_group_map([
            {"group": "CN=CMS-Admins,DC=example,DC=com", "role": "ADMIN"},
            {"group": "CN=CMS-Viewers,DC=example,DC=com", "role": "VIEWER"},
        ]))
        both = entry("a@example.com", groups=["CN=CMS-Viewers,DC=example,DC=com",
                                              "CN=CMS-Admins,DC=example,DC=com"])
        assert directory.role_for(both, cfg) is UserRole.ADMIN

    def test_nobody_matching_gets_the_default(self, session):
        cfg = _cfg(session, group_map=[], default_role=UserRole.VALIDATOR)
        assert directory.role_for(entry("a@example.com"), cfg) is UserRole.VALIDATOR

    def test_the_directory_cannot_grant_super_admin(self):
        """Whoever administers the AD groups would otherwise be able to take the
        top of this application by editing a group membership."""
        parsed = directory.parse_group_map(
            [{"group": "CN=Anyone,DC=x", "role": "SUPER_ADMIN"}])
        assert parsed == []
        assert "SUPER_ADMIN" not in directory.GRANTABLE_ROLES

    def test_an_unreadable_mapping_grants_nothing(self):
        """A typo must not be interpreted generously."""
        assert directory.parse_group_map("not json") == []
        assert directory.parse_group_map('{"group": "x"}') == []
        assert directory.parse_group_map([{"group": "", "role": "ADMIN"}]) == []
        assert directory.parse_group_map([{"group": "CN=x", "role": "WIZARD"}]) == []


# ---------------------------------------------------------------------------
# Deciding what to change
# ---------------------------------------------------------------------------

class TestThePlan:
    def test_somebody_new_is_proposed_for_creation(self, session, people, tag):
        people("existing")
        proposed = directory.plan(session, entries=[
            entry(f"newcomer-{tag}@example.com", name="Newcomer"),
            entry(f"existing-{tag}@example.com", name="Existing"),
        ])
        assert [c["email"] for c in proposed["create"]] == [f"newcomer-{tag}@example.com"]

    def test_an_existing_account_is_matched_by_email_and_then_by_dn(self, session,
                                                                    people, tag):
        """The first match is on email because that is all there is to go on;
        from then on the DN carries it, so somebody who marries and changes
        their address is the same account rather than a new one."""
        people("asha")
        dn = "CN=Asha,OU=Staff,DC=example,DC=com"
        first = directory.plan(session, entries=[
            entry(f"asha-{tag}@example.com", dn=dn, name="Asha")])
        assert first["create"] == []
        changes = first["update"][0]["changes"]
        assert changes["directory_dn"]["to"] == dn

    def test_a_name_or_department_change_is_proposed(self, session, people, tag):
        dept = Department(name=f"Legal-{tag}")
        session.add(dept)
        session.flush()
        try:
            people("ravi")
            proposed = directory.plan(session, entries=[
                entry(f"ravi-{tag}@example.com", name="Ravi Kumar",
                      department=f"Legal-{tag}")])
            changes = proposed["update"][0]["changes"]
            assert changes["name"]["to"] == "Ravi Kumar"
            assert changes["department"]["to"] == dept.id
        finally:
            session.query(Department).filter(Department.id == dept.id).delete()
            session.commit()

    def test_a_super_admin_is_never_demoted_by_a_group(self, session, people, tag):
        people("boss", role=UserRole.SUPER_ADMIN,
               directory_dn="CN=Boss,OU=Staff,DC=example,DC=com")
        proposed = directory.plan(session, entries=[
            entry(f"boss-{tag}@example.com", dn="CN=Boss,OU=Staff,DC=example,DC=com",
                  name="Boss")])
        rows = [u for u in proposed["update"] if u["email"] == f"boss-{tag}@example.com"]
        assert all("role" not in row["changes"] for row in rows)

    def test_a_governed_account_that_vanished_is_proposed_for_closure(self, session,
                                                                      people, tag):
        people("leaver", directory_dn="CN=Leaver,OU=Staff,DC=example,DC=com")
        people("stayer", directory_dn="CN=Stayer,OU=Staff,DC=example,DC=com")
        proposed = directory.plan(session, entries=[
            entry(f"stayer-{tag}@example.com", dn="CN=Stayer,OU=Staff,DC=example,DC=com")])
        assert [d["email"] for d in proposed["disable"]] == [f"leaver-{tag}@example.com"]
        assert proposed["disable"][0]["why"] == "no longer in the directory"

    def test_an_account_disabled_in_the_directory_is_proposed_for_closure(self, session,
                                                                          people, tag):
        people("suspended", directory_dn="CN=Susp,OU=Staff,DC=example,DC=com")
        proposed = directory.plan(session, entries=[
            entry(f"suspended-{tag}@example.com", dn="CN=Susp,OU=Staff,DC=example,DC=com",
                  disabled=True)])
        assert [d["email"] for d in proposed["disable"]] == [f"suspended-{tag}@example.com"]

    def test_an_account_the_directory_never_governed_is_left_alone(self, session,
                                                                   people, tag):
        """The break-glass administrator and the service account have no
        directory entry and never did. Closing them the moment sync is switched
        on is how an air-gapped install locks itself out."""
        people("breakglass")
        proposed = directory.plan(session, entries=[
            entry(f"somebody-else-{tag}@example.com")])
        assert f"breakglass-{tag}@example.com" not in {d["email"] for d in proposed["disable"]}
        assert f"breakglass-{tag}@example.com" in {u["email"] for u in proposed["unmanaged"]}

    def test_an_account_closed_here_is_reported_not_reopened(self, session, people, tag):
        """A person closed it, sometimes for a reason the directory knows
        nothing about. Reopening it on the next nightly run would undo that
        decision silently."""
        people("returner", is_active=False,
               directory_dn="CN=Returner,OU=Staff,DC=example,DC=com")
        proposed = directory.plan(session, entries=[
            entry(f"returner-{tag}@example.com",
                  dn="CN=Returner,OU=Staff,DC=example,DC=com")])
        assert [r["email"] for r in proposed["closed_locally"]] == [f"returner-{tag}@example.com"]

    def test_the_account_running_the_sync_is_protected(self, session, people, tag):
        """Locking yourself out halfway through a run leaves nobody able to
        undo it."""
        me = people("operator", role=UserRole.ADMIN,
                    directory_dn="CN=Operator,OU=Staff,DC=example,DC=com")
        session.flush()
        proposed = directory.plan(session, entries=[entry(f"other-{tag}@example.com")],
                                  actor_id=me.id)
        assert f"operator-{tag}@example.com" not in {d["email"] for d in proposed["disable"]}
        reasons = {p["email"]: p["reason"] for p in proposed["protected"]}
        assert "running the sync" in reasons[f"operator-{tag}@example.com"]

    def test_a_super_admin_is_never_closed_by_a_sync(self, session, people, tag):
        people("owner", role=UserRole.SUPER_ADMIN,
               directory_dn="CN=Owner,OU=Staff,DC=example,DC=com")
        proposed = directory.plan(session, entries=[entry(f"other-{tag}@example.com")])
        assert f"owner-{tag}@example.com" not in {d["email"] for d in proposed["disable"]}
        assert f"owner-{tag}@example.com" in {p["email"] for p in proposed["protected"]}


class TestTheGuards:
    """When *not* to act. Each of these is a way to close a company's whole
    register of accounts in one run."""

    def test_an_empty_directory_result_refuses_to_do_anything(self, session, people, tag):
        """No people is a broken filter or an expired bind far more often than
        an empty company."""
        people("everyone", directory_dn="CN=Everyone,OU=Staff,DC=example,DC=com")
        proposed = directory.plan(session, entries=[])
        assert proposed["blocked"]
        assert "every account" in proposed["blocked"]

    def test_a_run_that_would_close_too_many_stops(self, session, people, settings_guard, tag):
        set_setting(session, "directory_max_disable_percent", "20")
        session.commit()
        for n in range(4):
            people(f"staff{n}", directory_dn=f"CN=Staff{n},OU=Staff,DC=example,DC=com")
        # One survivor out of four: 75% would go.
        proposed = directory.plan(session, entries=[
            entry(f"staff0-{tag}@example.com", dn="CN=Staff0,OU=Staff,DC=example,DC=com")])
        assert proposed["blocked"]
        assert "ceiling" in proposed["blocked"]

    def test_the_ceiling_can_be_raised_for_a_real_departure(self, session, people,
                                                            settings_guard, tag):
        set_setting(session, "directory_max_disable_percent", "90")
        session.commit()
        for n in range(4):
            people(f"bulk{n}", directory_dn=f"CN=Bulk{n},OU=Staff,DC=example,DC=com")
        proposed = directory.plan(session, entries=[
            entry(f"bulk0-{tag}@example.com", dn="CN=Bulk0,OU=Staff,DC=example,DC=com")])
        assert not proposed["blocked"]
        assert len(proposed["disable"]) == 3

    def test_a_ceiling_of_zero_turns_the_guard_off(self, session, people,
                                                   settings_guard, tag):
        """A site that would rather a large departure went through than be
        stopped by it, said explicitly rather than by deleting the setting."""
        set_setting(session, "directory_max_disable_percent", "0")
        session.commit()
        for n in range(3):
            people(f"wave{n}", directory_dn=f"CN=Wave{n},OU=Staff,DC=example,DC=com")
        proposed = directory.plan(session, entries=[
            entry(f"wave0-{tag}@example.com", dn="CN=Wave0,OU=Staff,DC=example,DC=com")])
        assert not proposed["blocked"]
        assert len(proposed["disable"]) == 2

    def test_a_blocked_run_changes_nothing(self, session, people, tag):
        user = people("safe", directory_dn="CN=Safe,OU=Staff,DC=example,DC=com")
        session.commit()
        report = directory.apply(session, entries=[])
        assert report["ok"] is False
        session.expire_all()
        assert session.get(User, user.id).is_active is True


# ---------------------------------------------------------------------------
# Carrying it out
# ---------------------------------------------------------------------------

class TestApplying:
    def test_a_new_person_gets_an_account_nobody_holds_the_password_to(self, session,
                                                                       people, tag):
        """Provisioned accounts sign in through SSO. A placeholder password
        would be a back door on every one of them."""
        from app.auth import verify_password

        people("anchor", directory_dn="CN=Anchor,OU=Staff,DC=example,DC=com")
        session.commit()
        directory.apply(session, entries=[
            entry(f"anchor-{tag}@example.com", dn="CN=Anchor,OU=Staff,DC=example,DC=com"),
            entry(f"fresh-{tag}@example.com", name="Fresh Start"),
        ])
        made = session.query(User).filter(User.email == f"fresh-{tag}@example.com").one()
        try:
            assert made.name == "Fresh Start"
            assert made.directory_dn
            for guess in ("", "password", "changeme", made.email):
                assert not verify_password(guess, made.hashed_password)
        finally:
            made.deleted_at = datetime.now(timezone.utc)
            made.is_active = False
            session.commit()

    def test_a_leaver_is_closed_not_deleted(self, session, people, no_ceiling, tag):
        """The row is referenced by the contracts they validated and every audit
        entry they wrote. Deleting it orphans that history."""
        leaver = people("departed", directory_dn="CN=Departed,OU=Staff,DC=example,DC=com")
        people("remaining", directory_dn="CN=Remaining,OU=Staff,DC=example,DC=com")
        session.commit()
        leaver_id = leaver.id
        directory.apply(session, entries=[
            entry(f"remaining-{tag}@example.com",
                  dn="CN=Remaining,OU=Staff,DC=example,DC=com")])
        session.expire_all()
        row = session.get(User, leaver_id)
        assert row is not None and row.is_active is False
        assert row.deleted_at is None

    def test_report_mode_names_leavers_without_closing_them(self, session, people,
                                                            no_ceiling, tag):
        set_setting(session, "directory_deprovision", "report")
        session.commit()
        leaver = people("watched", directory_dn="CN=Watched,OU=Staff,DC=example,DC=com")
        people("kept", directory_dn="CN=Kept,OU=Staff,DC=example,DC=com")
        session.commit()
        report = directory.apply(session, entries=[
            entry(f"kept-{tag}@example.com", dn="CN=Kept,OU=Staff,DC=example,DC=com")])
        session.expire_all()
        assert session.get(User, leaver.id).is_active is True
        assert report["disabled"] == 0 and report["would_disable"] == 1

    def test_every_change_is_recorded_against_the_administrator(self, session, people,
                                                                no_ceiling, tag,
                                                                admin_headers, client):
        """"Who closed this account, and when" is the first question asked when
        somebody cannot sign in on their first day back."""
        from app.models import User as U
        admin = session.query(U).filter(U.email == "admin@example.com").one()
        leaver = people("audited", directory_dn="CN=Audited,OU=Staff,DC=example,DC=com")
        people("present", directory_dn="CN=Present,OU=Staff,DC=example,DC=com")
        session.commit()
        directory.apply(session, actor_id=admin.id, entries=[
            entry(f"present-{tag}@example.com", dn="CN=Present,OU=Staff,DC=example,DC=com")])
        rows = (session.query(AuditLog)
                .filter(AuditLog.entity_type == "user", AuditLog.entity_id == leaver.id,
                        AuditLog.action == "DIRECTORY_DISABLE").all())
        assert len(rows) == 1
        assert rows[0].user_id == admin.id
        assert rows[0].new_value == "no longer in the directory"

    def test_a_synced_account_records_when_it_was_last_seen(self, session, people, tag):
        user = people("seen", directory_dn="CN=Seen,OU=Staff,DC=example,DC=com")
        session.commit()
        directory.apply(session, entries=[
            entry(f"seen-{tag}@example.com", dn="CN=Seen,OU=Staff,DC=example,DC=com")])
        session.expire_all()
        assert session.get(User, user.id).directory_synced_at is not None

    def test_the_last_run_is_remembered_for_the_screen(self, session, people, tag):
        people("recorded", directory_dn="CN=Recorded,OU=Staff,DC=example,DC=com")
        session.commit()
        directory.apply(session, entries=[
            entry(f"recorded-{tag}@example.com", dn="CN=Recorded,OU=Staff,DC=example,DC=com")])
        stored = directory.last_sync(session)
        assert stored and stored["ok"] is True and stored["at"]


class TestClosingTheDoor:
    """Deprovisioning is only real if the account stops working at once."""

    def test_a_closed_account_cannot_sign_in(self, client, session, people,
                                             no_ceiling, tag):
        people("shutout", directory_dn="CN=Shutout,OU=Staff,DC=example,DC=com")
        people("open", directory_dn="CN=Open,OU=Staff,DC=example,DC=com")
        session.commit()
        before = client.post("/api/auth/login", json={
            "email": f"shutout-{tag}@example.com", "password": "localpass123"})
        client.cookies.clear()
        assert before.status_code == 200

        directory.apply(session, entries=[
            entry(f"open-{tag}@example.com", dn="CN=Open,OU=Staff,DC=example,DC=com")])

        after = client.post("/api/auth/login", json={
            "email": f"shutout-{tag}@example.com", "password": "localpass123"})
        client.cookies.clear()
        assert after.status_code == 401

    def test_a_session_already_issued_stops_working(self, client, session, people,
                                                    no_ceiling, tag):
        """The point of deprovisioning is that it takes effect now, not when a
        token happens to expire."""
        people("livetoken", directory_dn="CN=Live,OU=Staff,DC=example,DC=com")
        people("other", directory_dn="CN=Other,OU=Staff,DC=example,DC=com")
        session.commit()
        login = client.post("/api/auth/login", json={
            "email": f"livetoken-{tag}@example.com", "password": "localpass123"})
        client.cookies.clear()
        headers = {"Authorization": f"Bearer {login.json()['token']}"}
        assert client.get("/api/auth/me", headers=headers).status_code == 200

        directory.apply(session, entries=[
            entry(f"other-{tag}@example.com", dn="CN=Other,OU=Staff,DC=example,DC=com")])

        assert client.get("/api/auth/me", headers=headers).status_code == 401


# ---------------------------------------------------------------------------
# The access review
# ---------------------------------------------------------------------------

class TestAccessReview:
    def test_signing_in_records_when(self, client, session):
        """Everything the review says about dormancy rests on this."""
        user = session.query(User).filter(User.email == "admin@example.com").one()
        user.last_login_at = None
        session.commit()
        client.post("/api/auth/login",
                    json={"email": "admin@example.com", "password": "adminpass123"})
        client.cookies.clear()
        session.expire_all()
        assert session.query(User).filter(
            User.email == "admin@example.com").one().last_login_at is not None

    def test_an_account_nobody_has_used_is_flagged(self, session, people, tag):
        people("ghost")
        session.commit()
        row = next(r for r in access_review.user_rows(session)
                   if r["identifier"] == f"ghost-{tag}@example.com")
        assert "never signed in" in row["flags"]

    def test_a_long_idle_account_is_flagged_with_how_long(self, session, people, tag):
        stale = people("stale")
        stale.last_login_at = datetime.now(timezone.utc) - timedelta(days=200)
        session.commit()
        row = next(r for r in access_review.user_rows(session)
                   if r["identifier"] == f"stale-{tag}@example.com")
        assert "dormant 200d" in row["flags"]

    def test_a_recently_used_account_is_not_flagged(self, session, people, tag):
        fresh = people("fresh")
        fresh.last_login_at = datetime.now(timezone.utc) - timedelta(days=2)
        session.commit()
        row = next(r for r in access_review.user_rows(session)
                   if r["identifier"] == f"fresh-{tag}@example.com")
        assert "dormant" not in row["flags"] and "never signed in" not in row["flags"]

    def test_an_administrator_without_a_second_factor_is_flagged(self, session,
                                                                 people, tag):
        """Flagged whether or not anybody has got round to requiring it: a
        reviewer should see a one-factor administrator either way."""
        admin = people("singlefactor", role=UserRole.ADMIN)
        admin.last_login_at = datetime.now(timezone.utc)
        session.commit()
        row = next(r for r in access_review.user_rows(session)
                   if r["identifier"] == f"singlefactor-{tag}@example.com")
        assert "privileged" in row["flags"]
        assert "no second factor" in row["flags"]

    def test_an_account_no_directory_governs_is_flagged_once_sync_is_on(
            self, session, people, settings_guard, tag):
        """The account nobody's leaving process will ever close."""
        people("orphan")
        set_setting(session, "directory_enabled", "false")
        session.commit()
        row = next(r for r in access_review.user_rows(session)
                   if r["identifier"] == f"orphan-{tag}@example.com")
        assert "not governed" not in row["flags"]

        set_setting(session, "directory_enabled", "true")
        session.commit()
        row = next(r for r in access_review.user_rows(session)
                   if r["identifier"] == f"orphan-{tag}@example.com")
        assert "not governed by the directory" in row["flags"]
        assert row["source"] == "unmanaged (local)"

    def test_a_closed_account_is_listed_as_closed_and_not_chased(self, session,
                                                                 people, tag):
        people("shut", is_active=False)
        session.commit()
        row = next(r for r in access_review.user_rows(session)
                   if r["identifier"] == f"shut-{tag}@example.com")
        assert row["status"] == "closed" and row["flags"] == "closed"

    def test_api_tokens_are_reviewed_beside_people(self, session, client,
                                                   admin_headers, tag):
        """A token that can write is a way in exactly as an account is, and a
        separate export is the one that gets skimmed."""
        made = client.post("/api/api-tokens", headers=admin_headers, json={
            "name": f"integration-{tag}", "scopes": ["write:requests"]}).json()
        try:
            rows = access_review.token_rows(session)
            row = next(r for r in rows if r["name"] == f"integration-{tag}")
            assert row["type"] == "api_token"
            assert "can write" in row["flags"]
            assert "write:requests" in row["can_write"]
            assert "never used" in row["flags"]
            # An integration token with no expiry is never forced back in front
            # of anybody, which is how one keeps write access for years.
            assert "no expiry" in row["flags"]
        finally:
            # Revoked through the API, which soft-deletes it; the audit rows it
            # wrote stay, because they are links in the integrity chain.
            client.delete(f"/api/api-tokens/{made['id']}", headers=admin_headers)

    def test_the_export_is_one_table_with_every_way_in(self, client, admin_headers,
                                                       session, people, tag):
        """One table, not three. A reviewer is looking for ways in, and an API
        token that can write is one exactly as an account is — put it in a
        separate export and it is the one that gets skimmed.
        """
        people("listed")
        session.commit()
        made = client.post("/api/api-tokens", headers=admin_headers, json={
            "name": f"exported-{tag}", "scopes": ["write:notes"]}).json()
        try:
            res = client.get("/api/directory/access-review.csv", headers=admin_headers)
            assert res.status_code == 200
            assert res.headers["content-type"].startswith("text/csv")
            assert "attachment" in res.headers["content-disposition"]
            lines = res.text.strip().splitlines()
            assert lines[0] == ",".join(access_review.COLUMNS)

            person = [ln for ln in lines if f"listed-{tag}@example.com" in ln]
            token = [ln for ln in lines if f"exported-{tag}" in ln]
            assert len(person) == 1 and person[0].startswith("user,")
            assert len(token) == 1 and token[0].startswith("api_token,")
            assert "write:notes" in token[0]

            totals = access_review.summary(session)
            assert totals["api_tokens"] >= 1 and totals["writing_tokens"] >= 1
        finally:
            # Revoked through the API, which soft-deletes it; the audit rows it
            # wrote stay, because they are links in the integrity chain.
            client.delete(f"/api/api-tokens/{made['id']}", headers=admin_headers)

    def test_exporting_the_list_is_itself_recorded(self, client, admin_headers, session):
        """A complete list of who can reach the system is worth knowing the
        distribution of."""
        before = (session.query(AuditLog)
                  .filter(AuditLog.action == "ACCESS_REVIEW_EXPORT").count())
        client.get("/api/directory/access-review.csv", headers=admin_headers)
        after = (session.query(AuditLog)
                 .filter(AuditLog.action == "ACCESS_REVIEW_EXPORT").count())
        assert after == before + 1

    def test_the_summary_counts_what_a_reviewer_looks_for(self, session, people, tag):
        admin = people("counted", role=UserRole.ADMIN)
        admin.last_login_at = datetime.now(timezone.utc) - timedelta(days=400)
        session.commit()
        totals = access_review.summary(session)
        assert totals["privileged"] >= 1
        assert totals["dormant"] >= 1
        assert totals["without_second_factor"] >= 1
        assert totals["dormant_days"] == access_review.DORMANT_DAYS


class TestTellingTheAdministratorWhatIsWrong:
    """A sync that fails silently is worse than one that does not run: the
    accounts it should have closed stay open and nobody knows."""

    def test_an_answer_with_nobody_in_it_is_reported_as_a_broken_filter(
            self, session, monkeypatch):
        monkeypatch.setattr(directory, "fetch_entries", lambda db, cfg=None: [])
        result = directory.test_connection(session)
        assert result["ok"] is False and result["found"] == 0
        assert "search base" in result["message"]

    def test_a_working_connection_says_who_it_found(self, session, monkeypatch):
        monkeypatch.setattr(directory, "fetch_entries", lambda db, cfg=None: [
            entry("asha@example.com"), entry("ravi@example.com")])
        result = directory.test_connection(session)
        assert result["ok"] is True and result["found"] == 2
        assert "asha@example.com" in result["message"]

    def test_a_refused_bind_is_explained_not_just_reported(self, session, monkeypatch):
        def refuse(db, cfg=None):
            raise directory.DirectoryError(
                "The directory refused the service account. Check the bind DN "
                "and password — the DN is a full distinguished name")
        monkeypatch.setattr(directory, "fetch_entries", refuse)
        result = directory.test_connection(session)
        assert result["ok"] is False
        assert "bind DN" in result["message"]

    def test_a_failure_surfaces_from_the_endpoint(self, client, admin_headers,
                                                  session, monkeypatch, settings_guard):
        set_setting(session, "directory_server_uri", "ldaps://dc.example.com")
        set_setting(session, "directory_base_dn", "OU=Staff,DC=example,DC=com")
        session.commit()

        def unreachable(db, cfg=None):
            raise directory.DirectoryError("Could not reach ldaps://dc.example.com")
        monkeypatch.setattr(directory, "fetch_entries", unreachable)
        res = client.get("/api/directory/plan", headers=admin_headers)
        assert res.status_code == 400
        assert "Could not reach" in res.json()["detail"]


class TestTheAdminEndpoints:
    def test_a_non_admin_cannot_see_who_has_access(self, client, session, tag):
        from app.auth import hash_password
        email = f"nosy-{tag}@example.com"
        session.add(User(email=email, name="Nosy",
                         hashed_password=hash_password("nosypass12345"),
                         role=UserRole.VIEWER))
        session.commit()
        try:
            login = client.post("/api/auth/login",
                                json={"email": email, "password": "nosypass12345"})
            client.cookies.clear()
            headers = {"Authorization": f"Bearer {login.json()['token']}"}
            assert client.get("/api/directory/access-review",
                              headers=headers).status_code in (401, 403)
            assert client.get("/api/directory/access-review.csv",
                              headers=headers).status_code in (401, 403)
            assert client.post("/api/directory/sync",
                               headers=headers).status_code in (401, 403)
        finally:
            user = session.query(User).filter(User.email == email).one()
            user.deleted_at = datetime.now(timezone.utc)
            user.is_active = False
            session.commit()

    def test_status_reports_that_nothing_is_configured(self, client, admin_headers):
        body = client.get("/api/directory/status", headers=admin_headers).json()
        assert body["enabled"] is False
        assert "SUPER_ADMIN" not in body["grantable_roles"]

    def test_a_sync_with_no_server_configured_says_so(self, client, admin_headers,
                                                      session, settings_guard):
        set_setting(session, "directory_server_uri", "")
        session.commit()
        res = client.post("/api/directory/sync", headers=admin_headers)
        assert res.status_code == 400
        assert "configured" in res.json()["detail"]
