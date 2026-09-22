"""Approval deadlines.

``sla_days`` was configurable, stored, returned by the API and read by nothing:
no deadline was computed, nobody reminded, nothing escalated. These tests are
mostly about the three judgements in services/approval_sla.py that make the
difference between a deadline that measures an approver and one that measures
the queue in front of them.
"""
from datetime import timedelta

import pytest

from app.database import SessionLocal
from app.models import (
    Approval, ApprovalStatus, ContractDraft, Notification, User, UserRole, utcnow,
)
from app.services import approval_sla
from app.services.settings_store import set_setting


TWO_STAGE_POLICY = """[
  {"key": "legal",   "name": "Legal review",    "approver_role": "LEGAL",
   "order": 1, "condition": {"type": "always"}, "sla_days": 3},
  {"key": "finance", "name": "Finance sign-off", "approver_role": "APPROVER",
   "order": 2, "condition": {"type": "always"}, "sla_days": 5}
]"""


@pytest.fixture
def db(client):
    # Depends on `client` only for its side effect: the app lifespan inside that
    # fixture is what creates the schema. Without it these tests run against a
    # database with no tables.
    s = SessionLocal()
    yield s
    s.rollback()
    s.close()


@pytest.fixture
def policy(db):
    previous = None
    from app.services.settings_store import get_setting
    previous = get_setting(db, "approval_policy")
    set_setting(db, "approval_policy", TWO_STAGE_POLICY)
    db.commit()
    yield
    set_setting(db, "approval_policy", previous or "")
    db.commit()


@pytest.fixture
def draft(db):
    d = ContractDraft(title="SLA probe", contract_type="MSA", origin="scratch")
    db.add(d)
    db.commit()
    yield d
    db.query(Approval).filter(Approval.draft_id == d.id).delete(synchronize_session=False)
    db.delete(d)
    db.commit()


def _approval(db, draft, gate):
    a = Approval(draft_id=draft.id, gate=gate, status=ApprovalStatus.PENDING)
    db.add(a)
    db.commit()
    return a


class TestTheClockStartsWhenTheGateOpens:
    def test_a_stage_nobody_can_answer_yet_has_no_deadline(self, db, policy, draft):
        """The second stage cannot be decided while the first is open.

        Starting its clock at request time would hold the finance approver to a
        deadline that ran while the work sat on Legal's desk — the number would
        be describing the queue, not the approver.
        """
        _approval(db, draft, "legal")
        finance = _approval(db, draft, "finance")

        approval_sla.sweep(db)
        db.commit()

        assert finance.activated_at is None, "a blocked stage started its clock"
        assert finance.due_at is None

    def test_the_first_stage_starts_immediately(self, db, policy, draft):
        legal = _approval(db, draft, "legal")
        approval_sla.sweep(db)
        db.commit()

        assert legal.activated_at is not None
        assert legal.due_at is not None
        # 3 days, from the policy above.
        assert (legal.due_at - legal.activated_at).days == 3

    def test_clearing_the_band_starts_the_next_stage(self, db, policy, draft):
        legal = _approval(db, draft, "legal")
        finance = _approval(db, draft, "finance")
        approval_sla.sweep(db)
        db.commit()
        assert finance.activated_at is None

        legal.status = ApprovalStatus.APPROVED
        db.commit()
        approval_sla.sweep(db)
        db.commit()

        assert finance.activated_at is not None
        assert (finance.due_at - finance.activated_at).days == 5

    def test_activation_happens_once(self, db, policy, draft):
        legal = _approval(db, draft, "legal")
        approval_sla.sweep(db)
        db.commit()
        first = legal.activated_at

        approval_sla.sweep(db)
        db.commit()
        assert legal.activated_at == first, "a later sweep restarted the clock"


class TestTheDeadlineIsFixedWhenItIsGiven:
    def test_editing_the_policy_does_not_move_an_approval_in_flight(self, db, policy, draft):
        legal = _approval(db, draft, "legal")
        approval_sla.sweep(db)
        db.commit()
        agreed = legal.due_at

        # Somebody tightens the policy to one day.
        set_setting(db, "approval_policy", TWO_STAGE_POLICY.replace('"sla_days": 3', '"sla_days": 1'))
        db.commit()
        approval_sla.sweep(db)
        db.commit()

        assert legal.due_at == agreed, "a policy edit moved a deadline already given"

    def test_a_stage_with_no_sla_is_never_late(self, db, draft):
        # No SLA is not a deadline of zero — it means this stage is not measured.
        set_setting(db, "approval_policy",
                    '[{"key":"legal","name":"Legal","approver_role":"LEGAL",'
                    '"order":1,"condition":{"type":"always"}}]')
        db.commit()
        legal = _approval(db, draft, "legal")
        approval_sla.sweep(db)
        db.commit()

        assert legal.activated_at is not None, "the clock should still start"
        assert legal.due_at is None
        assert approval_sla.is_overdue(legal) is False


class TestOverdue:
    def _make_overdue(self, db, draft, days=4):
        legal = _approval(db, draft, "legal")
        approval_sla.sweep(db)
        db.commit()
        legal.due_at = utcnow() - timedelta(days=days)
        db.commit()
        return legal

    def test_an_overdue_approval_is_reported(self, db, policy, draft):
        self._make_overdue(db, draft, days=4)
        rows = approval_sla.overdue_report(db)
        mine = [r for r in rows if r["draft_id"] == draft.id]
        assert mine, "an approval four days past its deadline was not reported"
        assert mine[0]["days_overdue"] >= 4
        assert mine[0]["stage_name"] == "Legal review"

    def test_the_worst_comes_first(self, db, policy, draft):
        rows = approval_sla.overdue_report(db)
        overdue = [r["days_overdue"] for r in rows]
        assert overdue == sorted(overdue, reverse=True), \
            "an approval three weeks late should not be buried under one an hour late"

    def test_a_decided_approval_is_not_overdue(self, db, policy, draft):
        legal = self._make_overdue(db, draft)
        legal.status = ApprovalStatus.APPROVED
        db.commit()
        assert approval_sla.is_overdue(legal) is False
        assert not [r for r in approval_sla.overdue_report(db) if r["draft_id"] == draft.id]


