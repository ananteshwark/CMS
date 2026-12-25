"""Master agreements and the contracts under them (R7).

The register had renewal chains — time-successive, this year's contract
replacing last year's — and amendments as attachments, but no way to say that
one contract *operates under* another. Without it an SOW's terms have to be
retyped or guessed, portfolio value double-counts the same money, and "what is
our total exposure to this vendor" has no correct answer.

Two behaviours carry the feature, and they are what these tests are mostly
about: terms flowing down from the master without being copied into the child,
and exposure rolling up without inventing a total across currencies.
"""
import uuid
from decimal import Decimal

import pytest

from app.models import Contract, ContractStatus, Department, User, UserRole
from app.services import hierarchy


def _login(client, email, password):
    res = client.post("/api/auth/login", json={"email": email, "password": password})
    assert res.status_code == 200, res.text
    client.cookies.clear()
    return {"Authorization": f"Bearer {res.json()['token']}"}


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
def estate(session):
    """A master agreement with two statements of work under it.

    The master carries the governing terms and the SOWs state only their own
    scope and money, which is how these documents are actually written.
    """
    tag = uuid.uuid4().hex[:8]
    made = []

    def contract(**kwargs):
        c = Contract(status=ContractStatus.VALIDATED, **kwargs)
        session.add(c)
        session.flush()
        made.append(c.sr_no)
        return c

    master = contract(
        signing_entity=f"IKS Health {tag}", vendor_name_raw=f"Acme Radiology {tag}",
        contract_type="MSA", contract_service=f"master-{tag}",
        payment_term="Net 45", notice_period="90 days written notice",
        currency="INR", contract_value=Decimal("1000000"),
        iks_signing_authority="Priya Nair", vendor_signing_authority="Rakesh Sharma",
    )
    sow_a = contract(contract_type="SOW", contract_service=f"teleradiology-{tag}",
                     contract_value=Decimal("2500000"), parent_sr_no=master.sr_no)
    sow_b = contract(contract_type="SOW", contract_service=f"coding-{tag}",
                     contract_value=Decimal("1500000"), currency="INR",
                     payment_term="Net 30", parent_sr_no=master.sr_no)
    session.commit()
    yield {"tag": tag, "master": master.sr_no, "sow_a": sow_a.sr_no, "sow_b": sow_b.sr_no}
    session.rollback()
    session.query(Contract).filter(Contract.sr_no.in_(made)).update(
        {"parent_sr_no": None}, synchronize_session=False)
    session.query(Contract).filter(Contract.sr_no.in_(made)).delete(
        synchronize_session=False)
    session.commit()


class TestTermsFlowDown:
    def test_an_sow_inherits_what_it_does_not_state(self, session, estate):
        """An SOW rarely restates the master's payment terms or notice period —
        they are in the MSA and the SOW says nothing about them."""
        sow = session.get(Contract, estate["sow_a"])
        terms = hierarchy.effective_terms(session, sow)
        assert terms["payment_term"]["value"] == "Net 45"
        assert terms["notice_period"]["value"] == "90 days written notice"
        assert terms["signing_entity"]["value"].startswith("IKS Health")

    def test_an_inherited_term_says_where_it_came_from(self, session, estate):
        """A reader looking at an SOW needs to know its payment terms are the
        master's, not this document's. A bare value cannot tell them."""
        sow = session.get(Contract, estate["sow_a"])
        terms = hierarchy.effective_terms(session, sow)
        assert terms["payment_term"]["inherited"] is True
        assert terms["payment_term"]["from"] == estate["master"]

    def test_the_childs_own_term_wins(self, session, estate):
        """SOW B states Net 30 of its own. Inheritance fills gaps; it must never
        overwrite what the document in front of you actually says."""
        sow = session.get(Contract, estate["sow_b"])
        terms = hierarchy.effective_terms(session, sow)
        assert terms["payment_term"]["value"] == "Net 30"
        assert terms["payment_term"]["inherited"] is False

    def test_nothing_is_copied_onto_the_child_record(self, session, estate):
        """Resolved on read, not copied on link. A copy goes stale the moment
        the master is amended — silently, which is the worst way for a contract
        term to be wrong."""
        sow = session.get(Contract, estate["sow_a"])
        assert sow.payment_term is None
        hierarchy.effective_terms(session, sow)
        session.refresh(sow)
        assert sow.payment_term is None

    def test_amending_the_master_changes_what_the_child_reports(self, session, estate):
        master = session.get(Contract, estate["master"])
        master.payment_term = "Net 60"
        session.commit()
        sow = session.get(Contract, estate["sow_a"])
        assert hierarchy.effective_terms(session, sow)["payment_term"]["value"] == "Net 60"

    def test_scope_and_dates_are_never_inherited(self, session, estate):
        """The things an SOW exists to state. Inheriting them would invent terms
        the document does not contain."""
        for field in ("contract_value", "start_date", "end_date", "contract_service"):
            assert field not in hierarchy.INHERITED_FIELDS

    def test_a_standalone_contract_inherits_nothing(self, session, estate):
        master = session.get(Contract, estate["master"])
        terms = hierarchy.effective_terms(session, master)
        assert all(t["inherited"] is False for t in terms.values())

    def test_terms_reach_through_two_levels(self, session, estate):
        """MSA → SOW → work order: the work order still reads the master's terms."""
        work_order = Contract(status=ContractStatus.VALIDATED, contract_type="Work Order",
                              contract_service=f"wo-{estate['tag']}",
                              parent_sr_no=estate["sow_a"])
        session.add(work_order)
        session.commit()
        try:
            terms = hierarchy.effective_terms(session, work_order)
            assert terms["payment_term"]["value"] == "Net 45"
            assert terms["payment_term"]["from"] == estate["master"]
        finally:
            session.delete(work_order)
            session.commit()


