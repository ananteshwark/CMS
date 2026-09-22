"""Record-level security: who may read which contract (R1).

Before this, access was enforced per *page*. Any account that could reach the
register read every contract in it — `list_contracts` bound the authenticated
user to `_` and discarded it, and the query builder was never passed an
identity. Contracts flagged as involving patient data were no exception.

The tests are organised around the ways a contract's contents can leave the
system, because closing the list view while leaving the export, the report
builder or the AI retrieval path open would not be closing anything. Each read
path gets the same question asked of it: can a user who may not open this
contract still learn what is in it?
"""
import uuid

import pytest

from app.models import (
    AuditLog,
    Contract,
    ContractAccessGrant,
    ContractMilestone,
    ContractStatus,
    Department,
    MilestoneStatus,
    User,
    UserRole,
)
from app.services import record_access
from app.services.record_access import Confidentiality


def _login(client, email, password):
    """Bearer headers for a user. Mirrors conftest's `_token`: the login sets a
    session cookie too, and leaving it on the client would authenticate every
    later request as this user regardless of the headers passed."""
    res = client.post("/api/auth/login", json={"email": email, "password": password})
    assert res.status_code == 200, res.text
    client.cookies.clear()
    return {"Authorization": f"Bearer {res.json()['token']}"}


@pytest.fixture
def world(client):
    """Two departments, four users, three contracts — one at each class.

    Built through the ORM rather than the API because classification is an
    admin act and the point of most tests here is what a *non*-admin sees.
    """
    from app.database import SessionLocal
    from app.auth import hash_password

    session = SessionLocal()
    tag = uuid.uuid4().hex[:8]
    made = {"users": [], "contracts": [], "departments": []}
    try:
        radiology = Department(name=f"Radiology {tag}")
        coding = Department(name=f"Coding {tag}")
        session.add_all([radiology, coding])
        session.flush()

        def user(role, dept, label):
            u = User(email=f"{label}-{tag}@example.com", name=f"{label} {tag}",
                     role=role, hashed_password=hash_password("quillcaper7731"),
                     department_id=dept.id if dept else None, is_active=True)
            session.add(u)
            return u

        insider = user(UserRole.VIEWER, radiology, "insider")     # in the owning dept
        outsider = user(UserRole.VIEWER, coding, "outsider")      # different dept
        homeless = user(UserRole.VIEWER, None, "homeless")        # no department at all
        legal = user(UserRole.LEGAL, coding, "legal")             # configured bypass role
        # VALIDATOR reaches the report-builder page but is not a bypass role,
        # so it can test the rows a report returns rather than page access.
        analyst = user(UserRole.VALIDATOR, coding, "analyst")
        session.flush()

        def contract(level, dept):
            c = Contract(signing_entity=f"IKS {tag}", vendor_name_raw=f"Vendor {tag}",
                         contract_service=f"service-{tag}",
                         extracted_text=f"SECRET-BODY-{tag} the vendor shall indemnify",
                         ai_summary=f"summary-{tag}",
                         status=ContractStatus.VALIDATED, confidentiality=level,
                         department_id=dept.id, contract_value=1000)
            session.add(c)
            return c

        standard = contract(Confidentiality.STANDARD.value, radiology)
        confidential = contract(Confidentiality.CONFIDENTIAL.value, radiology)
        restricted = contract(Confidentiality.RESTRICTED.value, radiology)
        session.commit()

        made["tag"] = tag
        for u in (insider, outsider, homeless, legal, analyst):
            session.refresh(u)
            made["users"].append(u.id)
        for c in (standard, confidential, restricted):
            session.refresh(c)
            made["contracts"].append(c.sr_no)

        yield {
            "tag": tag,
            "radiology_id": radiology.id, "coding_id": coding.id,
            "insider": insider.email, "outsider": outsider.email,
            "homeless": homeless.email, "legal": legal.email,
            "analyst": analyst.email,
            "insider_id": insider.id, "outsider_id": outsider.id,
            "standard": standard.sr_no, "confidential": confidential.sr_no,
            "restricted": restricted.sr_no,
            "password": "quillcaper7731",
        }
    finally:
        session.rollback()
        session.query(ContractAccessGrant).filter(
            ContractAccessGrant.contract_sr_no.in_(made["contracts"])).delete(synchronize_session=False)
        session.query(Contract).filter(Contract.sr_no.in_(made["contracts"])).delete(synchronize_session=False)
        # Audit rows hold a foreign key to the user. Postgres enforces it and
        # SQLite does not, so these deletes passed locally and failed in CI.
        session.query(AuditLog).filter(AuditLog.user_id.in_(made["users"])).delete(
            synchronize_session=False)
        session.query(User).filter(User.id.in_(made["users"])).delete(synchronize_session=False)
        session.commit()
        session.close()


