"""Writes on the public API: scopes and idempotency (R8).

The API could be read but not written, so an ERP could see the register and
nothing else. Opening it up is easy; opening it up safely is what these tests
are about, and two guarantees carry the feature.

*A token gains nothing retrospectively.* The write endpoints shipped after the
tokens did. If an absent scope list had read as "everything", the release that
added writes would have handed write access to every integration already in the
field — including the reporting token somebody issued two years ago and forgot.
So the tests below insist a scopeless token stays read-only.

*A retry does not act twice.* An integration whose request times out cannot tell
whether it arrived, so it retries. Without idempotency that is a second contract
request, or a milestone closed twice. The `Idempotency-Key` tests hold that line,
including the case that matters most: the same key with a *different* body is a
client bug and must be refused rather than quietly replayed.
"""
import uuid

import pytest

from app.models import (
    ApiToken,
    AuditLog,
    Contract,
    ContractMilestone,
    ContractNote,
    ContractRequest,
    ContractStatus,
    MilestoneStatus,
)
from app.services import api_scopes


@pytest.fixture
def session():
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
def contract(session, tag):
    """An ordinary open contract for a token to write against."""
    c = Contract(vendor_name_raw=f"Acme-{tag}", contract_type="MSA",
                 status=ContractStatus.VALIDATED, contract_value=100000, currency="INR",
                 contract_service=f"svc-{tag}")
    session.add(c)
    session.commit()
    sr = c.sr_no
    yield sr
    session.query(ContractNote).filter(ContractNote.contract_id == sr).delete()
    session.query(ContractMilestone).filter(ContractMilestone.contract_id == sr).delete()
    session.query(AuditLog).filter(AuditLog.entity_type == "contract",
                                   AuditLog.entity_id == sr).delete()
    session.query(Contract).filter(Contract.sr_no == sr).delete()
    session.commit()


@pytest.fixture
def issue(client, admin_headers, session):
    """Issue a token with the given scopes, and clean it up afterwards."""
    made = []

    def _issue(*scopes, name=None):
        body = {"name": name or f"tok-{uuid.uuid4().hex[:6]}"}
        if scopes:
            body["scopes"] = list(scopes)
        res = client.post("/api/api-tokens", headers=admin_headers, json=body)
        assert res.status_code in (200, 201), res.text
        row = res.json()
        made.append(row["id"])
        return {"X-API-Key": row["token"]}, row

    yield _issue

    for token_id in made:
        from app.models import ApiIdempotencyKey
        session.query(ApiIdempotencyKey).filter(
            ApiIdempotencyKey.token_id == token_id).delete()
        session.query(AuditLog).filter(AuditLog.entity_type == "api_token",
                                       AuditLog.entity_id == token_id).delete()
        session.query(ApiToken).filter(ApiToken.id == token_id).delete()
        session.commit()


def _requests_named(session, title):
    return session.query(ContractRequest).filter(ContractRequest.title == title).all()


# ---------------------------------------------------------------------------
# Scopes
# ---------------------------------------------------------------------------

class TestScopesDefaultToRead:
    """The question this feature had to get right on day one."""

    def test_a_token_issued_before_scopes_existed_cannot_write(self, session, tag):
        """`scopes` is NULL on every token that predates the column.

        Reading NULL as "no restriction recorded, so allow everything" is the
        natural database reading and the wrong one: it would grant write to
        every integration in the field the moment the endpoints shipped.
        """
        legacy = ApiToken(name=f"legacy-{tag}", prefix="cms_x", token_hash=f"h{tag}",
                          scopes=None)
        assert api_scopes.scopes_of(legacy) == {api_scopes.READ}

    def test_an_empty_scope_list_is_read_not_everything(self, tag):
        empty = ApiToken(name=f"empty-{tag}", prefix="cms_x", token_hash=f"h{tag}", scopes=[])
        assert api_scopes.scopes_of(empty) == {api_scopes.READ}

    def test_a_scope_the_api_does_not_know_is_ignored(self, tag):
        """A typo must narrow, never widen."""
        odd = ApiToken(name=f"odd-{tag}", prefix="cms_x", token_hash=f"h{tag}",
                       scopes=["write:everything", "admin", "write:notes"])
        assert api_scopes.scopes_of(odd) == {api_scopes.WRITE_NOTES}

    def test_clean_scopes_always_keeps_read(self):
        """A write-but-not-read token is a shape no caller expects."""
        assert api_scopes.READ in api_scopes.clean_scopes(["write:notes"])
        assert api_scopes.clean_scopes(None) == [api_scopes.READ]
        assert api_scopes.clean_scopes("write:notes") == [api_scopes.READ]

    def test_clean_scopes_drops_the_unrecognised(self):
        assert api_scopes.clean_scopes(["write:notes", "root", ""]) == [
            "read", "write:notes"]


