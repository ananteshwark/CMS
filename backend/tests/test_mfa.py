"""Multi-factor authentication (R3).

A stolen password previously yielded the entire contract portfolio in one
request — and with record-level access now in place, an administrator's
password yields it regardless of classification. This is the second factor.

Three things are worth testing beyond "a correct code works":

*The algorithm.* TOTP is implemented here rather than pulled in as a
dependency, so the RFC 6238 test vectors are the first thing below. They are
the reason writing it was safe: the specification ships with the answers.

*What a correct code does not buy.* A code stays valid for its whole 30-second
step, the challenge token must never work as a session, and the code-entry step
must be throttled — otherwise an attacker holding the password brute-forces six
digits at leisure.

*That losing a phone is survivable.* Recovery codes, used once each, and an
administrator reset. Without those the support routine becomes "turn MFA off",
which everyone learns, and which is then the easiest way in.
"""
import base64
import time

import pytest

from app.models import AuditLog, MfaRecoveryCode, User, UserRole
from app.services import totp


def _login(client, email, password):
    res = client.post("/api/auth/login", json={"email": email, "password": password})
    client.cookies.clear()
    return res


def _headers(client, email, password):
    res = _login(client, email, password)
    assert res.status_code == 200, res.text
    return {"Authorization": f"Bearer {res.json()['token']}"}


def _code(secret, offset=0):
    return totp.code_at(secret, totp.counter_at() + offset)


@pytest.fixture
def person(client):
    """A plain user with a password, MFA not yet set up."""
    from app.auth import hash_password
    from app.database import SessionLocal
    import uuid

    session = SessionLocal()
    email = f"mfa-{uuid.uuid4().hex[:8]}@example.com"
    u = User(email=email, name="MFA Tester", role=UserRole.VALIDATOR,
             hashed_password=hash_password("quillcaper7731"), is_active=True)
    session.add(u)
    session.commit()
    uid = u.id
    session.close()
    try:
        yield {"email": email, "password": "quillcaper7731", "id": uid}
    finally:
        session = SessionLocal()
        session.query(MfaRecoveryCode).filter(MfaRecoveryCode.user_id == uid).delete()
        # Audit rows reference the user. Postgres enforces that foreign key and
        # SQLite does not, so leaving them made the teardown pass locally and
        # fail in CI. Signing in and enrolling both write audit rows, so every
        # user this fixture creates has some by the time it is torn down.
        session.query(AuditLog).filter(AuditLog.user_id == uid).delete(
            synchronize_session=False)
        session.query(User).filter(User.id == uid).delete()
        session.commit()
        session.close()


@pytest.fixture
def enrolled(client, person):
    """The same user, through enrolment, with the secret and recovery codes."""
    headers = _headers(client, person["email"], person["password"])
    setup = client.post("/api/auth/mfa/setup", headers=headers).json()
    # Confirmed with the *previous* step's code (still inside the drift window),
    # so the current step is left unspent. Otherwise every test that signs in
    # afterwards is correctly refused as a replay of enrolment's own code — the
    # protection working, but not what those tests are measuring.
    confirmed = client.post("/api/auth/mfa/confirm", headers=headers,
                            json={"code": _code(setup["secret"], -1)})
    assert confirmed.status_code == 200, confirmed.text
    return {**person, "secret": setup["secret"],
            "recovery_codes": confirmed.json()["recovery_codes"],
            "headers": headers}