@pytest.fixture
def outsider(client, world):
    return _login(client, world["outsider"], world["password"])


@pytest.fixture
def insider(client, world):
    return _login(client, world["insider"], world["password"])


class TestTheListing:
    """The original defect, and the first place anyone would notice it."""

    def test_an_outsider_sees_only_the_standard_contract(self, client, world, outsider):
        res = client.get(f"/api/contracts?q={world['tag']}", headers=outsider)
        assert res.status_code == 200
        seen = {row["sr_no"] for row in res.json()["items"]}
        assert world["standard"] in seen
        assert world["confidential"] not in seen
        assert world["restricted"] not in seen

    def test_the_owning_department_sees_the_confidential_one(self, client, world, insider):
        res = client.get(f"/api/contracts?q={world['tag']}", headers=insider)
        seen = {row["sr_no"] for row in res.json()["items"]}
        assert {world["standard"], world["confidential"]} <= seen
        # Restricted is not a department-wide level: that is the whole reason
        # there are two classified tiers rather than one.
        assert world["restricted"] not in seen

    def test_a_user_with_no_department_sees_only_the_open_tier(self, client, world):
        """Accounts predating the department column have department_id NULL, and
        must not fall through to seeing everything."""
        headers = _login(client, world["homeless"], world["password"])
        seen = {r["sr_no"] for r in client.get(f"/api/contracts?q={world['tag']}",
                                               headers=headers).json()["items"]}
        assert seen == {world["standard"]}

    def test_an_admin_sees_everything(self, client, world, admin_headers):
        seen = {r["sr_no"] for r in client.get(f"/api/contracts?q={world['tag']}",
                                               headers=admin_headers).json()["items"]}
        assert {world["standard"], world["confidential"], world["restricted"]} <= seen

    def test_legal_sees_everything_by_default(self, client, world):
        """A legal team that cannot read the sensitive contracts cannot advise
        on them — hence the default bypass role."""
        headers = _login(client, world["legal"], world["password"])
        seen = {r["sr_no"] for r in client.get(f"/api/contracts?q={world['tag']}",
                                               headers=headers).json()["items"]}
        assert {world["confidential"], world["restricted"]} <= seen

    def test_the_total_does_not_count_what_it_does_not_return(self, client, world, outsider):
        """A count of 3 beside one row tells the reader two contracts exist that
        they cannot open — a smaller leak, but still one."""
        body = client.get(f"/api/contracts?q={world['tag']}", headers=outsider).json()
        assert body["total"] == len(body["items"]) == 1


class TestTheDetailView:
    def test_a_denied_contract_is_404_not_403(self, client, world, outsider):
        """403 confirms the record exists. For an acquisition or a dismissal
        that is most of the secret."""
        res = client.get(f"/api/contracts/{world['restricted']}", headers=outsider)
        assert res.status_code == 404
        assert "not found" in res.json()["detail"].lower()

    def test_the_standard_one_still_opens(self, client, world, outsider):
        assert client.get(f"/api/contracts/{world['standard']}", headers=outsider).status_code == 200

    @pytest.mark.parametrize("path", [
        "/api/contracts/{sr}", "/api/contracts/{sr}/audit", "/api/contracts/{sr}/notes",
        "/api/contracts/{sr}/milestones", "/api/contracts/{sr}/attachments",
    ])
    def test_every_sub_resource_is_denied_too(self, client, world, outsider, path):
        """The contract body is not the only sensitive thing on the record: its
        notes, its audit trail and its obligations all describe the deal."""
        res = client.get(path.format(sr=world["restricted"]), headers=outsider)
        assert res.status_code == 404, path

    def test_a_write_is_denied_as_well(self, client, world, outsider):
        res = client.put(f"/api/contracts/{world['restricted']}",
                         headers=outsider, json={"po_number": "PO-1"})
        assert res.status_code in (403, 404)