class TestScopeEnforcementOverHttp:
    def test_a_read_only_token_is_refused_every_write(self, client, issue, contract, tag):
        key, _ = issue()   # no scopes asked for → read only

        assert client.get("/api/v1/contracts", headers=key).status_code == 200

        refusals = [
            client.post("/api/v1/contract-requests", headers=key,
                        json={"title": f"req-{tag}"}),
            client.post(f"/api/v1/contracts/{contract}/notes", headers=key,
                        json={"body": "hello"}),
            client.patch("/api/v1/obligations/1", headers=key, json={"status": "DONE"}),
        ]
        assert [r.status_code for r in refusals] == [403, 403, 403]

    def test_the_refusal_names_the_missing_scope(self, client, issue, contract):
        """An integrator reading the error should know what to ask for."""
        key, _ = issue()
        res = client.post(f"/api/v1/contracts/{contract}/notes", headers=key,
                          json={"body": "hi"})
        assert res.status_code == 403
        assert "write:notes" in res.json()["detail"]

    def test_one_write_scope_does_not_imply_another(self, client, issue, contract, tag):
        key, _ = issue(api_scopes.WRITE_REQUESTS)
        assert client.post("/api/v1/contract-requests", headers=key,
                           json={"title": f"req-{tag}"}).status_code == 201
        assert client.post(f"/api/v1/contracts/{contract}/notes", headers=key,
                           json={"body": "hi"}).status_code == 403

    def test_a_token_can_report_what_it_holds(self, client, issue):
        """So a refused integrator can find out why without asking an admin."""
        key, _ = issue(api_scopes.WRITE_NOTES)
        body = client.get("/api/v1/scopes", headers=key).json()
        assert set(body["scopes"]) == {"read", "write:notes"}
        held = {row["scope"]: row["held"] for row in body["available"]}
        assert held["write:notes"] is True and held["write:requests"] is False
        assert all(row["description"] for row in body["available"])

    def test_a_revoked_token_cannot_write(self, client, admin_headers, issue, contract):
        key, row = issue(api_scopes.WRITE_NOTES)
        client.post(f"/api/api-tokens/{row['id']}/revoke", headers=admin_headers)
        assert client.post(f"/api/v1/contracts/{contract}/notes", headers=key,
                           json={"body": "after revoke"}).status_code == 401

    def test_an_expired_token_cannot_write(self, client, admin_headers, contract, session):
        made = client.post("/api/api-tokens", headers=admin_headers,
                           json={"name": f"exp-{uuid.uuid4().hex[:6]}",
                                 "scopes": ["write:notes"], "expires_on": "2020-01-01"}).json()
        try:
            res = client.post(f"/api/v1/contracts/{contract}/notes",
                              headers={"X-API-Key": made["token"]}, json={"body": "late"})
            assert res.status_code == 401
        finally:
            client.delete(f"/api/api-tokens/{made['id']}", headers=admin_headers)