class TestTheAlgorithm:
    """RFC 6238 Appendix B. The seed is the RFC's own ASCII string."""

    SEED = base64.b32encode(b"12345678901234567890").decode()

    @pytest.mark.parametrize("when,expected", [
        (59, "287082"),
        (1111111109, "081804"),
        (1111111111, "050471"),
        (1234567890, "005924"),
        (2000000000, "279037"),
        (20000000000, "353130"),
    ])
    def test_rfc_6238_vectors(self, when, expected):
        assert totp.code_at(self.SEED, totp.counter_at(when)) == expected

    def test_a_secret_round_trips_through_an_authenticator_style_paste(self):
        """Apps show secrets unpadded, in groups, in either case; users retype
        them exactly as shown."""
        secret = totp.generate_secret()
        messy = " ".join(secret[i:i + 4] for i in range(0, len(secret), 4)).lower()
        assert totp.code_at(messy, 42) == totp.code_at(secret, 42)

    def test_the_provisioning_uri_carries_what_an_app_needs(self):
        uri = totp.provisioning_uri("ABCDEFGH", "person@example.com", "Contract MS")
        assert uri.startswith("otpauth://totp/")
        assert "secret=ABCDEFGH" in uri
        # The issuer appears twice by design: older apps read the label prefix,
        # newer ones the parameter, and an app that gets neither files the
        # account under a blank name.
        assert "issuer=Contract%20MS" in uri
        assert "Contract%20MS%3Aperson%40example.com" in uri

    def test_drift_accepts_a_slightly_wrong_clock(self):
        secret = totp.generate_secret()
        assert totp.verify(secret, _code(secret, -1)) is not None
        assert totp.verify(secret, _code(secret, +1)) is not None

    def test_drift_does_not_accept_a_very_wrong_one(self):
        secret = totp.generate_secret()
        assert totp.verify(secret, _code(secret, +5)) is None

    def test_a_wrong_code_is_rejected(self):
        secret = totp.generate_secret()
        wrong = "000000" if _code(secret) != "000000" else "111111"
        assert totp.verify(secret, wrong) is None

    @pytest.mark.parametrize("junk", ["", "12345", "1234567", "abcdef", None])
    def test_malformed_input_is_rejected_rather_than_raising(self, junk):
        assert totp.verify(totp.generate_secret(), junk) is None


class TestEnrolment:
    def test_setup_returns_a_secret_and_a_scannable_uri(self, client, person):
        headers = _headers(client, person["email"], person["password"])
        res = client.post("/api/auth/mfa/setup", headers=headers)
        assert res.status_code == 200
        body = res.json()
        assert body["secret"] and body["uri"].startswith("otpauth://")
        # Manual entry matters: a desktop authenticator cannot scan anything.
        assert body["manual_entry"] == body["secret"]

    def test_mfa_is_not_on_until_a_code_proves_the_app_has_it(self, client, person):
        """A closed tab is not an authentication event. Switching MFA on at
        setup would lock out anyone whose enrolment was interrupted."""
        headers = _headers(client, person["email"], person["password"])
        client.post("/api/auth/mfa/setup", headers=headers)
        assert client.get("/api/auth/mfa", headers=headers).json()["enabled"] is False
        # And the password alone still signs them in.
        assert _login(client, person["email"], person["password"]).json().get("token")

    def test_a_wrong_code_does_not_enable_it(self, client, person):
        headers = _headers(client, person["email"], person["password"])
        setup = client.post("/api/auth/mfa/setup", headers=headers).json()
        wrong = "000000" if _code(setup["secret"]) != "000000" else "111111"
        res = client.post("/api/auth/mfa/confirm", headers=headers, json={"code": wrong})
        assert res.status_code == 400
        assert client.get("/api/auth/mfa", headers=headers).json()["enabled"] is False

    def test_confirming_returns_recovery_codes_once(self, client, enrolled):
        assert len(enrolled["recovery_codes"]) == 10
        state = client.get("/api/auth/mfa", headers=enrolled["headers"]).json()
        assert state["enabled"] is True
        assert state["recovery_codes_remaining"] == 10

    def test_setup_again_while_enabled_is_refused(self, client, enrolled):
        """Otherwise a borrowed session silently re-points the second factor at
        the attacker's own phone."""
        res = client.post("/api/auth/mfa/setup", headers=enrolled["headers"])
        assert res.status_code == 400
        assert "already on" in res.json()["detail"]

    def test_restarting_an_abandoned_enrolment_issues_a_new_secret(self, client, person):
        """A secret nobody kept must not stay live — a code from an app the
        user already deleted would otherwise still work."""
        headers = _headers(client, person["email"], person["password"])
        first = client.post("/api/auth/mfa/setup", headers=headers).json()["secret"]
        second = client.post("/api/auth/mfa/setup", headers=headers).json()["secret"]
        assert first != second
        assert client.post("/api/auth/mfa/confirm", headers=headers,
                           json={"code": _code(first)}).status_code == 400


