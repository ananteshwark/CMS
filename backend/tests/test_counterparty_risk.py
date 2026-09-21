"""What the register knows about a counterparty, assembled (R17).

The pieces existed and never met: spend concentration was a report, uncapped
liability was a portfolio filter, service-level breaches were a tab on one
contract, an expired insurance certificate was a row on another screen, and the
supplier's risk rating was a word somebody typed two years ago.

The risk in assembling them is a number that cannot be argued with. So the tests
below are less about the arithmetic than about whether the output can be
challenged: does each point name the contracts it came from, does a counterparty
nobody measures score zero rather than well, and does the score leave alone the
judgement a person typed — which may rest on a conversation this system will
never hold.
"""
import uuid
from datetime import date, timedelta

import pytest

from app.models import (
    ClaimStatus,
    ComplianceDocument,
    Contract,
    ContractMilestone,
    ContractStatus,
    LifecycleStatus,
    MilestoneStatus,
    ServiceLevel,
    ServiceLevelReading,
    Vendor,
)
from app.services import counterparty_risk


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


def attrs(**values):
    """Clause attributes in the shape the extractor writes them — each value
    under a "value" key beside the sentence it came from."""
    return {k: {"value": v, "evidence": f"…{k}…"} for k, v in values.items()}


@pytest.fixture
def world(session, tag):
    """One counterparty with contracts, cleaned up afterwards."""
    made_vendors, made_contracts = [], []

    def vendor(name=None, **kwargs):
        row = Vendor(name=name or f"Acme-{tag}", normalized_name=(name or f"acme-{tag}").lower(),
                     **kwargs)
        session.add(row)
        session.flush()
        made_vendors.append(row.id)
        return row

    def contract(vendor_row, **kwargs):
        kwargs.setdefault("status", ContractStatus.VALIDATED)
        kwargs.setdefault("lifecycle_status", LifecycleStatus.ACTIVE)
        kwargs.setdefault("contract_type", "MSA")
        row = Contract(vendor_id=vendor_row.id,
                       vendor_name_raw=vendor_row.name, **kwargs)
        session.add(row)
        session.flush()
        made_contracts.append(row.sr_no)
        return row

    yield vendor, contract

    session.rollback()
    for sr in made_contracts:
        level_ids = [lv.id for lv in session.query(ServiceLevel)
                     .filter(ServiceLevel.contract_id == sr).all()]
        if level_ids:
            (session.query(ServiceLevelReading)
             .filter(ServiceLevelReading.service_level_id.in_(level_ids))
             .delete(synchronize_session=False))
        session.query(ServiceLevel).filter(ServiceLevel.contract_id == sr).delete()
        session.query(ContractMilestone).filter(ContractMilestone.contract_id == sr).delete()
        session.query(Contract).filter(Contract.sr_no == sr).delete()
    for vid in made_vendors:
        session.query(ComplianceDocument).filter(
            ComplianceDocument.vendor_id == vid).delete()
        session.query(Vendor).filter(Vendor.id == vid).delete()
    session.commit()


def factor_of(profile, name):
    return next(f for f in profile["factors"] if f["factor"] == name)


# ---------------------------------------------------------------------------
# The shape of the answer
# ---------------------------------------------------------------------------

