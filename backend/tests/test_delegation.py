"""Cover for an approver while they are away.

Gates are decided by role, so two people in Legal already cover each other.
This exists for the organisation with exactly one, where leave stops every
draft at that gate — and the tests are mostly about the two ways a "temporary"
grant stops being temporary.
"""
from datetime import date, timedelta

import pytest

from app.auth import hash_password
from app.database import SessionLocal
from app.models import (
    Approval, ApprovalDelegation, ApprovalStatus, ContractDraft, User, UserRole, utcnow,
)
from app.services import delegation
from app.services.settings_store import set_setting


LEGAL_ONLY = """[
  {"key": "legal", "name": "Legal review", "approver_role": "LEGAL",
   "order": 1, "condition": {"type": "always"}, "sla_days": 3}
]"""


@pytest.fixture
def db(client):
    s = SessionLocal()
    yield s
    s.rollback()
    s.close()


def _user(db, email, role):
    u = db.query(User).filter(User.email == email).first()
    if u is None:
        u = User(email=email, name=email.split("@")[0], role=role,
                 hashed_password=hash_password("z" * 12))
        db.add(u)
        db.commit()
    u.role = role
    u.is_active = True
    u.deleted_at = None
    db.commit()
    return u


@pytest.fixture
def lawyer(db):
    return _user(db, "deleg-legal@example.com", UserRole.LEGAL)


@pytest.fixture
def stand_in(db):
    """Holds no *approving* role of their own — the whole point of the test.

    An AUTHOR rather than a VIEWER because a delegation lends the approving
    role and nothing else: it grants no page access and no standing, so the
    stand-in must already be able to reach the screen where the decision is
    taken. That is a deliberate limit, not an oversight — cover for Legal is
    somebody senior enough to already be in the drafting workflow, and a
    delegation that quietly widened page access would be a privilege escalation
    dressed as an out-of-office.
    """
    return _user(db, "deleg-cover@example.com", UserRole.AUTHOR)


@pytest.fixture
def clean(db, lawyer):
    db.query(ApprovalDelegation).filter(
        ApprovalDelegation.delegator_id == lawyer.id).delete(synchronize_session=False)
    db.commit()
    yield
    db.query(ApprovalDelegation).filter(
        ApprovalDelegation.delegator_id == lawyer.id).delete(synchronize_session=False)
    db.commit()


def _grant(db, lawyer, stand_in, start_offset=0, days=7):
    today = date.today()
    d = ApprovalDelegation(
        delegator_id=lawyer.id, delegate_id=stand_in.id,
        starts_on=today + timedelta(days=start_offset),
        ends_on=today + timedelta(days=start_offset + days),
        reason="annual leave")
    db.add(d)
    db.commit()
    return d


class TestBorrowedAuthority:
    def test_a_stand_in_can_act_in_the_delegator_role(self, db, lawyer, stand_in, clean):
        _grant(db, lawyer, stand_in)
        held, borrowed = delegation.effective_roles(db, stand_in)
        assert UserRole.LEGAL in held
        assert borrowed.get(UserRole.LEGAL) == lawyer.id, \
            "the delegator must travel with the role, or the audit cannot say whose authority it was"

    def test_without_a_delegation_they_cannot(self, db, stand_in, clean):
        held, borrowed = delegation.effective_roles(db, stand_in)
        assert UserRole.LEGAL not in held
        assert borrowed == {}

    def test_a_role_they_already_hold_is_not_marked_borrowed(self, db, lawyer, clean):
        other = _user(db, "deleg-legal2@example.com", UserRole.LEGAL)
        _grant(db, lawyer, other)
        held, borrowed = delegation.effective_roles(db, other)
        assert UserRole.LEGAL in held
        assert UserRole.LEGAL not in borrowed, \
            "somebody who holds the role outright is not acting as cover"


class TestItDoesNotOutliveTheAbsence:
    def test_cover_that_has_not_started_does_not_apply(self, db, lawyer, stand_in, clean):
        _grant(db, lawyer, stand_in, start_offset=5)
        held, _ = delegation.effective_roles(db, stand_in)
        assert UserRole.LEGAL not in held

    def test_cover_that_has_ended_does_not_apply(self, db, lawyer, stand_in, clean):
        today = date.today()
        db.add(ApprovalDelegation(
            delegator_id=lawyer.id, delegate_id=stand_in.id,
            starts_on=today - timedelta(days=30), ends_on=today - timedelta(days=1)))
        db.commit()
        held, _ = delegation.effective_roles(db, stand_in)
        # The common failure of temporary access is that it is granted once and
        # never reviewed. Dates mean nobody has to remember.
        assert UserRole.LEGAL not in held

    def test_revoking_ends_it_immediately(self, db, lawyer, stand_in, clean):
        d = _grant(db, lawyer, stand_in)
        assert UserRole.LEGAL in delegation.effective_roles(db, stand_in)[0]

        d.revoked_at = utcnow()
        db.commit()
        assert UserRole.LEGAL not in delegation.effective_roles(db, stand_in)[0]

    def test_cover_for_a_closed_account_is_not_authority(self, db, lawyer, stand_in, clean):
        _grant(db, lawyer, stand_in)
        lawyer.is_active = False
        db.commit()
        try:
            held, _ = delegation.effective_roles(db, stand_in)
            # Closing the account was almost certainly the moment the cover
            # should have ended; a dangling grant is not a decision anybody made.
            assert UserRole.LEGAL not in held
        finally:
            lawyer.is_active = True
            db.commit()