class TestSigningIn:
    def test_the_password_alone_no_longer_returns_a_session(self, client, enrolled):
        res = _login(client, enrolled["email"], enrolled["password"])
        assert res.status_code == 200
        body = res.json()
        assert body.get("mfa_required") is True
        assert "token" not in body
        assert body.get("challenge")

    def test_the_challenge_is_not_a_session(self, client, enrolled):
        """The whole mechanism rests on this. If a challenge token worked as a
        session, supplying the second factor would be optional."""
        challenge = _login(client, enrolled["email"], enrolled["password"]).json()["challenge"]
        res = client.get("/api/contracts", headers={"Authorization": f"Bearer {challenge}"})
        assert res.status_code == 401

    def test_the_code_completes_the_login(self, client, enrolled):
        challenge = _login(client, enrolled["email"], enrolled["password"]).json()["challenge"]
        res = client.post("/api/auth/mfa/verify",
                          json={"challenge": challenge, "code": _code(enrolled["secret"])})
        assert res.status_code == 200, res.text
        assert res.json()["token"]
        assert res.json()["used_recovery_code"] is False

    def test_a_wrong_code_does_not(self, client, enrolled):
        challenge = _login(client, enrolled["email"], enrolled["password"]).json()["challenge"]
        wrong = "000000" if _code(enrolled["secret"]) != "000000" else "111111"
        res = client.post("/api/auth/mfa/verify", json={"challenge": challenge, "code": wrong})
        assert res.status_code == 401

    def test_a_forged_challenge_is_refused(self, client, enrolled):
        res = client.post("/api/auth/mfa/verify",
                          json={"challenge": "not.a.token", "code": _code(enrolled["secret"])})
        assert res.status_code == 401

    def test_a_session_token_cannot_be_used_as_a_challenge(self, client, enrolled, admin_headers):
        """Both are JWTs signed with the same key; only the purpose claim
        separates them."""
        session_token = admin_headers["Authorization"].split()[1]
        res = client.post("/api/auth/mfa/verify",
                          json={"challenge": session_token, "code": _code(enrolled["secret"])})
        assert res.status_code == 401

    def test_a_used_code_cannot_be_replayed(self, client, enrolled):
        """A code is valid for its whole 30-second step, so one read over a
        shoulder is otherwise good for another half minute."""
        code = _code(enrolled["secret"])
        first = _login(client, enrolled["email"], enrolled["password"]).json()["challenge"]
        assert client.post("/api/auth/mfa/verify",
                           json={"challenge": first, "code": code}).status_code == 200
        second = _login(client, enrolled["email"], enrolled["password"]).json()["challenge"]
        res = client.post("/api/auth/mfa/verify", json={"challenge": second, "code": code})
        assert res.status_code == 401
        assert "already been used" in res.json()["detail"]

    def test_the_code_step_is_throttled(self, client, enrolled):
        """Without this, an attacker holding the password guesses six digits at
        the speed of the network."""
        wrong = "000000" if _code(enrolled["secret"]) != "000000" else "111111"
        codes = set()
        for _ in range(12):
            challenge = _login(client, enrolled["email"], enrolled["password"]).json().get("challenge")
            if not challenge:
                break
            codes.add(client.post("/api/auth/mfa/verify",
                                  json={"challenge": challenge, "code": wrong}).status_code)
            if 429 in codes:
                break
        assert 429 in codes, "repeated wrong codes were never throttled"