class TestTheScoreCanBeChallenged:
    def test_every_factor_names_the_contracts_behind_it(self, session, world):
        """A score nobody can interrogate is either ignored or over-trusted, and
        both are worse than no score."""
        vendor, contract = world
        v = vendor()
        rows = [contract(v, contract_value=100000, currency="INR",
                         clause_attributes=attrs(liability_capped=False)),
                contract(v, contract_value=50000, currency="INR")]
        session.commit()
        profile = counterparty_risk.profile(session, v.id, None)
        legal = factor_of(profile, "legal_terms")
        assert legal["contracts"] == [rows[0].sr_no]
        assert "uncapped" in legal["detail"]
        for f in profile["factors"]:
            assert f["detail"], f["factor"]
            assert set(f["contracts"]) <= {r.sr_no for r in rows}

    def test_a_factor_cannot_contribute_more_than_its_weight(self):
        """The clamp is in the one place a factor is built, so a future factor
        whose arithmetic runs away cannot quietly dominate the total."""
        assert counterparty_risk._factor("delivery", 9999, "runaway")["points"] == \
            counterparty_risk.FACTORS["delivery"][1]
        assert counterparty_risk._factor("delivery", -5, "negative")["points"] == 0

    def test_the_worst_imaginable_counterparty_still_fits_the_scale(self, session,
                                                                    world):
        vendor, contract = world
        v = vendor()
        for _ in range(20):
            contract(v, contract_value=10 ** 9, currency="INR",
                     clause_attributes=attrs(liability_capped=False,
                                             indemnity_direction="us_to_vendor"),
                     end_date=date.today() + timedelta(days=10))
        session.commit()
        profile = counterparty_risk.profile(session, v.id, None)
        for f in profile["factors"]:
            assert 0 <= f["points"] <= f["weight"], f
        assert profile["score"] <= counterparty_risk.MAX_SCORE
        assert profile["band"] == "high"

    def test_the_report_says_what_it_does_not_cover(self, session, world):
        """Nobody should read a low score as a clean bill of financial health —
        this installation has no network and cannot see their finances."""
        vendor, contract = world
        v = vendor()
        contract(v, contract_value=1000, currency="INR")
        session.commit()
        covers = counterparty_risk.profile(session, v.id, None)["covers"]
        assert "credit rating" in covers and "sanctions" in covers


class TestConcentration:
    def test_a_supplier_holding_everything_scores_the_full_weight(self, session, world,
                                                                  tag):
        vendor, contract = world
        v = vendor()
        contract(v, contract_value=10 ** 9, currency=f"C{tag[:2]}")
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "concentration")
        assert f["points"] == f["weight"]
        assert "100%" in f["detail"]

    def test_currencies_are_compared_separately(self, session, world, tag):
        """The rest of this application never adds currencies together, because
        there is no exchange rate here and a made-up total would be the number
        people quoted."""
        vendor, contract = world
        theirs, other = vendor(), vendor(name=f"Other-{tag}")
        currency = f"Z{tag[:2]}"
        contract(theirs, contract_value=100, currency=currency)
        contract(other, contract_value=10 ** 9, currency=f"Q{tag[:2]}")
        session.commit()
        f = factor_of(counterparty_risk.profile(session, theirs.id, None), "concentration")
        # Their whole share of *their* currency, unaffected by a bigger number
        # denominated in another one.
        assert f["points"] == f["weight"]
        assert currency in f["detail"]

    def test_a_counterparty_with_no_value_recorded_scores_nothing(self, session, world):
        vendor, contract = world
        v = vendor()
        contract(v, contract_value=None)
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "concentration")
        assert f["points"] == 0
        assert "No contracted value" in f["detail"]


class TestLegalTerms:
    def test_the_attributes_are_read_in_the_shape_they_are_stored(self, session, world):
        """The column wraps each attribute as {"value", "evidence"}. Read flat,
        `liability_capped is False` compares a dict and is quietly never true."""
        vendor, contract = world
        v = vendor()
        contract(v, contract_value=1000, currency="INR",
                 clause_attributes=attrs(liability_capped=False))
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "legal_terms")
        assert f["points"] > 0

    def test_each_kind_of_unfavourable_term_is_named(self, session, world):
        vendor, contract = world
        v = vendor()
        contract(v, contract_value=1000, currency="INR",
                 clause_attributes=attrs(liability_capped=False))
        contract(v, contract_value=1000, currency="INR",
                 clause_attributes=attrs(indemnity_direction="us_to_vendor"))
        contract(v, contract_value=1000, currency="INR",
                 clause_attributes=attrs(auto_renews=True, notice_days=120))
        session.commit()
        detail = factor_of(counterparty_risk.profile(session, v.id, None),
                           "legal_terms")["detail"]
        assert "liability uncapped" in detail
        assert "we indemnify them" in detail
        assert "auto-renewing" in detail

    def test_a_short_notice_evergreen_is_not_flagged(self, session, world):
        """Auto-renewal on 30 days' notice is a convenience, not a lock-in."""
        vendor, contract = world
        v = vendor()
        contract(v, contract_value=1000, currency="INR",
                 clause_attributes=attrs(auto_renews=True, notice_days=30))
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "legal_terms")
        assert f["points"] == 0

    def test_a_clean_book_scores_nothing_here(self, session, world):
        vendor, contract = world
        v = vendor()
        contract(v, contract_value=1000, currency="INR",
                 clause_attributes=attrs(liability_capped=True, notice_days=30))
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "legal_terms")
        assert f["points"] == 0 and "None of the" in f["detail"]


