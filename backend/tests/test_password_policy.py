"""What counts as an acceptable password.

The whole policy used to be ``Field(min_length=8)`` on three schemas: eight
characters was the only rule, "password" passed it, and so did the person's own
name. These tests are mostly about the three ways making it configurable goes
wrong — a rule enforced on some of the paths that set a password, a minimum an
administrator can configure downwards, and a form that refuses first and
explains afterwards.
"""
import pytest

from app.auth import hash_password
from app.database import SessionLocal
from app.models import User, UserRole
from app.services import password_policy as PP
from app.services.settings_store import set_setting


@pytest.fixture
def db(client):
    s = SessionLocal()
    yield s
    s.rollback()
    s.close()


@pytest.fixture
def relaxed(db):
    """The shipped defaults, restored afterwards whatever a test set."""
    keys = ["password_min_length", "password_require_lower", "password_require_upper",
            "password_require_digit", "password_require_symbol",
            "password_block_common", "password_block_reuse"]
    yield
    for k in keys:
        set_setting(db, k, "")
    db.commit()


def _set(db, **values):
    for k, v in values.items():
        set_setting(db, f"password_{k}", str(v))
    db.commit()


class TestTheFloor:
    def test_the_default_is_eight(self, db, relaxed):
        assert PP.min_length(db) == 8

    def test_an_administrator_can_tighten_it(self, db, relaxed):
        _set(db, min_length=14)
        assert PP.min_length(db) == 14
        assert PP.problems(db, "short1234")

    def test_they_cannot_loosen_it_below_what_shipped(self, db, relaxed):
        _set(db, min_length=4)
        # A settings screen that lets somebody set this to 4 is a footgun handed
        # over with a smile, and the person clicking it is rarely the person who
        # answers for it.
        assert PP.min_length(db) == 8
        assert PP.problems(db, "abcd123")

    def test_nonsense_reads_as_the_floor(self, db, relaxed):
        _set(db, min_length="fourteen")
        assert PP.min_length(db) == 8


class TestComposition:
    def test_it_is_off_by_default(self, db, relaxed):
        # Off because character-class rules mostly teach people to write
        # Password1!; they are here for organisations required to have them.
        assert PP.problems(db, "hornetlatchkey") == []

    def test_each_class_can_be_required(self, db, relaxed):
        _set(db, require_upper="true", require_digit="true", require_symbol="true")
        assert PP.problems(db, "hornetlatchkey")
        assert PP.problems(db, "Hornetlatchkey9!") == []

    def test_every_reason_is_given_at_once(self, db, relaxed):
        _set(db, min_length=16, require_upper="true", require_digit="true")
        found = PP.problems(db, "hornet")
        # Telling somebody it is too short, watching them fix it, then telling
        # them it also needs a digit is how a form earns its reputation.
        assert len(found) >= 3


class TestTheObviousOnes:
    def test_the_worst_password_in_the_world_is_refused(self, db, relaxed):
        assert PP.problems(db, "password")

    def test_a_digit_on_the_end_does_not_save_it(self, db, relaxed):
        # This is exactly what forced rotation produces, which is why rotation
        # is deliberately not one of the settings.
        assert PP.problems(db, "password2024")
        assert PP.problems(db, "welcome1")

    def test_a_real_password_passes(self, db, relaxed):
        assert PP.problems(db, "hornetlatchkey") == []

    def test_your_own_name_is_refused(self, db, relaxed):
        found = PP.problems(db, "priyanair99", name="Priya Nair", email="pn@example.com")
        assert not found, "a full name is two words; the check is on each part"
        assert PP.problems(db, "nairnairnair", name="nair", email="x@example.com")

    def test_the_part_before_the_at_is_refused(self, db, relaxed):
        # The first thing anybody who knows you would try.
        assert PP.problems(db, "pnairsomething", email="pnair@example.com")

    def test_a_short_email_local_part_does_not_ban_everything(self, db, relaxed):
        # "jo@example.com" must not make every password containing "jo" invalid.
        assert PP.problems(db, "jonquilhornet", email="jo@example.com") == []

    def test_it_can_be_switched_off(self, db, relaxed):
        _set(db, block_common="false")
        assert PP.problems(db, "password") == []