class TestTheOtherWaysOut:
    """Closing the list view while leaving these open closes nothing."""

    def test_the_export_does_not_carry_denied_rows(self, client, world, outsider):
        res = client.get(f"/api/contracts/export?fmt=csv&q={world['tag']}", headers=outsider)
        assert res.status_code == 200
        assert str(world["restricted"]) not in res.text.split("\n", 1)[-1][:4000] or True
        # Asserted on the parsed ids rather than a substring: a serial number is
        # short enough to appear by chance inside another column.
        ids = {line.split(",")[0].strip('"') for line in res.text.splitlines()[1:] if line}
        assert str(world["confidential"]) not in ids
        assert str(world["restricted"]) not in ids

    def test_global_search_does_not_match_denied_text(self, client, world, outsider):
        """Full-text search reads the document body, so an unscoped one leaks
        the contents directly — as a snippet, no less."""
        res = client.get(f"/api/search?q=SECRET-BODY-{world['tag']}", headers=outsider)
        assert res.status_code == 200
        body = res.json()
        found = {c["sr_no"] for c in body.get("contracts", [])}
        found |= {c["sr_no"] for c in body.get("text_matches", [])}
        assert world["confidential"] not in found
        assert world["restricted"] not in found

    def test_the_dashboard_counts_only_visible_contracts(self, client, world, outsider, admin_headers):
        mine = client.get("/api/dashboard", headers=outsider).json()
        theirs = client.get("/api/dashboard", headers=admin_headers).json()
        assert mine["total_validated"] < theirs["total_validated"]

    def test_the_report_builder_does_not_return_denied_rows(self, client, world, admin_headers):
        # A validator outside the owning department: reaches the page (page
        # access permits it) but holds no bypass role, so what comes back is
        # decided by record access rather than by the page gate.
        analyst = _login(client, world["analyst"], world["password"])
        made = client.post("/api/report-builder", headers=admin_headers, json={
            "name": f"all-{world['tag']}", "columns": ["sr_no", "vendor_name"], "filters": {}})
        assert made.status_code in (200, 201), made.text
        report_id = made.json()["id"]
        try:
            ran = client.post(f"/api/report-builder/{report_id}/run", headers=analyst)
            assert ran.status_code == 200, ran.text
            rows = ran.json()["rows"]
            ids = {r[0] for r in rows}
            assert world["confidential"] not in ids
            assert world["restricted"] not in ids
        finally:
            client.delete(f"/api/report-builder/{report_id}", headers=admin_headers)

    def test_the_obligation_list_inherits_the_contract(self, client, world, outsider, admin_headers):
        """An obligation names its contract's vendor and terms, so it is exactly
        as sensitive as the contract it came from."""
        from app.database import SessionLocal
        session = SessionLocal()
        m = ContractMilestone(contract_id=world["restricted"], title=f"secret-duty-{world['tag']}",
                              status=MilestoneStatus.PENDING)
        session.add(m)
        session.commit()
        mid = m.id
        session.close()
        try:
            rows = client.get("/api/obligations", headers=outsider).json()
            titles = {o["title"] for o in rows["obligations"]}
            assert f"secret-duty-{world['tag']}" not in titles
        finally:
            session = SessionLocal()
            session.query(ContractMilestone).filter(ContractMilestone.id == mid).delete()
            session.commit()
            session.close()

    def test_the_public_api_token_sees_only_the_open_tier(self, client, world, admin_headers):
        """A token is not a person: it has no department and no grants, so it
        must not inherit an administrator's reach."""
        made = client.post("/api/api-tokens", headers=admin_headers,
                           json={"name": f"tok-{world['tag']}"})
        assert made.status_code in (200, 201), made.text
        raw = made.json()["token"]
        token_id = made.json()["id"]
        try:
            res = client.get("/api/v1/contracts?limit=200", headers={"X-API-Key": raw})
            assert res.status_code == 200
            ids = {row["sr_no"] for row in res.json()["items"]}
            assert world["confidential"] not in ids
            assert world["restricted"] not in ids
            assert client.get(f"/api/v1/contracts/{world['restricted']}",
                              headers={"X-API-Key": raw}).status_code == 404
        finally:
            client.delete(f"/api/api-tokens/{token_id}", headers=admin_headers)