class TestDelivery:
    def _level(self, session, contract_row, readings):
        level = ServiceLevel(contract_id=contract_row.sr_no, name="Uptime",
                             target=99.5, direction="at_least", unit="%",
                             period="monthly", currency="INR")
        session.add(level)
        session.flush()
        for start, value, met in readings:
            session.add(ServiceLevelReading(
                service_level_id=level.id, period_start=start,
                period_end=start + timedelta(days=27), value=value, met=met,
                claim_status=ClaimStatus.CLAIMABLE if not met else ClaimStatus.NONE))
        session.flush()
        return level

    def test_a_counterparty_nobody_measures_scores_nothing_and_says_so(self, session,
                                                                       world):
        """Not "well". Absence of evidence is not evidence of good delivery, and
        a score that rewarded not measuring would tell people to stop."""
        vendor, contract = world
        v = vendor()
        contract(v, contract_value=1000, currency="INR")
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "delivery")
        assert f["points"] == 0
        assert "cannot be assessed" in f["detail"]

    def test_missed_periods_earn_points_and_are_counted(self, session, world):
        vendor, contract = world
        v = vendor()
        row = contract(v, contract_value=1000, currency="INR")
        self._level(session, row, [
            (date(2026, 1, 1), 99.9, True),
            (date(2026, 2, 1), 98.0, False),
            (date(2026, 3, 1), 97.0, False),
        ])
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "delivery")
        assert f["points"] > 0
        assert "2 of 3 measured periods" in f["detail"]
        assert "credit still to claim" in f["detail"]
        assert f["contracts"] == [row.sr_no]

    def test_a_supplier_who_meets_every_period_scores_nothing(self, session, world):
        vendor, contract = world
        v = vendor()
        row = contract(v, contract_value=1000, currency="INR")
        self._level(session, row, [(date(2026, 1, 1), 99.9, True),
                                   (date(2026, 2, 1), 99.8, True)])
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "delivery")
        assert f["points"] == 0


class TestCompliance:
    def test_nothing_on_file_is_reported_without_accusing_anybody(self, session, world):
        """It may be right for this counterparty, or nobody may have asked. The
        wording says both rather than picking one."""
        vendor, contract = world
        v = vendor()
        contract(v, contract_value=1000, currency="INR")
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "compliance")
        assert 0 < f["points"] < f["weight"]
        assert "nobody may have asked" in f["detail"]

    def test_an_expired_certificate_counts(self, session, world):
        vendor, contract = world
        v = vendor()
        contract(v, contract_value=1000, currency="INR")
        session.add(ComplianceDocument(
            vendor_id=v.id, doc_type="insurance", name="Public liability",
            expiry_date=date(2020, 1, 1)))
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "compliance")
        assert f["points"] == f["weight"]
        assert "Public liability" in f["detail"]

    def test_current_documents_score_nothing(self, session, world):
        vendor, contract = world
        v = vendor()
        contract(v, contract_value=1000, currency="INR")
        session.add(ComplianceDocument(
            vendor_id=v.id, doc_type="insurance", name="Public liability",
            expiry_date=date.today() + timedelta(days=300)))
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "compliance")
        assert f["points"] == 0 and "current" in f["detail"]

    def test_one_expiring_soon_is_less_than_one_expired(self, session, world, tag):
        vendor, contract = world
        expiring, expired = vendor(), vendor(name=f"Lapsed-{tag}")
        contract(expiring, contract_value=1000, currency="INR")
        contract(expired, contract_value=1000, currency="INR")
        session.add(ComplianceDocument(vendor_id=expiring.id, doc_type="insurance",
                                       name="Cover", expiry_date=date.today() + timedelta(days=10)))
        session.add(ComplianceDocument(vendor_id=expired.id, doc_type="insurance",
                                       name="Cover", expiry_date=date.today() - timedelta(days=10)))
        session.commit()
        soon = factor_of(counterparty_risk.profile(session, expiring.id, None), "compliance")
        gone = factor_of(counterparty_risk.profile(session, expired.id, None), "compliance")
        assert 0 < soon["points"] < gone["points"]