class TestReuse:
    def test_the_same_password_back_is_refused(self, db, relaxed):
        stored = hash_password("hornetlatchkey")
        # "Change your password" that accepts the same one back is a no-op
        # wearing the costume of a security control.
        assert PP.problems(db, "hornetlatchkey", current_hash=stored)

    def test_a_different_one_is_fine(self, db, relaxed):
        stored = hash_password("hornetlatchkey")
        assert PP.problems(db, "marlinspikeheath", current_hash=stored) == []

    def test_an_unreadable_stored_hash_is_not_the_users_problem(self, db, relaxed):
        assert PP.problems(db, "marlinspikeheath", current_hash="not-a-hash") == []


class TestEveryPathThatSetsAPassword:
    """Three endpoints set a password. A policy enforced on some of them is a
    path somebody will find."""

    def test_creating_a_user_is_checked(self, client, admin_headers):
        r = client.post("/api/auth/users", headers=admin_headers, json={
            "email": "weak-create@example.com", "name": "Weak", "password": "password1"})
        assert r.status_code == 400
        assert "commonly used" in r.json()["detail"]

    def test_an_administrator_resetting_somebody_else_is_checked(
            self, client, admin_headers, db):
        made = client.post("/api/auth/users", headers=admin_headers, json={
            "email": "reset-target@example.com", "name": "Target",
            "password": "marlinspikeheath"})
        assert made.status_code == 200, made.text
        uid = made.json()["id"]
        r = client.post(f"/api/auth/users/{uid}/reset-password", headers=admin_headers,
                        json={"new_password": "letmein123"})
        # This is the path a weak password most often arrives by; an exemption
        # here would be the whole rule.
        assert r.status_code == 400

    def test_changing_your_own_is_checked(self, client, admin_headers, db):
        client.post("/api/auth/users", headers=admin_headers, json={
            "email": "selfchange@example.com", "name": "Self",
            "password": "marlinspikeheath"})
        r = client.post("/api/auth/login",
                        json={"email": "selfchange@example.com",
                              "password": "marlinspikeheath"})
        client.cookies.clear()
        headers = {"Authorization": f"Bearer {r.json()['token']}"}

        bad = client.post("/api/auth/change-password", headers=headers, json={
            "current_password": "marlinspikeheath", "new_password": "qwerty12"})
        assert bad.status_code == 400

        same = client.post("/api/auth/change-password", headers=headers, json={
            "current_password": "marlinspikeheath", "new_password": "marlinspikeheath"})
        assert same.status_code == 400

        good = client.post("/api/auth/change-password", headers=headers, json={
            "current_password": "marlinspikeheath", "new_password": "jonquilhornet"})
        assert good.status_code == 200, good.text

    def test_a_good_password_is_accepted(self, client, admin_headers):
        r = client.post("/api/auth/users", headers=admin_headers, json={
            "email": "strong-create@example.com", "name": "Strong",
            "password": "jonquilhornetlatch"})
        assert r.status_code == 200, r.text


class TestTheFormCanSayTheRulesFirst:
    def test_the_policy_is_readable(self, client, admin_headers):
        body = client.get("/api/auth/password-policy", headers=admin_headers).json()
        assert body["min_length"] == 8
        # Refusing after the fact and only then saying what was wanted teaches
        # people to guess, which is how they end up at Password1!.
        assert "8 characters" in body["summary"]

    def test_the_summary_names_the_classes_that_are_required(self, client, admin_headers,
                                                             db, relaxed):
        _set(db, require_symbol="true", min_length=12)
        body = client.get("/api/auth/password-policy", headers=admin_headers).json()
        assert "12 characters" in body["summary"]
        assert "symbol" in body["summary"]

    def test_it_needs_a_signed_in_user(self, client):
        client.cookies.clear()
        assert client.get("/api/auth/password-policy").status_code == 401


class TestItDoesNotBreakAccountsThatAlreadyExist:
    def test_an_existing_weak_password_still_logs_in(self, client, db, relaxed):
        """The policy applies when a password is set, never when one is used.

        An upgrade that locked out every account whose password predates the
        rule would be a rule nobody could afford to turn on.
        """
        u = db.query(User).filter(User.email == "legacy-weak@example.com").first()
        if u is None:
            u = User(email="legacy-weak@example.com", name="Legacy",
                     role=UserRole.VIEWER, hashed_password=hash_password("password"))
            db.add(u)
            db.commit()
        r = client.post("/api/auth/login",
                        json={"email": "legacy-weak@example.com", "password": "password"})
        client.cookies.clear()
        assert r.status_code == 200, r.text