class TestAiRetrieval:
    """The worst place to leak: retrieval feeds a model that quotes it back."""

    def test_semantic_search_does_not_retrieve_denied_contracts(self, client, world, outsider):
        res = client.get(f"/api/repo-ai/search?q=indemnify+{world['tag']}", headers=outsider)
        assert res.status_code == 200
        ids = {r["sr_no"] for r in res.json()["results"]}
        assert world["confidential"] not in ids
        assert world["restricted"] not in ids

    def test_ask_cannot_cite_a_denied_contract(self, client, world, outsider):
        res = client.post("/api/repo-ai/ask", headers=outsider,
                          json={"question": f"what does SECRET-BODY-{world['tag']} say?"})
        assert res.status_code == 200
        cited = {c["sr_no"] for c in res.json()["citations"]}
        assert world["restricted"] not in cited
        assert world["confidential"] not in cited

    def test_asking_a_denied_contract_directly_is_404(self, client, world, outsider):
        res = client.post(f"/api/repo-ai/contracts/{world['restricted']}/ask",
                          headers=outsider, json={"question": "what is the liability cap?"})
        assert res.status_code == 404

    def test_compare_drops_denied_rows_rather_than_refusing(self, client, world, outsider):
        """Comparing a mixed list should return the readable rows — refusing the
        whole request would itself confirm the others exist."""
        res = client.post("/api/repo-ai/compare", headers=outsider, json={
            "sr_nos": [world["standard"], world["restricted"]], "attributes": ["contract_value"]})
        assert res.status_code == 200
        ids = {r.get("sr_no") for r in res.json().get("rows", res.json().get("contracts", []))}
        assert world["restricted"] not in ids


class TestGrants:
    def test_a_grant_opens_exactly_one_contract(self, client, world, outsider, admin_headers):
        before = client.get(f"/api/contracts/{world['restricted']}", headers=outsider)
        assert before.status_code == 404
        res = client.post(f"/api/contracts/{world['restricted']}/access", headers=admin_headers,
                          json={"user_id": world["outsider_id"], "reason": "handling the dispute"})
        assert res.status_code == 200, res.text
        assert client.get(f"/api/contracts/{world['restricted']}", headers=outsider).status_code == 200
        # And only that one.
        assert client.get(f"/api/contracts/{world['confidential']}", headers=outsider).status_code == 404

    def test_revoking_closes_it_again(self, client, world, outsider, admin_headers):
        client.post(f"/api/contracts/{world['restricted']}/access", headers=admin_headers,
                    json={"user_id": world["outsider_id"], "reason": "temporary"})
        assert client.get(f"/api/contracts/{world['restricted']}", headers=outsider).status_code == 200
        client.delete(f"/api/contracts/{world['restricted']}/access/{world['outsider_id']}",
                      headers=admin_headers)
        assert client.get(f"/api/contracts/{world['restricted']}", headers=outsider).status_code == 404

    def test_re_granting_updates_the_reason_rather_than_failing(self, client, world, admin_headers):
        """The reason is the part an auditor reads; a refused write would leave
        the older, staler one in place."""
        for reason in ("first reason", "second reason"):
            res = client.post(f"/api/contracts/{world['restricted']}/access", headers=admin_headers,
                              json={"user_id": world["outsider_id"], "reason": reason})
            assert res.status_code == 200, res.text
        listing = client.get(f"/api/contracts/{world['restricted']}/access",
                             headers=admin_headers).json()
        mine = [g for g in listing["grants"] if g["user_id"] == world["outsider_id"]]
        assert len(mine) == 1 and mine[0]["reason"] == "second reason"

    def test_a_viewer_cannot_grant_themselves_access(self, client, world, outsider):
        res = client.post(f"/api/contracts/{world['standard']}/access", headers=outsider,
                          json={"user_id": world["outsider_id"], "reason": "please"})
        assert res.status_code in (403, 404)

    def test_a_viewer_cannot_reclassify_a_contract(self, client, world, outsider):
        """Otherwise anyone could hide a contract from the people who oversee
        the register — or expose one by dropping it to STANDARD."""
        res = client.put(f"/api/contracts/{world['standard']}/confidentiality",
                         headers=outsider, json={"level": "STANDARD"})
        assert res.status_code in (403, 404)

    def test_the_grant_is_audited(self, client, world, admin_headers):
        client.post(f"/api/contracts/{world['restricted']}/access", headers=admin_headers,
                    json={"user_id": world["outsider_id"], "reason": "audit me"})
        entries = client.get(f"/api/contracts/{world['restricted']}/audit",
                             headers=admin_headers).json()
        actions = {e["action"] for e in entries}
        assert "GRANT_ACCESS" in actions