class TestObligations:
    def test_only_what_they_owe_us_counts_against_them(self, session, world):
        """An obligation of ours that has slipped is our failure. Scoring the
        counterparty for it would be unfair and, worse, uninformative."""
        vendor, contract = world
        v = vendor()
        row = contract(v, contract_value=1000, currency="INR")
        overdue = date.today() - timedelta(days=10)
        session.add(ContractMilestone(contract_id=row.sr_no, title="Their report",
                                      due_date=overdue, owner_party="counterparty",
                                      status=MilestoneStatus.PENDING))
        session.add(ContractMilestone(contract_id=row.sr_no, title="Our payment",
                                      due_date=overdue, owner_party="us",
                                      status=MilestoneStatus.PENDING))
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "obligations")
        assert f["points"] > 0
        assert "1 obligation(s) they owe us" in f["detail"]

    def test_a_completed_obligation_is_not_overdue(self, session, world):
        vendor, contract = world
        v = vendor()
        row = contract(v, contract_value=1000, currency="INR")
        session.add(ContractMilestone(
            contract_id=row.sr_no, title="Delivered late but delivered",
            due_date=date.today() - timedelta(days=30), owner_party="counterparty",
            status=MilestoneStatus.DONE))
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "obligations")
        assert f["points"] == 0


class TestContinuity:
    def test_contracts_ending_soon_are_exposure(self, session, world):
        vendor, contract = world
        v = vendor()
        row = contract(v, contract_value=1000, currency="INR",
                       end_date=date.today() + timedelta(days=30))
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "continuity")
        assert f["points"] > 0 and f["contracts"] == [row.sr_no]

    def test_a_distant_end_date_is_not(self, session, world):
        vendor, contract = world
        v = vendor()
        contract(v, contract_value=1000, currency="INR",
                 end_date=date.today() + timedelta(days=800))
        session.commit()
        f = factor_of(counterparty_risk.profile(session, v.id, None), "continuity")
        assert f["points"] == 0


class TestTheTypedRating:
    def test_a_persons_rating_is_never_overwritten(self, session, world):
        """Their judgement may rest on a conversation, a site visit or a
        regulator's letter — things this system will never hold."""
        vendor, contract = world
        v = vendor(risk_rating="high", risk_notes="Site visit found problems")
        contract(v, contract_value=1000, currency="INR",
                 clause_attributes=attrs(liability_capped=True))
        session.commit()
        profile = counterparty_risk.profile(session, v.id, None)
        session.expire_all()
        assert session.get(Vendor, v.id).risk_rating == "high"
        assert profile["stated_rating"] == "high"
        assert profile["risk_notes"] == "Site visit found problems"

    def test_a_disagreement_is_surfaced_rather_than_resolved(self, session, world):
        vendor, contract = world
        v = vendor(risk_rating="low")
        for _ in range(4):
            contract(v, contract_value=10 ** 9, currency="INR",
                     clause_attributes=attrs(liability_capped=False,
                                             indemnity_direction="us_to_vendor"),
                     end_date=date.today() + timedelta(days=20))
        session.commit()
        profile = counterparty_risk.profile(session, v.id, None)
        assert profile["band"] != "low"
        assert profile["disagrees"] is True

    def test_agreement_is_not_reported_as_a_disagreement(self, session, world):
        vendor, contract = world
        v = vendor(risk_rating="low")
        contract(v, contract_value=1, currency="INR",
                 clause_attributes=attrs(liability_capped=True))
        session.add(ComplianceDocument(vendor_id=v.id, doc_type="insurance", name="Cover",
                                       expiry_date=date.today() + timedelta(days=300)))
        session.commit()
        profile = counterparty_risk.profile(session, v.id, None)
        assert profile["band"] == "low" and profile["disagrees"] is False

    def test_no_rating_typed_is_not_a_disagreement(self, session, world):
        vendor, contract = world
        v = vendor()
        contract(v, contract_value=1000, currency="INR")
        session.commit()
        profile = counterparty_risk.profile(session, v.id, None)
        assert profile["stated_rating"] is None and profile["disagrees"] is False