class TestExposureRollsUp:
    def test_the_master_totals_everything_under_it(self, session, estate):
        """"What is our total exposure to this vendor" had no correct answer
        before: the master's own value understates it and summing the register
        double-counts."""
        master = session.get(Contract, estate["master"])
        result = hierarchy.exposure(session, master)
        [inr] = result["by_currency"]
        assert inr["own"] == 1000000
        assert inr["children"] == 4000000
        assert inr["total"] == 5000000
        assert result["children"] == 2

    def test_currencies_are_kept_apart(self, session, estate):
        """This install has no FX rate. One number mixing rupees and dollars is
        worse than two honest ones."""
        usd = Contract(status=ContractStatus.VALIDATED, contract_type="SOW",
                       contract_service=f"usd-{estate['tag']}", currency="USD",
                       contract_value=Decimal("50000"), parent_sr_no=estate["master"])
        session.add(usd)
        session.commit()
        try:
            master = session.get(Contract, estate["master"])
            by_currency = {c["currency"]: c for c in
                           hierarchy.exposure(session, master)["by_currency"]}
            assert set(by_currency) == {"INR", "USD"}
            assert by_currency["USD"]["total"] == 50000
            assert by_currency["INR"]["total"] == 5000000
        finally:
            session.query(Contract).filter(Contract.sr_no == usd.sr_no).update(
                {"parent_sr_no": None})
            session.commit()
            session.delete(session.get(Contract, usd.sr_no))
            session.commit()

    def test_a_contract_with_no_value_does_not_break_the_total(self, session, estate):
        sow = session.get(Contract, estate["sow_a"])
        sow.contract_value = None
        session.commit()
        master = session.get(Contract, estate["master"])
        [inr] = hierarchy.exposure(session, master)["by_currency"]
        assert inr["children"] == 1500000

    def test_a_leaf_reports_only_itself(self, session, estate):
        sow = session.get(Contract, estate["sow_b"])
        result = hierarchy.exposure(session, sow)
        assert result["children"] == 0
        assert result["by_currency"][0]["total"] == 1500000