class TestAdminGrantsScopes:
    def test_scopes_asked_for_at_creation_are_granted(self, client, issue):
        _, row = issue(api_scopes.WRITE_OBLIGATIONS)
        assert set(row["scopes"]) == {"read", "write:obligations"}

    def test_an_unknown_scope_is_not_stored(self, client, issue):
        _, row = issue("write:anything")
        assert row["scopes"] == ["read"]

    def test_an_admin_can_widen_an_existing_token(self, client, admin_headers, issue,
                                                  contract, tag):
        key, row = issue()
        assert client.post(f"/api/v1/contracts/{contract}/notes", headers=key,
                           json={"body": "before"}).status_code == 403
        changed = client.put(f"/api/api-tokens/{row['id']}/scopes", headers=admin_headers,
                             json={"scopes": ["write:notes"]})
        assert changed.status_code == 200
        assert set(changed.json()["scopes"]) == {"read", "write:notes"}
        assert client.post(f"/api/v1/contracts/{contract}/notes", headers=key,
                           json={"body": f"after-{tag}"}).status_code == 201

    def test_an_admin_can_narrow_an_existing_token(self, client, admin_headers, issue,
                                                   contract):
        key, row = issue(api_scopes.WRITE_NOTES)
        client.put(f"/api/api-tokens/{row['id']}/scopes", headers=admin_headers,
                   json={"scopes": []})
        assert client.post(f"/api/v1/contracts/{contract}/notes", headers=key,
                           json={"body": "narrowed"}).status_code == 403

    def test_changing_scopes_is_recorded_with_what_it_was(self, client, admin_headers,
                                                          issue, session):
        """"Who gave the reporting token write access" has to be answerable."""
        _, row = issue()
        client.put(f"/api/api-tokens/{row['id']}/scopes", headers=admin_headers,
                   json={"scopes": ["write:requests"]})
        entry = (
            session.query(AuditLog)
            .filter(AuditLog.entity_type == "api_token", AuditLog.entity_id == row["id"],
                    AuditLog.action == "SCOPES")
            .one()
        )
        assert entry.old_value == "read"
        assert "write:requests" in entry.new_value
        assert entry.user_id is not None

    def test_a_non_admin_cannot_change_scopes(self, client, issue, session, tag):
        """Granting an integration write access is an administrator's decision."""
        from app.auth import hash_password
        from app.models import User, UserRole

        email = f"viewer-{tag}@example.com"
        session.add(User(email=email, name="Scope Viewer",
                         hashed_password=hash_password("viewerpass123"),
                         role=UserRole.VIEWER))
        session.commit()
        try:
            login = client.post("/api/auth/login",
                                json={"email": email, "password": "viewerpass123"})
            client.cookies.clear()
            headers = {"Authorization": f"Bearer {login.json()['token']}"}
            _, row = issue()
            res = client.put(f"/api/api-tokens/{row['id']}/scopes", headers=headers,
                             json={"scopes": ["write:requests"]})
            assert res.status_code in (401, 403)
        finally:
            user = session.query(User).filter(User.email == email).first()
            session.query(AuditLog).filter(AuditLog.user_id == user.id).delete()
            session.delete(user)
            session.commit()

    def test_the_admin_screen_reads_the_scope_list_from_the_api(self, client, admin_headers):
        """So a scope added to the API cannot go missing from the form."""
        rows = client.get("/api/api-tokens/scopes", headers=admin_headers).json()
        assert {r["scope"] for r in rows} == set(api_scopes.ALL_SCOPES)
        assert all(r["description"] for r in rows)
        assert [r["scope"] for r in rows if r["always"]] == ["read"]


# ---------------------------------------------------------------------------
# Idempotency
# ---------------------------------------------------------------------------

