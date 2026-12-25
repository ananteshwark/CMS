"""The rehearsal has to agree with the run it is rehearsing.

That is the whole feature. An administrator looks at this screen precisely
because they are about to let mail go to a counterparty and want to know what
it will be; a preview that is merely *usually* right is worse than none,
because it converts a careful person into a confident one.

So the central test here does not check the rehearsal's output against a list
somebody typed out. It runs the rehearsal, then runs the real engine with mail
capture on, and asserts the two describe the same sends. Rewriting the engine
would break this test even if both halves stayed self-consistent.
"""
from datetime import date, timedelta

import pytest

from app.database import SessionLocal
from app.models import (
    Contract,
    ContractStatus,
    Department,
    LifecycleStatus,
    ReminderRule,
    RuleDepartmentMap,
)
from app.services import rehearsal
from app.services.reminders import run_daily_check

from .conftest import _token

TODAY = date(2026, 6, 1)


SR_NOS = (9001, 9002, 9003, 9004)
DEPT_NAMES = ("Rehearsal Dept", "Rehearsal Other")
RULE_NAMES = ("Rehearsal Rule",)


def _purge(db):
    """Remove this file's fixtures, in dependency order, and commit.

    The rows referencing a contract are found from the schema rather than
    listed here. Sending a reminder writes a log row *and* an action token for
    the acknowledge link, and listing the tables by hand means this teardown
    breaks the next time the send path gains one. SQLite would not notice
    either way — it does not enforce foreign keys — so a hand-written list
    passes locally and fails on Postgres, which is where it was found.

    Audit rows are deliberately left alone: they are hash-chained, and deleting
    one from the middle breaks verification for every row after it.
    """
    from app.models import Base

    db.rollback()
    # Not sorted_tables: contracts and ingestion_files reference each other, so
    # sorting warns that it cannot order them. Nothing here needs an order —
    # every row that points at a contract goes, and then the contracts do.
    for table in Base.metadata.tables.values():
        if table.name == "audit_log":
            continue
        for column in table.columns:
            if any(fk.column.table.name == "contracts" for fk in column.foreign_keys):
                # The table construct, not raw SQL: an `IN :param` string
                # binds a tuple on psycopg2 and is a syntax error on SQLite,
                # which is a dialect gap in a *teardown* — the least useful
                # place to have one.
                db.execute(table.delete().where(column.in_(SR_NOS)))
    db.query(Contract).filter(Contract.sr_no.in_(SR_NOS)).delete(synchronize_session=False)
    dept_ids = [
        d.id for d in db.query(Department).filter(Department.name.in_(DEPT_NAMES)).all()
    ]
    if dept_ids:
        db.query(RuleDepartmentMap).filter(
            RuleDepartmentMap.department_id.in_(dept_ids)
        ).delete(synchronize_session=False)
    db.query(ReminderRule).filter(ReminderRule.name.in_(RULE_NAMES)).delete(
        synchronize_session=False
    )
    db.query(Department).filter(Department.name.in_(DEPT_NAMES)).delete(
        synchronize_session=False
    )
    db.commit()


@pytest.fixture
def db(client):
    """`client` first: the app's lifespan is what creates the schema, so a bare
    SessionLocal() finds no tables."""
    s = SessionLocal()
    try:
        yield s
    finally:
        s.rollback()
        s.close()


@pytest.fixture
def estate(db):
    """A department with a rule, three contracts, and a contract that opts out.

    Built and torn down per test: the rehearsal counts things, and a leftover
    contract from another test makes a count assertion mean nothing.
    """
    made = {"contracts": [], "rules": [], "departments": [], "maps": []}

    # One test commits on purpose, so that the real engine can see these rows —
    # which means a previous run's rows may still be here. Clear them first and
    # clear them again afterwards, or the second test meets a unique-name
    # collision that has nothing to do with what it is testing.
    _purge(db)

    dept = Department(name="Rehearsal Dept", default_recipient_email="dept@example.com")
    other = Department(name="Rehearsal Other", default_recipient_email="other@example.com")
    db.add_all([dept, other])
    db.flush()
    made["departments"] = [dept, other]

    rule = ReminderRule(name="Rehearsal Rule", offsets=[30, 7], channels=["email"])
    db.add(rule)
    db.flush()
    made["rules"] = [rule]

    mapping = RuleDepartmentMap(rule_id=rule.id, department_id=dept.id)
    db.add(mapping)
    made["maps"] = [mapping]

    def contract(sr, days_out, department, **kw):
        c = Contract(
            sr_no=sr,
            vendor_name_raw=f"Vendor {sr}",
            contract_service="Service",
            status=ContractStatus.VALIDATED,
            lifecycle_status=LifecycleStatus.ACTIVE,
            end_date=TODAY + timedelta(days=days_out),
            department_id=department.id,
            **kw,
        )
        db.add(c)
        made["contracts"].append(c)
        return c

    # Fires today (30 days out), fires today (7 days out), silent (14 days out).
    contract(9001, 30, dept)
    contract(9002, 7, dept)
    contract(9003, 14, dept)
    # Another department, no rule mapped: silent whatever the rule says.
    contract(9004, 30, other)
    db.flush()
    db.commit()
    yield made
    _purge(db)