class TestTheEndpoints:
    def test_a_profile_comes_back_with_its_workings(self, client, admin_headers,
                                                    session, world):
        vendor, contract = world
        v = vendor()
        contract(v, contract_value=1000, currency="INR",
                 clause_attributes=attrs(liability_capped=False))
        session.commit()
        body = client.get(f"/api/vendors/{v.id}/risk", headers=admin_headers).json()
        assert body["vendor_id"] == v.id
        assert body["max_score"] == counterparty_risk.MAX_SCORE
        assert {f["factor"] for f in body["factors"]} == set(counterparty_risk.FACTORS)
        assert body["band"] in ("low", "medium", "high")

    def test_an_unknown_counterparty_is_404(self, client, admin_headers):
        assert client.get("/api/vendors/99999999/risk",
                          headers=admin_headers).status_code == 404

    def test_the_portfolio_puts_the_worst_first(self, client, admin_headers, session,
                                                world, tag):
        """Named so alphabetical order is the opposite of risk order — sorted by
        name, this test would otherwise pass without the sort being there."""
        vendor, contract = world
        bad, good = vendor(name=f"Zulu-{tag}"), vendor(name=f"Alpha-{tag}")
        for _ in range(3):
            contract(bad, contract_value=10 ** 9, currency="INR",
                     clause_attributes=attrs(liability_capped=False,
                                             indemnity_direction="us_to_vendor"),
                     end_date=date.today() + timedelta(days=20))
        contract(good, contract_value=1, currency="INR",
                 clause_attributes=attrs(liability_capped=True))
        session.add(ComplianceDocument(vendor_id=good.id, doc_type="insurance", name="Cover",
                                       expiry_date=date.today() + timedelta(days=300)))
        session.commit()
        rows = client.get("/api/vendors/risk/portfolio",
                          headers=admin_headers).json()["counterparties"]
        scores = [r["score"] for r in rows]
        assert scores == sorted(scores, reverse=True)
        placing = {r["vendor"]: i for i, r in enumerate(rows)}
        assert placing[f"Zulu-{tag}"] < placing[f"Alpha-{tag}"]

    def test_a_contract_the_reader_may_not_see_does_not_count(self, client, session,
                                                              world, admin_headers, tag):
        """The profile is built from contracts, so it has to respect the same
        door — otherwise it becomes a way of inferring what is behind it."""
        from app.auth import hash_password
        from app.models import User, UserRole

        vendor, contract = world
        v = vendor()
        contract(v, contract_value=10 ** 9, currency="INR",
                 confidentiality="RESTRICTED",
                 clause_attributes=attrs(liability_capped=False))
        email = f"outsider-{tag}@example.com"
        session.add(User(email=email, name="Outsider",
                         hashed_password=hash_password("outsiderpass123"),
                         role=UserRole.VALIDATOR))
        session.commit()
        try:
            login = client.post("/api/auth/login",
                                json={"email": email, "password": "outsiderpass123"})
            client.cookies.clear()
            headers = {"Authorization": f"Bearer {login.json()['token']}"}
            mine = client.get(f"/api/vendors/{v.id}/risk", headers=admin_headers).json()
            theirs = client.get(f"/api/vendors/{v.id}/risk", headers=headers).json()
            assert factor_of(mine, "legal_terms")["points"] > 0
            assert factor_of(theirs, "legal_terms")["points"] == 0
            assert theirs["contract_count"] == 0
        finally:
            from datetime import datetime, timezone
            user = session.query(User).filter(User.email == email).one()
            user.deleted_at = datetime.now(timezone.utc)
            user.is_active = False
            session.commit()