class TestRetriesDoNotActTwice:
    def test_the_same_key_and_body_creates_one_request(self, client, issue, session, tag):
        key, _ = issue(api_scopes.WRITE_REQUESTS)
        body = {"title": f"once-{tag}", "counterparty_name": "Acme"}
        head = {**key, "Idempotency-Key": f"k-{tag}"}

        first = client.post("/api/v1/contract-requests", headers=head, json=body)
        second = client.post("/api/v1/contract-requests", headers=head, json=body)

        assert first.status_code == 201
        assert second.json() == first.json()
        rows = _requests_named(session, f"once-{tag}")
        assert len(rows) == 1
        session.query(ContractRequest).filter(ContractRequest.title == f"once-{tag}").delete()
        session.commit()

    def test_the_same_key_with_a_different_body_is_refused(self, client, issue, session, tag):
        """A key reused across two different writes is a client bug.

        Replaying the first response would hide it *and* silently drop the
        second write, so the caller would believe both had happened.
        """
        key, _ = issue(api_scopes.WRITE_REQUESTS)
        head = {**key, "Idempotency-Key": f"dup-{tag}"}
        client.post("/api/v1/contract-requests", headers=head, json={"title": f"a-{tag}"})
        clash = client.post("/api/v1/contract-requests", headers=head,
                            json={"title": f"b-{tag}"})
        assert clash.status_code == 409
        assert _requests_named(session, f"b-{tag}") == []
        session.query(ContractRequest).filter(ContractRequest.title == f"a-{tag}").delete()
        session.commit()

    def test_the_fingerprint_ignores_key_order_but_not_values(self):
        """The retry check compares a hash of the body, so what goes into that
        hash decides whether a genuine retry is recognised.

        Order must not matter — two client libraries serialise the same dict
        differently, and treating that as a different request would act twice,
        which is the whole failure this exists to prevent. Values must matter,
        or a key reused for a different write would be replayed instead of
        refused.
        """
        assert api_scopes.body_hash({"a": 1, "b": 2}) == api_scopes.body_hash({"b": 2, "a": 1})
        assert api_scopes.body_hash({"a": 1}) != api_scopes.body_hash({"a": 2})

    def test_a_reordered_body_still_counts_as_the_same_request(self, client, issue,
                                                               session, tag):
        """The same thing over HTTP. Belt and braces: the request model already
        normalises field order before the body is fingerprinted, so this holds
        even without the sorted-key hash above."""
        key, _ = issue(api_scopes.WRITE_REQUESTS)
        head = {**key, "Idempotency-Key": f"order-{tag}"}
        client.post("/api/v1/contract-requests", headers=head,
                    json={"title": f"ord-{tag}", "currency": "INR", "priority": "high"})
        again = client.post("/api/v1/contract-requests", headers=head,
                            json={"priority": "high", "title": f"ord-{tag}", "currency": "INR"})
        assert again.status_code == 201
        assert len(_requests_named(session, f"ord-{tag}")) == 1
        session.query(ContractRequest).filter(ContractRequest.title == f"ord-{tag}").delete()
        session.commit()

    def test_a_different_key_is_a_different_write(self, client, issue, session, tag):
        key, _ = issue(api_scopes.WRITE_REQUESTS)
        body = {"title": f"twice-{tag}"}
        client.post("/api/v1/contract-requests", json=body,
                    headers={**key, "Idempotency-Key": f"k1-{tag}"})
        client.post("/api/v1/contract-requests", json=body,
                    headers={**key, "Idempotency-Key": f"k2-{tag}"})
        assert len(_requests_named(session, f"twice-{tag}")) == 2
        session.query(ContractRequest).filter(ContractRequest.title == f"twice-{tag}").delete()
        session.commit()

    def test_without_a_key_every_call_acts(self, client, issue, session, tag):
        """Idempotency is opt-in: a caller that sends no key gets no protection,
        and should not be led to believe otherwise."""
        key, _ = issue(api_scopes.WRITE_REQUESTS)
        body = {"title": f"nokey-{tag}"}
        client.post("/api/v1/contract-requests", headers=key, json=body)
        client.post("/api/v1/contract-requests", headers=key, json=body)
        assert len(_requests_named(session, f"nokey-{tag}")) == 2
        session.query(ContractRequest).filter(ContractRequest.title == f"nokey-{tag}").delete()
        session.commit()

    def test_a_key_belongs_to_the_token_that_used_it(self, client, issue, session, tag):
        """Two integrations both counting from 1 must not replay each other's
        responses."""
        first_key, _ = issue(api_scopes.WRITE_REQUESTS)
        second_key, _ = issue(api_scopes.WRITE_REQUESTS)
        shared = f"shared-{tag}"
        client.post("/api/v1/contract-requests", json={"title": f"sys-a-{tag}"},
                    headers={**first_key, "Idempotency-Key": shared})
        other = client.post("/api/v1/contract-requests", json={"title": f"sys-b-{tag}"},
                            headers={**second_key, "Idempotency-Key": shared})
        assert other.status_code == 201
        assert len(_requests_named(session, f"sys-b-{tag}")) == 1
        for title in (f"sys-a-{tag}", f"sys-b-{tag}"):
            session.query(ContractRequest).filter(ContractRequest.title == title).delete()
        session.commit()

    def test_the_same_key_on_a_different_endpoint_is_refused(self, client, issue,
                                                             contract, tag):
        key, _ = issue(api_scopes.WRITE_REQUESTS, api_scopes.WRITE_NOTES)
        head = {**key, "Idempotency-Key": f"cross-{tag}"}
        client.post("/api/v1/contract-requests", headers=head, json={"title": f"x-{tag}"})
        res = client.post(f"/api/v1/contracts/{contract}/notes", headers=head,
                          json={"body": "different endpoint"})
        assert res.status_code == 409

    def test_a_refused_write_reserves_nothing(self, client, issue, session, tag):
        """A 400 is not a completed request, so the key must stay free for the
        corrected retry."""
        key, _ = issue(api_scopes.WRITE_REQUESTS)
        head = {**key, "Idempotency-Key": f"retry-{tag}"}
        bad = client.post("/api/v1/contract-requests", headers=head, json={"title": "   "})
        assert bad.status_code == 400
        good = client.post("/api/v1/contract-requests", headers=head,
                           json={"title": f"fixed-{tag}"})
        assert good.status_code == 201
        session.query(ContractRequest).filter(ContractRequest.title == f"fixed-{tag}").delete()
        session.commit()

    def test_an_obligation_is_not_closed_twice(self, client, issue, session, contract, tag):
        key, _ = issue(api_scopes.WRITE_OBLIGATIONS)
        m = ContractMilestone(contract_id=contract, title=f"duty-{tag}",
                              status=MilestoneStatus.PENDING)
        session.add(m)
        session.commit()
        head = {**key, "Idempotency-Key": f"close-{tag}"}
        first = client.patch(f"/api/v1/obligations/{m.id}", headers=head,
                             json={"status": "DONE", "note": "closed by ERP"})
        second = client.patch(f"/api/v1/obligations/{m.id}", headers=head,
                              json={"status": "DONE", "note": "closed by ERP"})
        assert first.status_code == 200 and second.json() == first.json()
        session.expire_all()
        row = session.get(ContractMilestone, m.id)
        # The note is the tell: appended twice would mean the body ran twice.
        assert (row.description or "").count("closed by ERP") == 1


