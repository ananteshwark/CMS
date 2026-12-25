"""Separation of duties on approvals.

The endpoint checked the approver's role and the stage order and never
authorship, and an administrator was permitted on every gate — so one person
could raise a contract and clear it alone, and the approval recorded nothing
anybody could audit.

These tests are mostly about the three ways that fix goes wrong: a rule enforced
in one of two decision paths, a rule that exempts the person it exists for, and
a rule so wide it stops reviewers commenting.
"""
from datetime import date, timedelta

import pytest

from app.auth import hash_password
from app.database import SessionLocal
from app.models import (
    Approval, ApprovalDelegation, ApprovalStatus, ApprovalToken, AuditLog,
    ContractDraft, User, UserRole,
)
from app.services import approval_rules
from app.services.settings_store import set_setting


LEGAL_ONLY = """[
  {"key": "legal", "name": "Legal review", "approver_role": "LEGAL",
   "order": 1, "condition": {"type": "always"}}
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
                 hashed_password=hash_password("s" * 12))
        db.add(u)
        db.commit()
    u.role = role
    u.is_active = True
    u.deleted_at = None
    db.commit()
    return u


def _headers(client, email):
    r = client.post("/api/auth/login", json={"email": email, "password": "s" * 12})
    client.cookies.clear()
    return {"Authorization": f"Bearer {r.json()['token']}"}


@pytest.fixture
def lawyer(db):
    """Holds LEGAL *and* is the one who raises the draft, in every test here.

    That is the case the rule exists for: the small team where the person who
    writes the contract is also the person qualified to approve it.
    """
    return _user(db, "sep-lawyer@example.com", UserRole.LEGAL)


@pytest.fixture
def other_lawyer(db):
    return _user(db, "sep-lawyer2@example.com", UserRole.LEGAL)


@pytest.fixture
def policy(db):
    set_setting(db, "approval_policy", LEGAL_ONLY)
    db.commit()
    yield
    set_setting(db, "approval_policy", "")
    set_setting(db, "approval_separation", "off")
    db.commit()


@pytest.fixture
def mode(db, policy):
    def _set(value):
        set_setting(db, "approval_separation", value)
        db.commit()
    return _set


@pytest.fixture
def draft(db, lawyer):
    d = ContractDraft(title="Separation probe", contract_type="MSA", origin="scratch",
                      created_by_id=lawyer.id)
    db.add(d)
    db.commit()
    yield d
    for model in (Approval, ApprovalToken):
        db.query(model).filter(model.draft_id == d.id).delete(synchronize_session=False)
    db.query(AuditLog).filter(AuditLog.entity_type == "contract_draft",
                              AuditLog.entity_id == d.id).delete(synchronize_session=False)
    db.delete(d)
    db.commit()


def _gate(db, draft):
    a = Approval(draft_id=draft.id, gate="legal", status=ApprovalStatus.PENDING)
    db.add(a)
    db.commit()
    return a


def _decide(client, headers, approval_id, status="APPROVED"):
    return client.post(f"/api/esign/approvals/{approval_id}/decide",
                       headers=headers, json={"status": status})


class TestTheDefaultDoesNotChangeBehaviour:
    def test_off_lets_the_author_decide(self, client, db, lawyer, draft, mode):
        mode("off")
        appr = _gate(db, draft)
        r = _decide(client, _headers(client, lawyer.email), appr.id)
        # An upgrade must not stop work in a running system. Turning the rule on
        # can strand drafts nobody present may clear, and that is the
        # organisation's decision to take, not a release's.
        assert r.status_code == 200, r.text

    def test_an_unrecognised_setting_reads_as_off(self, db, draft, mode):
        mode("Author; DROP TABLE")
        assert approval_rules.separation_mode(db) == "off"
        assert approval_rules.disqualified(db, draft) == set()


class TestTheAuthorCannotDecide:
    def test_the_person_who_raised_it_is_refused(self, client, db, lawyer, draft, mode):
        mode("author")
        appr = _gate(db, draft)
        r = _decide(client, _headers(client, lawyer.email), appr.id)
        assert r.status_code == 409, r.text
        db.refresh(appr)
        assert appr.status == ApprovalStatus.PENDING, "the refusal did not actually stop it"

    def test_the_refusal_says_who_can(self, client, db, lawyer, other_lawyer, draft, mode):
        mode("author")
        appr = _gate(db, draft)
        detail = _decide(client, _headers(client, lawyer.email), appr.id).json()["detail"]
        # A refusal that only says no leaves the author guessing who to chase.
        assert other_lawyer.name in detail

    def test_it_only_blocks_rejecting_too(self, client, db, lawyer, draft, mode):
        mode("author")
        appr = _gate(db, draft)
        # Rejecting your own contract is rarer and less obviously harmful, but
        # it is the same authority; letting it through would make the rule
        # something an author could route around by rejecting and re-raising.
        assert _decide(client, _headers(client, lawyer.email), appr.id, "REJECTED").status_code == 409

    def test_somebody_else_with_the_role_still_can(self, client, db, other_lawyer, draft, mode):
        mode("author")
        appr = _gate(db, draft)
        r = _decide(client, _headers(client, other_lawyer.email), appr.id)
        assert r.status_code == 200, r.text
        db.refresh(appr)
        assert appr.status == ApprovalStatus.APPROVED

    def test_an_administrator_is_not_exempt(self, client, db, draft, mode):
        """The case the rule exists for, not an edge of it.

        Exempting administrators would leave the rule true of everybody except
        the one person most able to raise and clear a contract alone.
        """
        admin = _user(db, "sep-admin@example.com", UserRole.ADMIN)
        draft.created_by_id = admin.id
        db.commit()
        mode("author")
        appr = _gate(db, draft)
        assert _decide(client, _headers(client, admin.email), appr.id).status_code == 409

    def test_a_different_draft_is_unaffected(self, client, db, lawyer, draft, mode):
        mode("author")
        other = ContractDraft(title="Somebody else's", contract_type="MSA",
                              origin="scratch", created_by_id=None)
        db.add(other)
        db.commit()
        appr = Approval(draft_id=other.id, gate="legal", status=ApprovalStatus.PENDING)
        db.add(appr)
        db.commit()
        try:
            assert _decide(client, _headers(client, lawyer.email), appr.id).status_code == 200
        finally:
            db.query(Approval).filter(Approval.draft_id == other.id).delete(
                synchronize_session=False)
            db.delete(other)
            db.commit()


class TestStrictAlsoCatchesWhoeverShapedIt:
    def _shaped(self, db, draft, user, action):
        db.add(AuditLog(entity_type="contract_draft", entity_id=draft.id,
                        action=action, user_id=user.id))
        db.commit()

    def test_somebody_who_edited_it_is_caught(self, client, db, draft, other_lawyer, mode):
        mode("strict")
        self._shaped(db, draft, other_lawyer, "UPDATE")
        appr = _gate(db, draft)
        assert _decide(client, _headers(client, other_lawyer.email), appr.id).status_code == 409

    def test_author_mode_does_not_catch_them(self, client, db, draft, other_lawyer, mode):
        mode("author")
        self._shaped(db, draft, other_lawyer, "UPDATE")
        appr = _gate(db, draft)
        # The two modes have to actually differ, or the setting is decoration.
        assert _decide(client, _headers(client, other_lawyer.email), appr.id).status_code == 200

    def test_commenting_is_not_shaping(self, client, db, draft, other_lawyer, mode):
        mode("strict")
        self._shaped(db, draft, other_lawyer, "COMMENT")
        appr = _gate(db, draft)
        # If leaving a note on a clause disqualified somebody from approving,
        # approvers would stop leaving notes — a weaker document bought with a
        # cleaner-looking audit trail.
        assert _decide(client, _headers(client, other_lawyer.email), appr.id).status_code == 200, \
            "commenting on a draft cost somebody the right to approve it"

    def test_asking_for_the_approvals_is_shaping(self, db, draft, other_lawyer, mode):
        mode("strict")
        self._shaped(db, draft, other_lawyer, "REQUEST_APPROVALS")
        assert other_lawyer.id in approval_rules.disqualified(db, draft)


class TestTheEmailLinkIsNotAWayRound:
    """The one-tap link is a second decision path, and a rule enforced in one of
    two paths is a path somebody will find."""

    def _token(self, db, draft, user):
        from app.api.approval_action_api import issue_token
        tok = issue_token(db, draft.id, "legal", user)
        db.commit()
        return tok

    def test_the_author_cannot_decide_by_email_either(self, client, db, lawyer, draft, mode):
        mode("author")
        appr = _gate(db, draft)
        token = self._token(db, draft, lawyer)

        r = client.post(f"/api/approval-action/{token}/approve", json={})
        assert r.status_code == 409, r.text
        db.refresh(appr)
        assert appr.status == ApprovalStatus.PENDING

    def test_the_link_still_works_for_somebody_eligible(self, client, db, draft,
                                                        other_lawyer, mode):
        mode("author")
        appr = _gate(db, draft)
        token = self._token(db, draft, other_lawyer)

        r = client.post(f"/api/approval-action/{token}/approve", json={})
        assert r.status_code == 200, r.text
        db.refresh(appr)
        assert appr.status == ApprovalStatus.APPROVED

    def test_a_decision_by_email_writes_one_audit_row(self, client, db, draft,
                                                      other_lawyer, mode):
        mode("off")
        _gate(db, draft)
        token = self._token(db, draft, other_lawyer)
        client.post(f"/api/approval-action/{token}/approve", json={})

        rows = (db.query(AuditLog)
                .filter(AuditLog.entity_type == "contract_draft",
                        AuditLog.entity_id == draft.id,
                        AuditLog.action.like("%APPROV%")).all())
        # This path used to add an entry of its own on top of the shared one, so
        # an approval decided by email appeared twice and the two rows disagreed.
        assert len(rows) == 1, [r.action for r in rows]
        assert "email link" in (rows[0].new_value or "")


class TestTheDecisionSaysWhyTheyWereEligible:
    def test_the_role_holder_is_recorded_as_role(self, client, db, draft, other_lawyer, mode):
        mode("off")
        appr = _gate(db, draft)
        _decide(client, _headers(client, other_lawyer.email), appr.id)
        db.refresh(appr)
        assert appr.decided_basis == "role"
        assert appr.decided_on_behalf_of_id is None

    def test_an_administrator_waving_it_through_is_recorded_as_admin(
            self, client, db, draft, mode):
        admin = _user(db, "sep-admin2@example.com", UserRole.ADMIN)
        mode("off")
        appr = _gate(db, draft)
        _decide(client, _headers(client, admin.email), appr.id)
        db.refresh(appr)
        # Legal approving the Legal gate and an administrator overriding it are
        # two different events that used to be one indistinguishable row.
        assert appr.decided_basis == "admin", \
            "an admin override is indistinguishable from the role holder deciding"

    def test_a_stand_in_is_recorded_as_delegation(self, client, db, draft, lawyer, mode):
        cover = _user(db, "sep-cover@example.com", UserRole.AUTHOR)
        today = date.today()
        d = ApprovalDelegation(delegator_id=lawyer.id, delegate_id=cover.id,
                               starts_on=today, ends_on=today + timedelta(days=3))
        db.add(d)
        db.commit()
        mode("off")
        appr = _gate(db, draft)
        try:
            r = _decide(client, _headers(client, cover.email), appr.id)
            assert r.status_code == 200, r.text
            db.refresh(appr)
            assert appr.decided_basis == "delegation"
            assert appr.decided_on_behalf_of_id == lawyer.id
        finally:
            db.delete(d)
            db.commit()

    def test_the_basis_reaches_the_screen(self, client, admin_headers, db, draft,
                                          other_lawyer, mode):
        mode("off")
        appr = _gate(db, draft)
        _decide(client, _headers(client, other_lawyer.email), appr.id)

        state = client.get(f"/api/esign/drafts/{draft.id}/approvals",
                           headers=admin_headers).json()
        row = next(s for s in state["required"] if s["gate"] == "legal")
        assert row["decided_basis"] == "role"


class TestTheQueueAgrees:
    def test_a_draft_this_person_raised_is_not_offered_to_them(
            self, client, db, lawyer, draft, mode):
        mode("author")
        _gate(db, draft)
        rows = client.get("/api/dashboard/my-approvals",
                          headers=_headers(client, lawyer.email)).json()["rows"]
        # Offering a button that refuses is the same mistake as listing a stage
        # whose earlier band is still open.
        assert not [r for r in rows if r["draft_id"] == draft.id]

    def test_and_is_offered_to_somebody_who_can(self, client, db, other_lawyer, draft, mode):
        mode("author")
        _gate(db, draft)
        rows = client.get("/api/dashboard/my-approvals",
                          headers=_headers(client, other_lawyer.email)).json()["rows"]
        assert [r for r in rows if r["draft_id"] == draft.id]

    def test_with_the_rule_off_it_is_offered_to_the_author(
            self, client, db, lawyer, draft, mode):
        mode("off")
        _gate(db, draft)
        rows = client.get("/api/dashboard/my-approvals",
                          headers=_headers(client, lawyer.email)).json()["rows"]
        assert [r for r in rows if r["draft_id"] == draft.id]


class TestItStillRefusesTheThingsItAlreadyRefused:
    """The rewrite routed both paths through one function; these are the checks
    that function had to keep."""

    def test_the_wrong_role_is_still_403_not_409(self, client, db, draft, mode):
        viewer = _user(db, "sep-author@example.com", UserRole.AUTHOR)
        mode("off")
        appr = _gate(db, draft)
        r = _decide(client, _headers(client, viewer.email), appr.id)
        # 403 is about the person, 409 about this draft in particular. Collapsing
        # them would tell an author to go and find a colleague when the real
        # answer is that they are not an approver at all.
        assert r.status_code == 403, r.text

    def test_an_already_decided_approval_is_refused(self, client, db, draft,
                                                    other_lawyer, mode):
        mode("off")
        appr = _gate(db, draft)
        headers = _headers(client, other_lawyer.email)
        assert _decide(client, headers, appr.id).status_code == 200
        assert _decide(client, headers, appr.id).status_code == 409

    def test_a_later_stage_cannot_be_approved_first(self, client, db, draft, mode):
        set_setting(db, "approval_policy", """[
          {"key": "legal", "name": "Legal review", "approver_role": "LEGAL",
           "order": 1, "condition": {"type": "always"}},
          {"key": "finance", "name": "Finance", "approver_role": "APPROVER",
           "order": 2, "condition": {"type": "always"}}
        ]""")
        set_setting(db, "approval_separation", "off")
        db.commit()
        _gate(db, draft)
        finance = Approval(draft_id=draft.id, gate="finance", status=ApprovalStatus.PENDING)
        db.add(finance)
        db.commit()

        approver = _user(db, "sep-approver@example.com", UserRole.APPROVER)
        r = _decide(client, _headers(client, approver.email), finance.id)
        assert r.status_code == 409

    def test_deciding_the_last_gate_still_advances_the_draft(self, client, db, draft,
                                                            other_lawyer, mode):
        from app.models import DraftStatus
        mode("off")
        draft.status = DraftStatus.INTERNAL_REVIEW
        db.commit()
        appr = _gate(db, draft)
        assert _decide(client, _headers(client, other_lawyer.email), appr.id).status_code == 200
        db.refresh(draft)
        assert draft.status == DraftStatus.INTERNAL_APPROVED

    def test_deciding_a_gate_starts_the_next_one_clock(self, client, db, draft, mode):
        set_setting(db, "approval_policy", """[
          {"key": "legal", "name": "Legal review", "approver_role": "LEGAL",
           "order": 1, "condition": {"type": "always"}, "sla_days": 2},
          {"key": "finance", "name": "Finance", "approver_role": "APPROVER",
           "order": 2, "condition": {"type": "always"}, "sla_days": 4}
        ]""")
        set_setting(db, "approval_separation", "off")
        db.commit()
        legal = _gate(db, draft)
        finance = Approval(draft_id=draft.id, gate="finance", status=ApprovalStatus.PENDING)
        db.add(finance)
        db.commit()
        assert finance.activated_at is None

        lawyer2 = _user(db, "sep-lawyer2@example.com", UserRole.LEGAL)
        assert _decide(client, _headers(client, lawyer2.email), legal.id).status_code == 200
        db.refresh(finance)
        # The email path never did this; routing it through the shared function
        # is what fixed it, so it is worth a check that says so.
        assert finance.activated_at is not None
        assert (finance.due_at - finance.activated_at).days == 4
        db.refresh(legal)
        assert legal.decided_at is not None