class TestAgreesWithTheRealRun:
    def test_rehearsal_names_exactly_the_contracts_the_run_sends_to(self, db, estate, monkeypatch):
        """The one that matters. Rehearse, then really run, and compare."""
        seen = rehearsal.rehearse(db, start=TODAY, days=1)
        predicted = sorted(e["sr_no"] for e in seen["current"] if e["would_send"])

        sent: list[int] = []

        # Capture at the channel, which is the last thing before delivery —
        # patching higher up would let the test pass while the real send path
        # did something else.
        import app.services.reminders as reminders_mod

        class _Capture:
            def send(self, *a, **kw):
                return True, None

        def fake_channel(*a, **kw):
            return _Capture()

        real_send = reminders_mod.send_contract_reminder

        def spy(db_, contract, rule, days_remaining):
            sent.append(contract.sr_no)
            return real_send(db_, contract, rule, days_remaining)

        monkeypatch.setattr(reminders_mod, "get_channel", fake_channel)
        monkeypatch.setattr(reminders_mod, "send_contract_reminder", spy)
        db.commit()
        run_daily_check(db, TODAY)

        assert sorted(sent) == predicted, (
            f"rehearsal said {predicted}, the run sent to {sorted(sent)}"
        )

    def test_a_contract_with_no_recipients_is_shown_as_silent(self, db, estate):
        """It appears in the rehearsal and is marked as sending nothing.

        The real run logs these SKIPPED and delivers nothing. Hiding them would
        make the rehearsal look like coverage; showing them as sends would
        promise mail that never goes.
        """
        dept = estate["departments"][0]
        dept.default_recipient_email = None
        db.flush()
        seen = rehearsal.rehearse(db, start=TODAY, days=1)
        rows = [e for e in seen["current"] if e["sr_no"] in (9001, 9002)]
        assert rows, "the contracts vanished from the rehearsal entirely"
        assert all(not e["would_send"] for e in rows)
        assert seen["sending_count"] == 0
        assert seen["silent_count"] >= 2


class TestProposedRule:
    def test_shows_what_a_new_rule_would_add(self, db, estate):
        """The other department has no rule; map the proposal to it."""
        other = estate["departments"][1]
        proposed = rehearsal.ProposedRule(
            offsets=[30], department_ids=[other.id], name="Proposed",
        )
        seen = rehearsal.rehearse(db, start=TODAY, days=1, proposed=proposed)
        added = {e["sr_no"] for e in seen["proposed"]["added"]}
        assert 9004 in added, "the newly covered contract was not reported as added"
        assert 9004 not in {e["sr_no"] for e in seen["current"]}

    def test_shows_what_taking_a_rule_away_would_remove(self, db, estate):
        """Editing the existing rule to cover nobody silences its department."""
        rule = estate["rules"][0]
        proposed = rehearsal.ProposedRule(
            id=rule.id, offsets=[30, 7], department_ids=[], name=rule.name,
        )
        seen = rehearsal.rehearse(db, start=TODAY, days=1, proposed=proposed)
        removed = {e["sr_no"] for e in seen["proposed"]["removed"]}
        assert {9001, 9002} <= removed

    def test_names_addresses_that_would_start_hearing_from_us(self, db, estate):
        other = estate["departments"][1]
        proposed = rehearsal.ProposedRule(
            offsets=[30], department_ids=[other.id], name="Proposed",
        )
        seen = rehearsal.rehearse(db, start=TODAY, days=1, proposed=proposed)
        assert "other@example.com" in seen["proposed"]["new_recipients"]
        assert "dept@example.com" not in seen["proposed"]["new_recipients"]

    def test_a_contract_with_its_own_offsets_ignores_the_proposal(self, db, estate):
        """A per-contract override outranks the rule, which is the case an
        administrator forgets when they expect a rule change to reach
        everything."""
        c = db.get(Contract, 9003)
        c.custom_offsets = [14]
        db.flush()
        rule = estate["rules"][0]
        proposed = rehearsal.ProposedRule(
            id=rule.id, offsets=[999], department_ids=[estate["departments"][0].id],
            name=rule.name,
        )
        seen = rehearsal.rehearse(db, start=TODAY, days=1, proposed=proposed)
        # 9003 is 14 days out and keeps its own 14-day offset, so it still fires
        # even though the proposed rule offers nothing that matches.
        assert 9003 in {e["sr_no"] for e in seen["proposed"]["entries"]}
        assert any(
            e["uses_contract_offsets"] for e in seen["proposed"]["entries"] if e["sr_no"] == 9003
        )

    def test_departments_affected_names_the_rule_being_replaced(self, db, estate):
        dept = estate["departments"][0]
        proposed = rehearsal.ProposedRule(offsets=[1], department_ids=[dept.id], name="New")
        rows = rehearsal.departments_affected(db, proposed)
        row = next(r for r in rows if r["department_id"] == dept.id)
        assert row["current_rule"] == "Rehearsal Rule"
        assert row["replaced"] is True