class TestTheEndpoints:
    @pytest.fixture
    def as_lawyer(self, client, lawyer):
        r = client.post("/api/auth/login",
                        json={"email": "deleg-legal@example.com", "password": "z" * 12})
        client.cookies.clear()
        return {"Authorization": f"Bearer {r.json()['token']}"}

    def test_somebody_cannot_cover_themselves(self, client, as_lawyer, lawyer, clean):
        today = date.today()
        r = client.post("/api/delegations", headers=as_lawyer, json={
            "delegate_id": lawyer.id,
            "starts_on": today.isoformat(),
            "ends_on": (today + timedelta(days=3)).isoformat()})
        assert r.status_code == 400

    def test_cover_cannot_end_before_it_starts(self, client, as_lawyer, stand_in, clean):
        today = date.today()
        r = client.post("/api/delegations", headers=as_lawyer, json={
            "delegate_id": stand_in.id,
            "starts_on": (today + timedelta(days=5)).isoformat(),
            "ends_on": today.isoformat()})
        assert r.status_code == 400

    def test_two_people_cannot_cover_the_same_days(self, client, as_lawyer, stand_in, db, clean):
        today = date.today()
        body = {"delegate_id": stand_in.id, "starts_on": today.isoformat(),
                "ends_on": (today + timedelta(days=5)).isoformat()}
        assert client.post("/api/delegations", headers=as_lawyer, json=body).status_code == 200

        other = _user(db, "deleg-cover2@example.com", UserRole.AUTHOR)
        clash = client.post("/api/delegations", headers=as_lawyer, json={
            **body, "delegate_id": other.id})
        # Almost always a mistake made twice rather than a decision made once.
        assert clash.status_code == 409
        assert "already covers" in clash.json()["detail"]

    def test_you_cannot_arrange_cover_out_of_somebody_elses_authority(
            self, client, as_lawyer, stand_in, db, clean):
        victim = _user(db, "deleg-victim@example.com", UserRole.APPROVER)
        today = date.today()
        r = client.post("/api/delegations", headers=as_lawyer, json={
            "delegator_id": victim.id, "delegate_id": stand_in.id,
            "starts_on": today.isoformat(), "ends_on": (today + timedelta(days=2)).isoformat()})
        assert r.status_code == 403

    def test_the_stand_in_can_see_that_they_are_covering(self, client, db, lawyer,
                                                         stand_in, as_lawyer, clean):
        today = date.today()
        client.post("/api/delegations", headers=as_lawyer, json={
            "delegate_id": stand_in.id, "starts_on": today.isoformat(),
            "ends_on": (today + timedelta(days=4)).isoformat()})

        r = client.post("/api/auth/login",
                        json={"email": "deleg-cover@example.com", "password": "z" * 12})
        client.cookies.clear()
        headers = {"Authorization": f"Bearer {r.json()['token']}"}
        rows = client.get("/api/delegations", headers=headers).json()["delegations"]
        # Being made a stand-in without being told is exactly the case that
        # needs surfacing.
        assert [d for d in rows if d["delegate_id"] == stand_in.id and d["active"]]

    def test_revoking_keeps_the_record(self, client, as_lawyer, stand_in, db, clean):
        today = date.today()
        created = client.post("/api/delegations", headers=as_lawyer, json={
            "delegate_id": stand_in.id, "starts_on": today.isoformat(),
            "ends_on": (today + timedelta(days=4)).isoformat()}).json()

        r = client.delete(f"/api/delegations/{created['id']}", headers=as_lawyer)
        assert r.status_code == 200
        assert r.json()["revoked"] is True
        # The decisions taken under it are explained by it; deleting the row
        # leaves an audit trail saying somebody approved with no role to.
        assert db.get(ApprovalDelegation, created["id"]) is not None


class TestDecidingUnderDelegation:
    def test_a_stand_in_can_decide_and_it_is_recorded(self, client, db, lawyer, stand_in, clean):
        set_setting(db, "approval_policy", LEGAL_ONLY)
        db.commit()
        draft = ContractDraft(title="Delegated approval", contract_type="MSA", origin="scratch")
        db.add(draft)
        db.commit()
        appr = Approval(draft_id=draft.id, gate="legal", status=ApprovalStatus.PENDING)
        db.add(appr)
        db.commit()
        _grant(db, lawyer, stand_in)

        r = client.post("/api/auth/login",
                        json={"email": "deleg-cover@example.com", "password": "z" * 12})
        client.cookies.clear()
        headers = {"Authorization": f"Bearer {r.json()['token']}"}

        decided = client.post(f"/api/esign/approvals/{appr.id}/decide",
                              headers=headers, json={"status": "APPROVED"})
        try:
            assert decided.status_code == 200, decided.text
            db.refresh(appr)
            assert appr.status == ApprovalStatus.APPROVED
            assert appr.approver_id == stand_in.id
            assert appr.decided_on_behalf_of_id == lawyer.id, \
                "the decision does not say on whose authority it was taken"
        finally:
            set_setting(db, "approval_policy", "")
            db.query(Approval).filter(Approval.draft_id == draft.id).delete(
                synchronize_session=False)
            db.delete(draft)
            db.commit()