class TestRefusingNonsense:
    def test_a_contract_cannot_sit_under_itself(self, session, estate):
        master = session.get(Contract, estate["master"])
        with pytest.raises(hierarchy.HierarchyError, match="under itself"):
            hierarchy.link(session, master, master)

    def test_a_direct_loop_is_refused(self, session, estate):
        """Without this, every walk above or below either contract is infinite."""
        master = session.get(Contract, estate["master"])
        sow = session.get(Contract, estate["sow_a"])
        with pytest.raises(hierarchy.HierarchyError, match="loop"):
            hierarchy.link(session, master, sow)

    def test_an_indirect_loop_is_refused(self, session, estate):
        work_order = Contract(status=ContractStatus.VALIDATED,
                              contract_service=f"wo-{estate['tag']}",
                              parent_sr_no=estate["sow_a"])
        session.add(work_order)
        session.commit()
        try:
            master = session.get(Contract, estate["master"])
            with pytest.raises(hierarchy.HierarchyError, match="loop"):
                hierarchy.link(session, master, work_order)
        finally:
            session.query(Contract).filter(Contract.sr_no == work_order.sr_no).update(
                {"parent_sr_no": None})
            session.commit()
            session.delete(session.get(Contract, work_order.sr_no))
            session.commit()

    def test_nesting_too_deep_is_refused_with_a_reason(self, session, estate):
        """Deeper than a master, its SOWs and their work orders is usually a
        link made the wrong way round."""
        chain = []
        parent = estate["sow_a"]
        try:
            for depth in range(hierarchy.MAX_DEPTH + 2):
                c = Contract(status=ContractStatus.VALIDATED,
                             contract_service=f"deep-{depth}-{estate['tag']}")
                session.add(c)
                session.flush()
                chain.append(c.sr_no)
                try:
                    hierarchy.link(session, c, session.get(Contract, parent))
                except hierarchy.HierarchyError as exc:
                    assert "deep" in str(exc)
                    return
                session.commit()
                parent = c.sr_no
            pytest.fail("nesting was never refused")
        finally:
            session.rollback()
            session.query(Contract).filter(Contract.sr_no.in_(chain)).update(
                {"parent_sr_no": None}, synchronize_session=False)
            session.commit()
            session.query(Contract).filter(Contract.sr_no.in_(chain)).delete(
                synchronize_session=False)
            session.commit()

    def test_a_cycle_already_in_the_data_does_not_hang_a_read(self, session, estate):
        """However it got there — a restored backup, a direct UPDATE — reading
        the record must terminate."""
        master = session.get(Contract, estate["master"])
        sow = session.get(Contract, estate["sow_a"])
        session.query(Contract).filter(Contract.sr_no == master.sr_no).update(
            {"parent_sr_no": sow.sr_no}, synchronize_session=False)
        session.commit()
        session.expire_all()
        try:
            chain = hierarchy.ancestors(session, session.get(Contract, estate["sow_a"]))
            assert len(chain) <= hierarchy.MAX_DEPTH, "the walk did not terminate"
            # And it stops *at* the cycle rather than padding out to the depth
            # limit with the same two contracts over and over: a chain listing
            # the master twice would have `effective_terms` reading it twice and
            # would render as a nonsense breadcrumb.
            numbers = [c.sr_no for c in chain]
            assert len(numbers) == len(set(numbers)), f"the chain repeats: {numbers}"
        finally:
            session.query(Contract).filter(Contract.sr_no == master.sr_no).update(
                {"parent_sr_no": None}, synchronize_session=False)
            session.commit()


class TestTheApi:
    def test_the_summary_describes_the_whole_position(self, client, admin_headers, estate):
        body = client.get(f"/api/contracts/{estate['master']}/hierarchy",
                          headers=admin_headers).json()
        assert {c["sr_no"] for c in body["children"]} == {estate["sow_a"], estate["sow_b"]}
        assert body["exposure"]["by_currency"][0]["total"] == 5000000
        assert body["ancestors"] == []

    def test_a_child_reports_its_ancestors(self, client, admin_headers, estate):
        body = client.get(f"/api/contracts/{estate['sow_a']}/hierarchy",
                          headers=admin_headers).json()
        assert [a["sr_no"] for a in body["ancestors"]] == [estate["master"]]
        assert body["terms"]["payment_term"]["inherited"] is True

    def test_linking_and_unlinking_through_the_api(self, client, admin_headers, session,
                                                   estate):
        loose = Contract(status=ContractStatus.VALIDATED,
                         contract_service=f"loose-{estate['tag']}")
        session.add(loose)
        session.commit()
        sr_no = loose.sr_no
        try:
            linked = client.put(f"/api/contracts/{sr_no}/parent", headers=admin_headers,
                                json={"parent_sr_no": estate["master"]})
            assert linked.status_code == 200, linked.text
            assert linked.json()["parent_sr_no"] == estate["master"]

            cleared = client.delete(f"/api/contracts/{sr_no}/parent", headers=admin_headers)
            assert cleared.status_code == 200
            assert cleared.json()["parent_sr_no"] is None
        finally:
            session.query(Contract).filter(Contract.sr_no == sr_no).update(
                {"parent_sr_no": None})
            session.commit()
            session.delete(session.get(Contract, sr_no))
            session.commit()

    def test_a_loop_is_refused_with_a_reason_a_person_can_act_on(
            self, client, admin_headers, estate):
        res = client.put(f"/api/contracts/{estate['master']}/parent",
                         headers=admin_headers, json={"parent_sr_no": estate["sow_a"]})
        assert res.status_code == 400
        assert "loop" in res.json()["detail"]

    def test_unlinking_something_not_linked_says_so(self, client, admin_headers, estate):
        res = client.delete(f"/api/contracts/{estate['master']}/parent",
                            headers=admin_headers)
        assert res.status_code == 400

    def test_the_link_is_audited(self, client, admin_headers, session, estate):
        client.put(f"/api/contracts/{estate['sow_b']}/parent", headers=admin_headers,
                   json={"parent_sr_no": estate["master"]})
        entries = client.get(f"/api/contracts/{estate['sow_b']}/audit",
                             headers=admin_headers).json()
        assert any(e["action"] == "SET_PARENT" for e in entries)

    def test_the_parent_is_on_the_list_payload(self, client, admin_headers, estate):
        rows = client.get(f"/api/contracts?q={estate['tag']}", headers=admin_headers).json()
        by_id = {r["sr_no"]: r for r in rows["items"]}
        assert by_id[estate["sow_a"]]["parent_sr_no"] == estate["master"]
        assert by_id[estate["master"]]["parent_sr_no"] is None