class TestChangesNothing:
    def test_rehearsing_sends_no_mail(self, db, estate, monkeypatch):
        import app.services.reminders as reminders_mod

        def explode(*a, **kw):
            raise AssertionError("the rehearsal tried to send mail")

        monkeypatch.setattr(reminders_mod, "get_channel", explode)
        monkeypatch.setattr(reminders_mod, "send_contract_reminder", explode)
        rehearsal.rehearse(db, start=TODAY, days=1)

    def test_rehearsing_a_rule_does_not_save_it(self, db, estate):
        before = db.query(ReminderRule).count()
        proposed = rehearsal.ProposedRule(
            offsets=[1], department_ids=[estate["departments"][1].id], name="Never Saved",
        )
        rehearsal.rehearse(db, start=TODAY, days=1, proposed=proposed)
        rehearsal.departments_affected(db, proposed)
        db.flush()
        assert db.query(ReminderRule).count() == before
        assert db.query(ReminderRule).filter(ReminderRule.name == "Never Saved").count() == 0

    def test_rehearsing_writes_no_reminder_log(self, db, estate):
        from app.models import ReminderLog
        before = db.query(ReminderLog).count()
        rehearsal.rehearse(db, start=TODAY, days=1)
        db.flush()
        assert db.query(ReminderLog).count() == before


class TestWindow:
    def test_multiple_days_report_the_date_each_send_falls_on(self, db, estate):
        seen = rehearsal.rehearse(db, start=TODAY, days=8)
        dates = {e["date"] for e in seen["current"]}
        # 30 days out fires today; 14 days out fires on the 7-day mark, a week later.
        assert TODAY.isoformat() in dates
        assert (TODAY + timedelta(days=7)).isoformat() in dates

    def test_the_window_is_bounded(self, db, estate):
        seen = rehearsal.rehearse(db, start=TODAY, days=10_000)
        assert seen["days"] == rehearsal.MAX_DAYS


class TestOverHttp:
    """The endpoint an administrator actually reaches."""

    def test_an_admin_sees_tonight_without_proposing_anything(self, client, admin_headers, estate):
        r = client.post("/api/rehearsal/reminders",
                        json={"start": TODAY.isoformat(), "days": 1},
                        headers=admin_headers)
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["start"] == TODAY.isoformat()
        assert {e["sr_no"] for e in body["current"]} >= {9001, 9002}
        # The addresses, which is the thing being checked before letting it run.
        assert "dept@example.com" in body["recipients"]
        assert "proposed" not in body

    def test_a_proposal_comes_back_with_its_difference(self, client, admin_headers, estate):
        other = estate["departments"][1]
        r = client.post("/api/rehearsal/reminders", headers=admin_headers, json={
            "start": TODAY.isoformat(),
            "days": 1,
            "rule": {"offsets": [30], "department_ids": [other.id], "name": "Proposed"},
        })
        assert r.status_code == 200, r.text
        body = r.json()
        assert 9004 in {e["sr_no"] for e in body["proposed"]["added"]}
        assert "other@example.com" in body["proposed"]["new_recipients"]
        # And which departments it takes over.
        assert any(d["department_id"] == other.id for d in body["departments"])

    def test_it_is_admin_only(self, client, estate):
        from app.auth import hash_password
        from app.database import SessionLocal
        from app.models import User, UserRole

        s = SessionLocal()
        if not s.query(User).filter(User.email == "rehearsal-viewer@example.com").first():
            s.add(User(email="rehearsal-viewer@example.com", name="Viewer",
                       hashed_password=hash_password("viewerpass123"), role=UserRole.VIEWER))
            s.commit()
        s.close()
        token = _token(client, "rehearsal-viewer@example.com", "viewerpass123")
        r = client.post("/api/rehearsal/reminders", json={"days": 1},
                        headers={"Authorization": f"Bearer {token}"})
        # Reading who is about to be emailed is an administrator's business:
        # the response names every counterparty address in the register.
        assert r.status_code in (403, 404), r.status_code

    def test_it_refuses_an_anonymous_caller(self, client):
        r = client.post("/api/rehearsal/reminders", json={"days": 1})
        assert r.status_code in (401, 403)