class TestLosingThePhone:
    def test_a_recovery_code_signs_in(self, client, enrolled):
        challenge = _login(client, enrolled["email"], enrolled["password"]).json()["challenge"]
        res = client.post("/api/auth/mfa/verify",
                          json={"challenge": challenge, "code": enrolled["recovery_codes"][0]})
        assert res.status_code == 200, res.text
        assert res.json()["used_recovery_code"] is True
        assert res.json()["recovery_codes_remaining"] == 9

    def test_a_recovery_code_works_only_once(self, client, enrolled):
        code = enrolled["recovery_codes"][0]
        for expected in (200, 401):
            challenge = _login(client, enrolled["email"], enrolled["password"]).json()["challenge"]
            res = client.post("/api/auth/mfa/verify", json={"challenge": challenge, "code": code})
            assert res.status_code == expected, res.text

    def test_recovery_codes_are_not_stored_in_the_clear(self, client, enrolled):
        """They are passwords. A database read must not yield working ones."""
        from app.database import SessionLocal
        session = SessionLocal()
        try:
            stored = {r.code_hash for r in session.query(MfaRecoveryCode)
                      .filter(MfaRecoveryCode.user_id == enrolled["id"]).all()}
            assert stored
            for plain in enrolled["recovery_codes"]:
                assert plain not in stored
                assert plain.replace("-", "") not in stored
                assert totp.hash_recovery_code(plain) in stored
        finally:
            session.close()

    def test_regenerating_replaces_the_whole_set(self, client, enrolled):
        fresh = client.post("/api/auth/mfa/recovery-codes", headers=enrolled["headers"],
                            json={"code": _code(enrolled["secret"])})
        assert fresh.status_code == 200, fresh.text
        new_codes = fresh.json()["recovery_codes"]
        assert set(new_codes).isdisjoint(enrolled["recovery_codes"])
        # The old ones stop working immediately.
        challenge = _login(client, enrolled["email"], enrolled["password"]).json()["challenge"]
        assert client.post("/api/auth/mfa/verify",
                           json={"challenge": challenge,
                                 "code": enrolled["recovery_codes"][0]}).status_code == 401

    def test_regenerating_needs_a_code(self, client, enrolled):
        """Otherwise a borrowed session mints itself a permanent way back in."""
        res = client.post("/api/auth/mfa/recovery-codes", headers=enrolled["headers"],
                          json={"code": "000000"})
        assert res.status_code == 400

    def test_an_admin_can_clear_a_lost_second_factor(self, client, enrolled, admin_headers):
        res = client.post(f"/api/auth/users/{enrolled['id']}/mfa-reset", headers=admin_headers)
        assert res.status_code == 200, res.text
        # And the password alone signs in again.
        assert _login(client, enrolled["email"], enrolled["password"]).json().get("token")

    def test_the_admin_reset_is_audited(self, client, enrolled, admin_headers):
        client.post(f"/api/auth/users/{enrolled['id']}/mfa-reset", headers=admin_headers)
        rows = client.get("/api/audit?entity_type=user", headers=admin_headers).json()
        entries = rows["items"] if isinstance(rows, dict) else rows
        assert any(e["action"] == "MFA_RESET" for e in entries)

    def test_an_admin_cannot_reset_their_own(self, client, admin_headers):
        """Self-service reset is the account-takeover path; it has to be
        somebody else's decision."""
        me = client.get("/api/auth/me", headers=admin_headers).json()
        res = client.post(f"/api/auth/users/{me['id']}/mfa-reset", headers=admin_headers)
        assert res.status_code == 400


class TestTurningItOff:
    def test_disabling_needs_both_factors(self, client, enrolled):
        wrong_pw = client.post("/api/auth/mfa/disable", headers=enrolled["headers"],
                               json={"password": "nope", "code": _code(enrolled["secret"])})
        assert wrong_pw.status_code == 401
        wrong_code = client.post("/api/auth/mfa/disable", headers=enrolled["headers"],
                                 json={"password": enrolled["password"], "code": "000000"})
        assert wrong_code.status_code == 400
        assert client.get("/api/auth/mfa", headers=enrolled["headers"]).json()["enabled"] is True

    def test_disabling_with_both_works(self, client, enrolled):
        res = client.post("/api/auth/mfa/disable", headers=enrolled["headers"],
                          json={"password": enrolled["password"],
                                "code": _code(enrolled["secret"])})
        assert res.status_code == 200, res.text
        assert client.get("/api/auth/mfa", headers=enrolled["headers"]).json()["enabled"] is False

    def test_disabling_discards_the_recovery_codes(self, client, enrolled):
        from app.database import SessionLocal
        client.post("/api/auth/mfa/disable", headers=enrolled["headers"],
                    json={"password": enrolled["password"], "code": _code(enrolled["secret"])})
        session = SessionLocal()
        try:
            assert session.query(MfaRecoveryCode).filter(
                MfaRecoveryCode.user_id == enrolled["id"]).count() == 0
        finally:
            session.close()