# ---------------------------------------------------------------------------
# What the writes actually do
# ---------------------------------------------------------------------------

class TestWriteBehaviour:
    def test_a_request_lands_in_the_intake_queue(self, client, issue, admin_headers,
                                                 session, tag):
        """The point of the endpoint: a purchasing system raises a request and a
        person sees it where they already triage."""
        key, _ = issue(api_scopes.WRITE_REQUESTS)
        made = client.post("/api/v1/contract-requests", headers=key, json={
            "title": f"intake-{tag}", "counterparty_name": "Acme", "contract_type": "NDA",
            "estimated_value": 5000, "currency": "USD", "priority": "high",
        })
        assert made.status_code == 201
        try:
            row = session.get(ContractRequest, made.json()["id"])
            assert row.title == f"intake-{tag}" and row.priority == "high"
            assert row.requested_by_id is None
            queue = client.get("/api/requests", headers=admin_headers)
            assert queue.status_code == 200
            assert f"intake-{tag}" in {r["title"] for r in queue.json()["requests"]}
        finally:
            session.query(ContractRequest).filter(
                ContractRequest.id == made.json()["id"]).delete()
            session.commit()

    def test_an_unreasonable_priority_falls_back_rather_than_failing(self, client, issue,
                                                                     session, tag):
        key, _ = issue(api_scopes.WRITE_REQUESTS)
        made = client.post("/api/v1/contract-requests", headers=key,
                           json={"title": f"pri-{tag}", "priority": "URGENT!!"})
        assert made.status_code == 201
        assert session.get(ContractRequest, made.json()["id"]).priority == "normal"
        session.query(ContractRequest).filter(
            ContractRequest.id == made.json()["id"]).delete()
        session.commit()

    def test_closing_an_obligation_records_when(self, client, issue, session, contract, tag):
        """Every report reads completed_at, so an obligation closed through the
        API has to look like one closed on the screen."""
        key, _ = issue(api_scopes.WRITE_OBLIGATIONS)
        m = ContractMilestone(contract_id=contract, title=f"report-{tag}",
                              status=MilestoneStatus.PENDING)
        session.add(m)
        session.commit()
        client.patch(f"/api/v1/obligations/{m.id}", headers=key, json={"status": "DONE"})
        session.expire_all()
        assert session.get(ContractMilestone, m.id).completed_at is not None

    def test_reopening_an_obligation_clears_the_completion(self, client, issue, session,
                                                           contract, tag):
        key, _ = issue(api_scopes.WRITE_OBLIGATIONS)
        m = ContractMilestone(contract_id=contract, title=f"reopen-{tag}",
                              status=MilestoneStatus.PENDING)
        session.add(m)
        session.commit()
        client.patch(f"/api/v1/obligations/{m.id}", headers=key, json={"status": "DONE"})
        client.patch(f"/api/v1/obligations/{m.id}", headers=key, json={"status": "PENDING"})
        session.expire_all()
        row = session.get(ContractMilestone, m.id)
        assert row.status is MilestoneStatus.PENDING and row.completed_at is None

    def test_a_status_the_register_does_not_have_is_refused(self, client, issue, session,
                                                            contract, tag):
        key, _ = issue(api_scopes.WRITE_OBLIGATIONS)
        m = ContractMilestone(contract_id=contract, title=f"bad-{tag}",
                              status=MilestoneStatus.PENDING)
        session.add(m)
        session.commit()
        res = client.patch(f"/api/v1/obligations/{m.id}", headers=key,
                           json={"status": "CANCELLED"})
        assert res.status_code == 400
        session.expire_all()
        assert session.get(ContractMilestone, m.id).status is MilestoneStatus.PENDING

    def test_a_note_is_visible_on_the_contract(self, client, issue, session, contract, tag):
        key, _ = issue(api_scopes.WRITE_NOTES)
        made = client.post(f"/api/v1/contracts/{contract}/notes", headers=key,
                           json={"body": f"handled by system {tag}"})
        assert made.status_code == 201
        row = session.get(ContractNote, made.json()["id"])
        assert row.contract_id == contract and row.author_id is None

    def test_an_empty_note_is_refused(self, client, issue, contract):
        key, _ = issue(api_scopes.WRITE_NOTES)
        assert client.post(f"/api/v1/contracts/{contract}/notes", headers=key,
                           json={"body": "   "}).status_code == 400

    def test_a_document_is_attached_and_listed(self, client, issue, session, contract, tag):
        key, _ = issue(api_scopes.WRITE_DOCUMENTS)
        res = client.post(f"/api/v1/contracts/{contract}/documents", headers=key,
                          files={"file": (f"signed-{tag}.pdf", b"%PDF-1.4 test",
                                          "application/pdf")},
                          data={"kind": "signed"})
        assert res.status_code == 201, res.text
        assert res.json()["kind"] == "signed" and res.json()["size_bytes"] > 0
        from app.models import ContractAttachment
        rows = (session.query(ContractAttachment)
                .filter(ContractAttachment.contract_id == contract).all())
        assert [r.filename for r in rows] == [f"signed-{tag}.pdf"]
        for r in rows:
            session.delete(r)
        session.commit()

    def test_two_documents_of_the_same_name_do_not_overwrite(self, client, issue, session,
                                                             contract, tag):
        """An integration cannot see what it would be replacing, so silently
        losing the earlier file is the worse failure."""
        from pathlib import Path

        from app.models import ContractAttachment
        key, _ = issue(api_scopes.WRITE_DOCUMENTS)
        for body in (b"%PDF-1.4 first", b"%PDF-1.4 second and longer"):
            client.post(f"/api/v1/contracts/{contract}/documents", headers=key,
                        files={"file": (f"same-{tag}.pdf", body, "application/pdf")})
        rows = (session.query(ContractAttachment)
                .filter(ContractAttachment.contract_id == contract).all())
        assert len(rows) == 2
        assert len({r.path for r in rows}) == 2
        assert {Path(r.path).read_bytes() for r in rows} == {
            b"%PDF-1.4 first", b"%PDF-1.4 second and longer"}
        for r in rows:
            session.delete(r)
        session.commit()

    def test_an_executable_cannot_be_attached(self, client, issue, contract, tag):
        key, _ = issue(api_scopes.WRITE_DOCUMENTS)
        res = client.post(f"/api/v1/contracts/{contract}/documents", headers=key,
                          files={"file": (f"payload-{tag}.exe", b"MZ", "application/octet-stream")})
        assert res.status_code == 415

    def test_a_write_to_a_contract_that_does_not_exist_is_404(self, client, issue):
        key, _ = issue(api_scopes.WRITE_NOTES)
        assert client.post("/api/v1/contracts/99999999/notes", headers=key,
                           json={"body": "nowhere"}).status_code == 404