class TestItRespectsRecordAccess:
    """The hierarchy must not become a way around R1."""

    def test_a_child_the_reader_cannot_open_is_not_listed(self, client, session, estate):
        from app.auth import hash_password
        dept = Department(name=f"Dept {estate['tag']}")
        session.add(dept)
        session.flush()
        outsider = User(email=f"out-{estate['tag']}@example.com", name="Outsider",
                        role=UserRole.VIEWER, hashed_password=hash_password("quillcaper7731"),
                        department_id=dept.id, is_active=True)
        session.add(outsider)
        session.query(Contract).filter(Contract.sr_no == estate["sow_a"]).update(
            {"confidentiality": "RESTRICTED"}, synchronize_session=False)
        session.commit()
        uid = outsider.id
        try:
            headers = _login(client, outsider.email, "quillcaper7731")
            body = client.get(f"/api/contracts/{estate['master']}/hierarchy",
                              headers=headers).json()
            listed = {c["sr_no"] for c in body["children"]}
            assert estate["sow_a"] not in listed
            assert estate["sow_b"] in listed
        finally:
            session.rollback()
            from app.models import AuditLog
            session.query(AuditLog).filter(AuditLog.user_id == uid).delete(
                synchronize_session=False)
            session.query(User).filter(User.id == uid).delete()
            session.query(Contract).filter(Contract.sr_no == estate["sow_a"]).update(
                {"confidentiality": "STANDARD"}, synchronize_session=False)
            session.commit()

    def test_a_hidden_childs_value_is_not_in_the_roll_up(self, client, session, estate):
        """Otherwise the total silently discloses the size of a contract the
        reader was not allowed to see."""
        from app.auth import hash_password
        outsider = User(email=f"out2-{estate['tag']}@example.com", name="Outsider",
                        role=UserRole.VIEWER, hashed_password=hash_password("quillcaper7731"),
                        is_active=True)
        session.add(outsider)
        session.query(Contract).filter(Contract.sr_no == estate["sow_a"]).update(
            {"confidentiality": "RESTRICTED"}, synchronize_session=False)
        session.commit()
        uid = outsider.id
        try:
            headers = _login(client, outsider.email, "quillcaper7731")
            body = client.get(f"/api/contracts/{estate['master']}/hierarchy",
                              headers=headers).json()
            [inr] = body["exposure"]["by_currency"]
            assert inr["children"] == 1500000, "a hidden contract's value leaked"
        finally:
            session.rollback()
            from app.models import AuditLog
            session.query(AuditLog).filter(AuditLog.user_id == uid).delete(
                synchronize_session=False)
            session.query(User).filter(User.id == uid).delete()
            session.query(Contract).filter(Contract.sr_no == estate["sow_a"]).update(
                {"confidentiality": "STANDARD"}, synchronize_session=False)
            session.commit()