class TestChasing:
    @pytest.fixture
    def approver(self, db):
        u = db.query(User).filter(User.email == "sla-legal@example.com").first()
        if u is None:
            from app.auth import hash_password
            u = User(email="sla-legal@example.com", name="SLA Legal",
                     hashed_password=hash_password("x" * 12), role=UserRole.LEGAL)
            db.add(u)
            db.commit()
        db.query(Notification).filter(Notification.user_id == u.id).delete(
            synchronize_session=False)
        db.commit()
        return u

    def _notes(self, db, user):
        return db.query(Notification).filter(Notification.user_id == user.id).all()

    def test_the_approver_is_reminded(self, db, policy, draft, approver):
        legal = _approval(db, draft, "legal")
        approval_sla.sweep(db)
        db.commit()
        legal.due_at = utcnow() - timedelta(days=2)
        db.commit()

        approval_sla.sweep(db)
        db.commit()
        assert self._notes(db, approver), "nobody told the approver it was overdue"

    def test_the_reminder_does_not_repeat_within_a_day(self, db, policy, draft, approver):
        legal = _approval(db, draft, "legal")
        approval_sla.sweep(db)
        db.commit()
        legal.due_at = utcnow() - timedelta(days=2)
        db.commit()

        approval_sla.sweep(db); db.commit()
        after_one = len(self._notes(db, approver))
        approval_sla.sweep(db); db.commit()
        # A sweep is nightly, but nothing stops it running twice — and being
        # told the same thing twice in an hour is how a sender gets filtered.
        assert len(self._notes(db, approver)) == after_one

    def test_the_escalation_happens_once(self, db, policy, draft, approver):
        legal = _approval(db, draft, "legal")
        approval_sla.sweep(db)
        db.commit()
        legal.due_at = utcnow() - timedelta(days=2)
        db.commit()

        approval_sla.sweep(db); db.commit()
        assert legal.escalated_at is not None
        first = legal.escalated_at

        legal.reminded_at = utcnow() - timedelta(days=2)   # let the reminder fire again
        db.commit()
        approval_sla.sweep(db); db.commit()
        # The people above the approver hear once; a daily escalation is noise
        # that teaches them to ignore it.
        assert legal.escalated_at == first


class TestTheQueue:
    """`/approvals/mine` — what this person can decide right now.

    The queue is the other half of the SLA: the sweep chases an approval that
    has gone past its deadline, and this stops it getting there by putting the
    work where the approver already looks.
    """

    def test_a_stage_blocked_behind_another_is_not_in_the_queue(
            self, client, admin_headers, db, policy, draft):
        # A queue that lists work nobody can action teaches its reader to ignore
        # it, and the finance approver cannot act while Legal is still open.
        _approval(db, draft, "legal")
        _approval(db, draft, "finance")

        rows = client.get("/api/dashboard/my-approvals", headers=admin_headers).json()["rows"]
        gates = [r["gate"] for r in rows if r["draft_id"] == draft.id]
        assert "legal" in gates
        assert "finance" not in gates, "a blocked stage was offered as actionable"

    def test_the_overdue_come_first(self, client, admin_headers, db, policy, draft):
        legal = _approval(db, draft, "legal")
        approval_sla.sweep(db)
        db.commit()
        legal.due_at = utcnow() - timedelta(days=9)
        db.commit()

        body = client.get("/api/dashboard/my-approvals", headers=admin_headers).json()
        assert body["rows"], "the queue was empty with an overdue approval outstanding"
        assert body["rows"][0]["overdue"] is True, \
            "somebody working down this list should meet the late item first"
        assert body["overdue"] >= 1

    def test_someone_without_the_role_is_not_shown_it(self, client, db, policy, draft):
        from app.auth import hash_password
        viewer = db.query(User).filter(User.email == "sla-viewer@example.com").first()
        if viewer is None:
            viewer = User(email="sla-viewer@example.com", name="SLA Viewer",
                          hashed_password=hash_password("y" * 12), role=UserRole.VIEWER)
            db.add(viewer)
            db.commit()
        _approval(db, draft, "legal")

        r = client.post("/api/auth/login",
                        json={"email": "sla-viewer@example.com", "password": "y" * 12})
        client.cookies.clear()
        headers = {"Authorization": f"Bearer {r.json()['token']}"}

        rows = client.get("/api/dashboard/my-approvals", headers=headers).json()["rows"]
        assert not [x for x in rows if x["draft_id"] == draft.id], \
            "a viewer was offered an approval they cannot decide"

    def test_a_decided_approval_leaves_the_queue(self, client, admin_headers, db, policy, draft):
        legal = _approval(db, draft, "legal")
        assert [r for r in client.get("/api/dashboard/my-approvals", headers=admin_headers)
                .json()["rows"] if r["draft_id"] == draft.id]

        legal.status = ApprovalStatus.APPROVED
        db.commit()

        rows = client.get("/api/dashboard/my-approvals", headers=admin_headers).json()["rows"]
        assert not [r for r in rows if r["gate"] == "legal" and r["draft_id"] == draft.id]