class TestThePolicy:
    def _set(self, value):
        from app.database import SessionLocal
        from app.services.settings_store import set_setting
        session = SessionLocal()
        set_setting(session, "mfa_required_roles", value)
        session.commit()
        session.close()

    def test_off_by_default_so_an_upgrade_locks_nobody_out(self, client, person):
        headers = _headers(client, person["email"], person["password"])
        assert client.get("/api/auth/mfa", headers=headers).json()["required"] is False

    def test_a_required_role_is_told_to_enrol_but_not_refused(self, client, person):
        """Refusing the login would lock out the whole organisation the moment
        an administrator set the policy."""
        try:
            self._set("VALIDATOR")
            res = _login(client, person["email"], person["password"])
            assert res.status_code == 200
            assert res.json()["token"]
            assert res.json()["mfa_enrolment_required"] is True
            headers = {"Authorization": f"Bearer {res.json()['token']}"}
            state = client.get("/api/auth/mfa", headers=headers).json()
            assert state["required"] is True and state["enrolment_pending"] is True
        finally:
            self._set("")

    def test_a_required_role_cannot_turn_it_off_again(self, client, enrolled):
        try:
            self._set("VALIDATOR")
            res = client.post("/api/auth/mfa/disable", headers=enrolled["headers"],
                              json={"password": enrolled["password"],
                                    "code": _code(enrolled["secret"])})
            assert res.status_code == 400
            assert "requires two-factor" in res.json()["detail"]
        finally:
            self._set("")

    def test_an_unknown_role_name_requires_nothing(self, client, person):
        try:
            self._set("NOT_A_ROLE")
            headers = _headers(client, person["email"], person["password"])
            assert client.get("/api/auth/mfa", headers=headers).json()["required"] is False
        finally:
            self._set("")


class TestStepUp:
    """A session is long-lived and slides, so by the time somebody exports the
    whole register the password may have been typed hours ago."""

    def test_the_export_asks_again(self, client, enrolled):
        challenge = _login(client, enrolled["email"], enrolled["password"]).json()["challenge"]
        token = client.post("/api/auth/mfa/verify",
                            json={"challenge": challenge,
                                  "code": _code(enrolled["secret"])}).json()["token"]
        headers = {"Authorization": f"Bearer {token}"}
        refused = client.get("/api/contracts/export?fmt=csv", headers=headers)
        assert refused.status_code == 401
        assert "authenticator" in refused.json()["detail"]

    def test_the_export_proceeds_with_a_code(self, client, enrolled):
        challenge = _login(client, enrolled["email"], enrolled["password"]).json()["challenge"]
        token = client.post("/api/auth/mfa/verify",
                            json={"challenge": challenge,
                                  "code": _code(enrolled["secret"])}).json()["token"]
        # A later step, so the counter has moved past the login's code.
        time.sleep(0)
        ok = client.get(f"/api/contracts/export?fmt=csv&mfa_code={_code(enrolled['secret'], 1)}",
                        headers={"Authorization": f"Bearer {token}"})
        assert ok.status_code == 200, ok.text

    def test_a_user_without_mfa_is_not_blocked(self, client, person):
        """This is a second lock on a door, not a reason to refuse somebody who
        never had a key. The role policy is what makes it bite."""
        headers = _headers(client, person["email"], person["password"])
        assert client.get("/api/contracts/export?fmt=csv", headers=headers).status_code == 200