class TestWritesRespectRecordAccess:
    """A token is not a person: it has no department and no grants, so it sees
    and touches the open tier only — and reads and writes must agree about
    that, or classification would only be half enforced."""

    @pytest.fixture
    def classified(self, session, tag):
        c = Contract(vendor_name_raw=f"Secret-{tag}", contract_type="MSA",
                     status=ContractStatus.VALIDATED, confidentiality="RESTRICTED")
        session.add(c)
        session.commit()
        sr = c.sr_no
        yield sr
        session.query(ContractNote).filter(ContractNote.contract_id == sr).delete()
        session.query(ContractMilestone).filter(ContractMilestone.contract_id == sr).delete()
        session.query(AuditLog).filter(AuditLog.entity_type == "contract",
                                       AuditLog.entity_id == sr).delete()
        session.query(Contract).filter(Contract.sr_no == sr).delete()
        session.commit()

    def test_a_note_cannot_be_added_to_a_classified_contract(self, client, issue, classified):
        key, _ = issue(api_scopes.WRITE_NOTES)
        res = client.post(f"/api/v1/contracts/{classified}/notes", headers=key,
                          json={"body": "should not land"})
        # 404, not 403: confirming the contract exists is itself a disclosure.
        assert res.status_code == 404

    def test_a_document_cannot_be_attached_to_a_classified_contract(self, client, issue,
                                                                    classified, tag):
        key, _ = issue(api_scopes.WRITE_DOCUMENTS)
        res = client.post(f"/api/v1/contracts/{classified}/documents", headers=key,
                          files={"file": (f"x-{tag}.pdf", b"%PDF-1.4", "application/pdf")})
        assert res.status_code == 404

    def test_a_classified_contracts_obligation_cannot_be_touched(self, client, issue,
                                                                 session, classified, tag):
        """The obligation names its contract's terms, so it is as sensitive as
        the contract it came from."""
        key, _ = issue(api_scopes.WRITE_OBLIGATIONS)
        m = ContractMilestone(contract_id=classified, title=f"secret-duty-{tag}",
                              status=MilestoneStatus.PENDING)
        session.add(m)
        session.commit()
        res = client.patch(f"/api/v1/obligations/{m.id}", headers=key,
                           json={"status": "DONE"})
        assert res.status_code == 404
        session.expire_all()
        assert session.get(ContractMilestone, m.id).status is MilestoneStatus.PENDING