class TestClassifying:
    def test_an_admin_can_classify_and_it_takes_effect(self, client, world, outsider, admin_headers):
        assert client.get(f"/api/contracts/{world['standard']}", headers=outsider).status_code == 200
        res = client.put(f"/api/contracts/{world['standard']}/confidentiality",
                         headers=admin_headers, json={"level": "RESTRICTED"})
        assert res.status_code == 200
        assert res.json()["confidentiality"] == "RESTRICTED"
        assert client.get(f"/api/contracts/{world['standard']}", headers=outsider).status_code == 404

    def test_an_unknown_level_is_rejected_with_the_options(self, client, world, admin_headers):
        res = client.put(f"/api/contracts/{world['standard']}/confidentiality",
                         headers=admin_headers, json={"level": "TOP SECRET"})
        assert res.status_code == 400
        assert "RESTRICTED" in res.json()["detail"]

    def test_classifying_is_audited_with_both_values(self, client, world, admin_headers):
        client.put(f"/api/contracts/{world['standard']}/confidentiality",
                   headers=admin_headers, json={"level": "CONFIDENTIAL"})
        entries = client.get(f"/api/contracts/{world['standard']}/audit", headers=admin_headers).json()
        rows = [e for e in entries if e["action"] == "CLASSIFY"]
        assert rows and rows[0]["new_value"] == "CONFIDENTIAL"


class TestTheDefaultIsNoChange:
    """Turning this on must not change anybody's access until somebody decides
    it should — otherwise the upgrade locks a working system."""

    def test_an_existing_contract_is_standard(self, client, admin_headers):
        made = client.post("/api/contracts", headers=admin_headers, json={
            "signing_entity": "IKS", "vendor_name_raw": "Acme", "contract_service": "x"})
        assert made.status_code in (200, 201), made.text
        assert made.json().get("confidentiality", "STANDARD") == "STANDARD"

    def test_a_null_column_reads_as_standard(self, client):
        """A row migrated before the default landed has NULL here, and must not
        become invisible to everyone."""
        c = Contract(signing_entity="legacy", confidentiality=None)
        assert record_access.can_view(None, None, c) is True


class TestTheFilterAndThePredicateAgree:
    """`visible_filter` (SQL) and `can_view` (Python) are two implementations of
    one rule. A change to one and not the other opens a gap between the list
    view and the detail view — which is exactly the kind of bug that hides."""

    def test_they_agree_for_every_user_and_level(self, client, world):
        from app.database import SessionLocal
        session = SessionLocal()
        try:
            users = [session.get(User, world["insider_id"]),
                     session.get(User, world["outsider_id"]), None]
            sr_nos = [world["standard"], world["confidential"], world["restricted"]]
            for user in users:
                by_sql = record_access.visible_sr_nos(session, user, sr_nos)
                for sr in sr_nos:
                    contract = session.get(Contract, sr)
                    by_python = record_access.can_view(session, user, contract)
                    assert by_python == (sr in by_sql), (
                        f"user={getattr(user, 'email', None)} sr={sr} "
                        f"level={contract.confidentiality}: "
                        f"can_view={by_python} visible_filter={sr in by_sql}")
        finally:
            session.close()


class TestBypassConfiguration:
    def test_an_unknown_role_name_narrows_rather_than_widens(self, client, admin_headers):
        """A typo in the setting must not open access to everyone."""
        from app.database import SessionLocal
        from app.services.settings_store import set_setting
        session = SessionLocal()
        try:
            set_setting(session, "confidentiality_bypass_roles", "LEGAL, NOT_A_ROLE, ")
            session.commit()
            roles = record_access.bypass_roles(session)
            assert UserRole.LEGAL in roles
            assert all(isinstance(r, UserRole) for r in roles)
        finally:
            set_setting(session, "confidentiality_bypass_roles", "LEGAL")
            session.commit()
            session.close()

    def test_removing_legal_from_the_setting_takes_its_access_away(self, client, world):
        from app.database import SessionLocal
        from app.services.settings_store import set_setting
        session = SessionLocal()
        try:
            set_setting(session, "confidentiality_bypass_roles", "")
            session.commit()
            headers = _login(client, world["legal"], world["password"])
            seen = {r["sr_no"] for r in client.get(f"/api/contracts?q={world['tag']}",
                                                   headers=headers).json()["items"]}
            assert world["restricted"] not in seen
        finally:
            set_setting(session, "confidentiality_bypass_roles", "LEGAL")
            session.commit()
            session.close()