class TestAuditAttribution:
    def test_an_api_write_names_the_token_and_no_person(self, client, issue, session,
                                                        contract, tag):
        """Nobody signed in. Recording a user here would put a name against
        something they did not do, and the audit trail is the one place that
        must never guess."""
        key, row = issue(api_scopes.WRITE_NOTES, name=f"erp-{tag}")
        client.post(f"/api/v1/contracts/{contract}/notes", headers=key,
                    json={"body": "from the ERP"})
        entries = (
            session.query(AuditLog)
            .filter(AuditLog.entity_type == "contract", AuditLog.entity_id == contract,
                    AuditLog.action == "NOTE", AuditLog.new_value == f"erp-{tag}")
            .all()
        )
        assert len(entries) == 1
        assert entries[0].user_id is None
        assert entries[0].field == "api_token"

    def test_a_request_raised_by_a_token_is_traceable_to_it(self, client, issue, session, tag):
        key, _ = issue(api_scopes.WRITE_REQUESTS, name=f"sap-{tag}")
        made = client.post("/api/v1/contract-requests", headers=key,
                           json={"title": f"traced-{tag}"})
        try:
            entries = (
                session.query(AuditLog)
                .filter(AuditLog.entity_type == "contract_request",
                        AuditLog.entity_id == made.json()["id"],
                        AuditLog.new_value == f"sap-{tag}")
                .all()
            )
            assert len(entries) == 1 and entries[0].user_id is None
        finally:
            session.query(AuditLog).filter(
                AuditLog.entity_type == "contract_request",
                AuditLog.entity_id == made.json()["id"]).delete()
            session.query(ContractRequest).filter(
                ContractRequest.id == made.json()["id"]).delete()
            session.commit()
