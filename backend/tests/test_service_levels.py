"""Service credits and value leakage (R14).

A contract's service levels were text. The register could find "99.5% uptime" in
a document and could not answer the question that follows it — did the vendor
deliver, and if not, what do they owe us? Nobody asked, because asking meant
reading the clause, working the credit out by hand, and then discovering the
claim window had closed.

Two things are being tested here, and the second is the one that matters.

The arithmetic has to be *right*, because a service credit is a claim made
against a counterparty who will check it. Taking the first matching tier instead
of the worst under-claims by exactly the amount that makes a bad month bad; a
percentage with no fee behind it is not money; and a reading exactly at target
is a promise kept, not a breach.

And the findings have to be *true*. A leakage report that flags every properly
renewed contract is read once. So the tests below spend as much effort on what
must not be reported — the contract that was renewed, the final invoice inside
the trailing window, the currency that cannot be compared — as on what must.
"""
import uuid
from datetime import date, timedelta
from decimal import Decimal

import pytest

from app.models import (
    ClaimStatus,
    Contract,
    ContractMilestone,
    ContractStatus,
    LifecycleStatus,
    PaymentScheduleItem,
    PaymentStatus,
    ServiceLevel,
    ServiceLevelReading,
)
from app.services import leakage, service_levels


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


@pytest.fixture
def contracts(session, tag):
    """Contracts made for one test and retired at the end of it."""
    made = []

    def _make(**kwargs):
        kwargs.setdefault("status", ContractStatus.VALIDATED)
        kwargs.setdefault("vendor_name_raw", f"Vendor-{tag}")
        kwargs.setdefault("contract_type", "MSA")
        row = Contract(**kwargs)
        session.add(row)
        session.flush()
        made.append(row.sr_no)
        return row

    yield _make

    # Discard anything the test flushed but never committed first. Without it
    # the cleanup commit would flush a pending reading *after* its service level
    # had been deleted — which SQLite tolerates and Postgres, holding the
    # foreign key, rightly refuses.
    session.rollback()
    for sr in made:
        level_ids = [lv.id for lv in session.query(ServiceLevel)
                     .filter(ServiceLevel.contract_id == sr).all()]
        if level_ids:
            (session.query(ServiceLevelReading)
             .filter(ServiceLevelReading.service_level_id.in_(level_ids)).delete(
                 synchronize_session=False))
        session.query(ServiceLevel).filter(ServiceLevel.contract_id == sr).delete()
        session.query(ContractMilestone).filter(
            ContractMilestone.contract_id == sr).delete()
        session.query(PaymentScheduleItem).filter(
            PaymentScheduleItem.contract_id == sr).delete()
        session.query(Contract).filter(Contract.renews_contract_id == sr).update(
            {"renews_contract_id": None}, synchronize_session=False)
        session.query(Contract).filter(Contract.sr_no == sr).delete()
    session.commit()


def _attrs(**values):
    """Clause attributes in the shape the extractor writes them.

    Each one carries the sentence it came from, because an unverifiable number
    in a compliance filter is worse than no number — so the value lives under a
    "value" key and a reader that forgets compares a dict.
    """
    return {k: {"value": v, "evidence": f"…{k} clause…"} for k, v in values.items()}


def level_for(contract, **kwargs):
    defaults = dict(
        name="Platform availability", metric="uptime_pct", unit="%", target=99.5,
        direction="at_least", period="monthly", currency="INR",
        credit_tiers=[{"threshold": 99.5, "credit_pct": 5},
                      {"threshold": 99.0, "credit_pct": 10},
                      {"threshold": 98.0, "credit_pct": 25}],
        period_fee=100000, claim_window_days=30,
    )
    defaults.update(kwargs)
    return ServiceLevel(contract_id=contract.sr_no, **defaults)


# ---------------------------------------------------------------------------
# The arithmetic
# ---------------------------------------------------------------------------

class TestWasTheCommitmentMet:
    def test_uptime_must_reach_the_target(self):
        level = ServiceLevel(name="up", target=99.5, direction="at_least", unit="%")
        assert service_levels.met(level, 99.9) is True
        assert service_levels.met(level, 99.1) is False

    def test_a_response_time_must_stay_under_it(self):
        """Direction is stated rather than guessed. A four-hour response target
        met in two hours would otherwise read as a breach — and it is exactly
        the metrics that matter that are written this way round."""
        level = ServiceLevel(name="resp", target=4, direction="at_most", unit="hours")
        assert service_levels.met(level, 2) is True
        assert service_levels.met(level, 6) is False

    def test_exactly_on_target_is_a_promise_kept(self):
        """"At least 99.5%" is honoured by 99.5%. Reading that as a breach
        invents claims that get argued and lost."""
        up = ServiceLevel(name="up", target=99.5, direction="at_least")
        down = ServiceLevel(name="resp", target=4, direction="at_most")
        assert service_levels.met(up, 99.5) is True
        assert service_levels.met(down, 4) is True

    def test_an_unknown_metric_defaults_to_at_least(self):
        assert service_levels.normalise_direction(None, "something_new") == "at_least"
        assert service_levels.normalise_direction(None, "response_hours") == "at_most"
        assert service_levels.normalise_direction("at_most", "uptime_pct") == "at_most"


class TestWhatABreachEarns:
    def test_the_worst_tier_wins_not_the_first(self, session, contracts):
        """Credit tables are a ladder and a bad month satisfies every rung.

        The contract means the largest. Taking the first match would under-claim
        by exactly the amount that makes a bad month worth claiming for.
        """
        level = level_for(contracts())
        assert service_levels.credit_pct_for(level, 99.2) == 5
        assert service_levels.credit_pct_for(level, 98.7) == 10
        assert service_levels.credit_pct_for(level, 97.0) == 25

    def test_a_met_period_earns_nothing(self, session, contracts):
        level = level_for(contracts())
        assert service_levels.credit_pct_for(level, 99.9) == 0

    def test_tiers_read_the_other_way_for_an_at_most_target(self, session, contracts):
        level = level_for(contracts(), metric="response_hours", unit="hours", target=4,
                          direction="at_most",
                          credit_tiers=[{"threshold": 4, "credit_pct": 5},
                                        {"threshold": 8, "credit_pct": 20}])
        assert service_levels.credit_pct_for(level, 6) == 5
        assert service_levels.credit_pct_for(level, 12) == 20
        assert service_levels.credit_pct_for(level, 3) == 0

    def test_a_percentage_becomes_money_only_when_a_fee_is_known(self, session, contracts):
        """A percentage with no fee behind it is not money, and putting it in a
        recovery total would produce a figure nobody can invoice."""
        priced = level_for(contracts(), period_fee=100000)
        unpriced = level_for(contracts(), period_fee=None)
        assert service_levels.credit_amount_for(priced, 10) == Decimal("10000.00")
        assert service_levels.credit_amount_for(unpriced, 10) is None

    def test_the_amount_is_rounded_to_the_currency(self, session, contracts):
        level = level_for(contracts(), period_fee=1000.05)
        assert service_levels.credit_amount_for(level, 7.5) == Decimal("75.00")

    def test_an_unreadable_tier_earns_nothing_rather_than_a_guess(self):
        """Inventing a credit percentage is how a claim is made for the wrong
        amount and the whole exercise loses credibility."""
        assert service_levels.clean_tiers([{"threshold": "x", "credit_pct": 5}]) == []
        assert service_levels.clean_tiers([{"credit_pct": 5}]) == []
        assert service_levels.clean_tiers([{"threshold": 99, "credit_pct": 250}]) == []
        assert service_levels.clean_tiers("not a list") == []
        assert service_levels.clean_tiers(
            [{"threshold": 99, "credit_pct": 5}, "junk"]) == [{"threshold": 99.0, "credit_pct": 5.0}]


class TestPeriods:
    def test_two_dates_in_one_month_are_one_period(self):
        """Otherwise the same month recorded by two people twice would count the
        credit twice."""
        assert (service_levels.period_bounds("monthly", date(2026, 3, 9))
                == service_levels.period_bounds("monthly", date(2026, 3, 28)))

    def test_a_month_runs_to_its_real_last_day(self):
        assert service_levels.period_bounds("monthly", date(2026, 2, 10)) == (
            date(2026, 2, 1), date(2026, 2, 28))
        assert service_levels.period_bounds("monthly", date(2024, 2, 10))[1] == date(2024, 2, 29)
        assert service_levels.period_bounds("monthly", date(2026, 12, 3))[1] == date(2026, 12, 31)

    def test_quarters_and_years(self):
        assert service_levels.period_bounds("quarterly", date(2026, 5, 20)) == (
            date(2026, 4, 1), date(2026, 6, 30))
        assert service_levels.period_bounds("annual", date(2026, 7, 1)) == (
            date(2026, 1, 1), date(2026, 12, 31))

    def test_the_claim_deadline_comes_from_the_contract(self, session, contracts):
        level = level_for(contracts(), claim_window_days=30)
        assert service_levels.claim_deadline(level, date(2026, 3, 31)) == date(2026, 4, 30)
        open_ended = level_for(contracts(), claim_window_days=None)
        assert service_levels.claim_deadline(open_ended, date(2026, 3, 31)) is None


# ---------------------------------------------------------------------------
# Recording what happened
# ---------------------------------------------------------------------------

class TestRecordingAPeriod:
    def test_a_met_period_records_no_claim(self, session, contracts):
        level = level_for(contracts())
        session.add(level)
        session.flush()
        row = service_levels.record_reading(session, level, date(2026, 3, 1), 99.9)
        assert row.met is True
        assert row.credit_amount is None
        assert row.claim_status is ClaimStatus.NONE
        assert row.claim_by is None

    def test_a_breach_is_priced_and_given_a_deadline(self, session, contracts):
        level = level_for(contracts())
        session.add(level)
        session.flush()
        row = service_levels.record_reading(session, level, date(2026, 3, 14), 98.7)
        assert row.met is False
        assert row.credit_pct == 10
        assert Decimal(str(row.credit_amount)) == Decimal("10000.00")
        assert row.currency == "INR"
        assert row.claim_status is ClaimStatus.CLAIMABLE
        assert row.claim_by == date(2026, 4, 30)

    def test_a_breach_with_no_fee_is_still_claimable(self, session, contracts):
        """The entitlement is real even when this register cannot put a number
        on it — and the report says so rather than inventing one."""
        level = level_for(contracts(), period_fee=None)
        session.add(level)
        session.flush()
        row = service_levels.record_reading(session, level, date(2026, 3, 1), 98.7)
        assert row.claim_status is ClaimStatus.CLAIMABLE
        assert row.credit_pct == 10 and row.credit_amount is None

    def test_a_breach_with_no_tiers_earns_nothing_but_is_recorded(self, session, contracts):
        """Evidence for the renewal conversation, even when it buys nothing."""
        level = level_for(contracts(), credit_tiers=[])
        session.add(level)
        session.flush()
        row = service_levels.record_reading(session, level, date(2026, 3, 1), 90.0)
        assert row.met is False and row.claim_status is ClaimStatus.NONE

    def test_a_correction_replaces_rather_than_adds(self, session, contracts):
        """Two rows for one month would claim the credit twice."""
        level = level_for(contracts())
        session.add(level)
        session.flush()
        service_levels.record_reading(session, level, date(2026, 3, 1), 98.7)
        session.flush()
        service_levels.record_reading(session, level, date(2026, 3, 20), 99.8)
        session.flush()
        rows = (session.query(ServiceLevelReading)
                .filter(ServiceLevelReading.service_level_id == level.id).all())
        assert len(rows) == 1
        assert rows[0].met is True and rows[0].claim_status is ClaimStatus.NONE

    def test_a_settled_credit_cannot_be_quietly_recalculated(self, session, contracts):
        """Once claimed, the number is what was invoiced. Recomputing it would
        leave the register disagreeing with the counterparty and nobody knowing
        which figure was real."""
        level = level_for(contracts())
        session.add(level)
        session.flush()
        row = service_levels.record_reading(session, level, date(2026, 3, 1), 98.7)
        session.flush()
        service_levels.set_claim(session, row, "CLAIMED", reference="CN-8891")
        session.flush()
        with pytest.raises(service_levels.ServiceLevelError) as exc:
            service_levels.record_reading(session, level, date(2026, 3, 1), 99.9)
        assert "already been claimed" in str(exc.value)


class TestABreachBecomesSomebodysJob:
    """The step that actually recovers the money. A leakage report is read
    quarterly at best; an obligation is chased by the reminder run."""

    def test_a_breach_raises_an_obligation_with_the_claim_date(self, session, contracts):
        contract = contracts()
        level = level_for(contract)
        session.add(level)
        session.flush()
        row = service_levels.record_reading(session, level, date(2026, 3, 1), 98.7)
        session.flush()
        service_levels.raise_claim_obligation(session, level, row)
        session.flush()
        duty = (session.query(ContractMilestone)
                .filter(ContractMilestone.contract_id == contract.sr_no).one())
        assert duty.due_date == date(2026, 4, 30)
        assert duty.obligation_type == "sla" and duty.owner_party == "us"
        assert "10000" in duty.description

    def test_a_met_period_raises_nothing(self, session, contracts):
        contract = contracts()
        level = level_for(contract)
        session.add(level)
        session.flush()
        row = service_levels.record_reading(session, level, date(2026, 3, 1), 99.9)
        session.flush()
        assert service_levels.raise_claim_obligation(session, level, row) is None
        assert (session.query(ContractMilestone)
                .filter(ContractMilestone.contract_id == contract.sr_no).count() == 0)

    def test_recording_the_same_month_twice_does_not_raise_it_twice(self, session, contracts):
        contract = contracts()
        level = level_for(contract)
        session.add(level)
        session.flush()
        for _ in range(2):
            row = service_levels.record_reading(session, level, date(2026, 3, 1), 98.7)
            session.flush()
            service_levels.raise_claim_obligation(session, level, row)
            session.flush()
        assert (session.query(ContractMilestone)
                .filter(ContractMilestone.contract_id == contract.sr_no).count() == 1)


class TestSettlingACredit:
    @pytest.fixture
    def breach(self, session, contracts):
        level = level_for(contracts())
        session.add(level)
        session.flush()
        row = service_levels.record_reading(session, level, date(2026, 3, 1), 98.7)
        session.flush()
        return row

    def test_claiming_records_the_reference_and_when(self, session, breach):
        service_levels.set_claim(session, breach, "CLAIMED", reference="CN-8891")
        assert breach.claim_status is ClaimStatus.CLAIMED
        assert breach.claim_reference == "CN-8891" and breach.claimed_at is not None

    def test_waiving_without_a_reason_is_refused(self, session, breach):
        """Waiving is giving money away. An unexplained one is the entry an
        auditor asks about, and the answer belongs in the record."""
        with pytest.raises(service_levels.ServiceLevelError):
            service_levels.set_claim(session, breach, "WAIVED")
        assert breach.claim_status is ClaimStatus.CLAIMABLE

    def test_waiving_with_a_reason_is_recorded(self, session, breach):
        service_levels.set_claim(session, breach, "WAIVED",
                                 reason="Traded against the renewal discount")
        assert breach.claim_status is ClaimStatus.WAIVED
        assert "renewal discount" in breach.waived_reason

    def test_a_period_that_earned_nothing_cannot_be_claimed(self, session, contracts):
        level = level_for(contracts())
        session.add(level)
        session.flush()
        row = service_levels.record_reading(session, level, date(2026, 3, 1), 99.9)
        session.flush()
        with pytest.raises(service_levels.ServiceLevelError):
            service_levels.set_claim(session, row, "CLAIMED")


class TestTheWindowClosing:
    def test_a_credit_past_its_window_becomes_lost_not_claimable(self, session, contracts):
        """Recorded as a state change rather than worked out at read time: "we
        lost this much last year" is a sentence somebody answers for, and it
        must not re-derive itself into a different number next quarter."""
        level = level_for(contracts())
        session.add(level)
        session.flush()
        row = service_levels.record_reading(session, level, date(2026, 3, 1), 98.7)
        session.flush()
        moved = service_levels.expire_overdue(session, today=date(2026, 5, 1))
        assert moved >= 1
        assert row.claim_status is ClaimStatus.EXPIRED

    def test_a_credit_inside_its_window_is_left_alone(self, session, contracts):
        level = level_for(contracts())
        session.add(level)
        session.flush()
        row = service_levels.record_reading(session, level, date(2026, 3, 1), 98.7)
        session.flush()
        service_levels.expire_overdue(session, today=date(2026, 4, 2))
        assert row.claim_status is ClaimStatus.CLAIMABLE

    def test_a_credit_with_no_window_never_expires(self, session, contracts):
        level = level_for(contracts(), claim_window_days=None)
        session.add(level)
        session.flush()
        row = service_levels.record_reading(session, level, date(2020, 3, 1), 98.7)
        session.flush()
        service_levels.expire_overdue(session, today=date(2026, 5, 1))
        assert row.claim_status is ClaimStatus.CLAIMABLE

    def test_a_credit_already_claimed_is_not_expired(self, session, contracts):
        level = level_for(contracts())
        session.add(level)
        session.flush()
        row = service_levels.record_reading(session, level, date(2026, 3, 1), 98.7)
        session.flush()
        service_levels.set_claim(session, row, "CLAIMED", reference="CN-1")
        session.flush()
        service_levels.expire_overdue(session, today=date(2027, 1, 1))
        assert row.claim_status is ClaimStatus.CLAIMED


# ---------------------------------------------------------------------------
# Leakage
# ---------------------------------------------------------------------------

class TestUnclaimedCredits:
    def test_still_claimable_and_already_lost_are_reported_apart(self, session, contracts):
        """They call for different responses: one is an invoice to raise this
        week, the other is a process to change."""
        open_contract = contracts(contract_value=500000, currency="INR")
        lost_contract = contracts(contract_value=500000, currency="INR")
        for contract, when in ((open_contract, date(2026, 3, 1)),
                               (lost_contract, date(2020, 3, 1))):
            level = level_for(contract)
            session.add(level)
            session.flush()
            service_levels.record_reading(session, level, when, 98.7)
        session.flush()
        service_levels.expire_overdue(session, today=date(2026, 4, 2))
        session.commit()

        report = leakage.report(session, None)
        mine = {r["sr_no"]: r for r in report["findings"]}
        assert mine[open_contract.sr_no]["category"] == "unclaimed_credit"
        assert mine[lost_contract.sr_no]["category"] == "expired_credit"
        assert mine[open_contract.sr_no]["act_by"] == "2026-04-30"

    def test_a_claimed_credit_is_not_leakage(self, session, contracts):
        contract = contracts(contract_value=500000, currency="INR")
        level = level_for(contract)
        session.add(level)
        session.flush()
        row = service_levels.record_reading(session, level, date(2026, 3, 1), 98.7)
        session.flush()
        service_levels.set_claim(session, row, "CLAIMED", reference="CN-2")
        session.commit()
        found = {r["sr_no"] for r in leakage.findings(session, None)}
        assert contract.sr_no not in found

    def test_a_credit_with_no_amount_says_so_rather_than_guessing(self, session, contracts):
        contract = contracts(contract_value=500000, currency="INR")
        level = level_for(contract, period_fee=None)
        session.add(level)
        session.flush()
        service_levels.record_reading(session, level, date(2026, 3, 1), 98.7)
        session.commit()
        row = next(r for r in leakage.findings(session, None)
                   if r["sr_no"] == contract.sr_no)
        assert row["amount"] is None
        assert "no period fee is recorded" in row["detail"]


class TestAutoRenewalsThatRolled:
    def _auto_renewing(self, contracts, **kwargs):
        today = date.today()
        defaults = dict(
            contract_value=250000, currency="INR",
            end_date=today + timedelta(days=30),
            # The shape the extractor actually writes: each attribute is
            # {"value": …, "evidence": …}. Building a flat dict here would test
            # a column shape production never produces.
            clause_attributes=_attrs(auto_renews=True, notice_days=90),
        )
        defaults.update(kwargs)
        return contracts(**defaults)

    def test_a_closed_notice_window_with_no_decision_is_reported(self, session, contracts):
        contract = self._auto_renewing(contracts)
        session.commit()
        row = next(r for r in leakage.findings(session, None)
                   if r["sr_no"] == contract.sr_no)
        assert row["category"] == "missed_notice"
        assert "90 days' notice" in row["detail"]

    def test_no_amount_is_claimed_for_it(self, session, contracts):
        """The cost is another term of a contract somebody might not have
        wanted. It is not on any invoice, so it is not added to a recovery
        total it does not belong in."""
        contract = self._auto_renewing(contracts)
        session.commit()
        row = next(r for r in leakage.findings(session, None)
                   if r["sr_no"] == contract.sr_no)
        assert row["amount"] is None
        assert "250000" in row["detail"]

    def test_a_window_still_open_is_not_reported(self, session, contracts):
        contract = self._auto_renewing(
            contracts, end_date=date.today() + timedelta(days=200))
        session.commit()
        assert contract.sr_no not in {r["sr_no"] for r in leakage.findings(session, None)}

    def test_a_contract_that_does_not_auto_renew_is_not_reported(self, session, contracts):
        contract = self._auto_renewing(
            contracts, clause_attributes=_attrs(auto_renews=False, notice_days=90))
        session.commit()
        assert contract.sr_no not in {r["sr_no"] for r in leakage.findings(session, None)}

    def test_a_decision_already_taken_is_not_reported(self, session, contracts):
        """A report that flags every properly managed contract is read once."""
        renewed = self._auto_renewing(contracts)
        renewed.lifecycle_status = LifecycleStatus.RENEWED
        terminated = self._auto_renewing(contracts)
        terminated.lifecycle_status = LifecycleStatus.TERMINATED
        session.commit()
        found = {r["sr_no"] for r in leakage.findings(session, None)}
        assert renewed.sr_no not in found and terminated.sr_no not in found

    def test_a_successor_contract_counts_as_the_decision(self, session, contracts):
        original = self._auto_renewing(contracts)
        contracts(renews_contract_id=original.sr_no,
                  start_date=date.today(), end_date=date.today() + timedelta(days=365))
        session.commit()
        assert original.sr_no not in {r["sr_no"] for r in leakage.findings(session, None)}

    def test_the_attributes_are_read_in_the_shape_they_are_stored(self, session,
                                                                  contracts):
        """Regression: the column wraps every attribute as {"value", "evidence"}
        and this once read it flat, so `auto_renews` compared a dict against
        True and the check silently never fired on real data.
        """
        from app.services.clause_attributes import extract_attributes

        real = extract_attributes(
            "The term shall automatically renew for successive one-year periods "
            "unless either party gives 90 days notice of termination.")
        assert real.get("auto_renews", {}).get("value") is True
        contract = self._auto_renewing(contracts, clause_attributes=real)
        session.commit()
        assert contract.sr_no in {r["sr_no"] for r in leakage.findings(session, None)}

    def test_something_long_past_is_history_not_a_finding(self, session, contracts):
        contract = self._auto_renewing(
            contracts, end_date=date.today() - timedelta(days=500))
        session.commit()
        assert contract.sr_no not in {r["sr_no"] for r in leakage.findings(session, None)}


class TestPayingAfterTheContractEnded:
    def test_an_invoice_well_past_the_end_date_is_reported(self, session, contracts):
        contract = contracts(contract_value=500000, currency="INR",
                             end_date=date(2026, 3, 31))
        session.add(PaymentScheduleItem(
            contract_id=contract.sr_no, amount=40000, currency="INR",
            status=PaymentStatus.PAID, paid_date=date(2026, 8, 1),
            invoice_reference="INV-4471"))
        session.commit()
        row = next(r for r in leakage.findings(session, None)
                   if r["sr_no"] == contract.sr_no)
        assert row["category"] == "payment_after_expiry"
        assert row["amount"] == 40000
        assert "INV-4471" in row["detail"]

    def test_a_final_invoice_just_after_the_end_is_not_reported(self, session, contracts):
        """A last invoice for work done inside the term is normal, and flagging
        it would put the report's judgement in question everywhere else."""
        contract = contracts(contract_value=500000, currency="INR",
                             end_date=date(2026, 3, 31))
        session.add(PaymentScheduleItem(
            contract_id=contract.sr_no, amount=40000, currency="INR",
            status=PaymentStatus.PAID, paid_date=date(2026, 4, 20),
            invoice_reference="INV-FINAL"))
        session.commit()
        assert contract.sr_no not in {r["sr_no"] for r in leakage.findings(session, None)}

    def test_a_renewal_covering_the_date_is_not_reported(self, session, contracts):
        original = contracts(contract_value=500000, currency="INR",
                             end_date=date(2026, 3, 31))
        contracts(renews_contract_id=original.sr_no,
                  start_date=date(2026, 4, 1), end_date=date(2027, 3, 31))
        session.add(PaymentScheduleItem(
            contract_id=original.sr_no, amount=40000, currency="INR",
            status=PaymentStatus.PAID, paid_date=date(2026, 8, 1)))
        session.commit()
        assert original.sr_no not in {r["sr_no"] for r in leakage.findings(session, None)}

    def test_a_scheduled_line_is_not_money_out_of_the_door(self, session, contracts):
        contract = contracts(contract_value=500000, currency="INR",
                             end_date=date(2026, 3, 31))
        session.add(PaymentScheduleItem(
            contract_id=contract.sr_no, amount=40000, currency="INR",
            status=PaymentStatus.SCHEDULED, due_date=date(2026, 8, 1)))
        session.commit()
        rows = [r for r in leakage.findings(session, None)
                if r["sr_no"] == contract.sr_no and r["category"] == "payment_after_expiry"]
        assert rows == []


class TestSpendingAboveTheContract:
    def test_billing_past_the_contract_value_is_reported_as_the_excess(self, session,
                                                                       contracts):
        contract = contracts(contract_value=100000, currency="INR")
        for amount in (60000, 70000):
            session.add(PaymentScheduleItem(
                contract_id=contract.sr_no, amount=amount, currency="INR",
                status=PaymentStatus.PAID, paid_date=date(2026, 2, 1)))
        session.commit()
        row = next(r for r in leakage.findings(session, None)
                   if r["sr_no"] == contract.sr_no and r["category"] == "overspend")
        assert row["amount"] == 30000

    def test_billing_within_the_value_is_not_reported(self, session, contracts):
        contract = contracts(contract_value=100000, currency="INR")
        session.add(PaymentScheduleItem(
            contract_id=contract.sr_no, amount=100000, currency="INR",
            status=PaymentStatus.PAID, paid_date=date(2026, 2, 1)))
        session.commit()
        assert contract.sr_no not in {r["sr_no"] for r in leakage.findings(session, None)}

    def test_a_different_currency_is_not_compared(self, session, contracts):
        """Subtracting dollars from rupees is arithmetic on two unrelated
        numbers, and this install has no exchange rate to make it one."""
        contract = contracts(contract_value=100000, currency="INR")
        session.add(PaymentScheduleItem(
            contract_id=contract.sr_no, amount=900000, currency="USD",
            status=PaymentStatus.PAID, paid_date=date(2026, 2, 1)))
        session.commit()
        rows = [r for r in leakage.findings(session, None)
                if r["sr_no"] == contract.sr_no and r["category"] == "overspend"]
        assert rows == []


class TestTheReport:
    def test_totals_are_kept_per_currency(self, session, contracts):
        """One number mixing rupees and dollars is worse than two honest ones."""
        rupees = contracts(contract_value=100000, currency="INR", end_date=date(2026, 3, 31))
        dollars = contracts(contract_value=1000, currency="USD", end_date=date(2026, 3, 31))
        session.add(PaymentScheduleItem(
            contract_id=rupees.sr_no, amount=150000, currency="INR",
            status=PaymentStatus.PAID, paid_date=date(2026, 2, 1)))
        session.add(PaymentScheduleItem(
            contract_id=dollars.sr_no, amount=1500, currency="USD",
            status=PaymentStatus.PAID, paid_date=date(2026, 2, 1)))
        session.commit()
        report = leakage.report(session, None)
        overspend = next(s for s in report["summary"] if s["category"] == "overspend")
        amounts = {a["currency"]: a["amount"] for a in overspend["amounts"]}
        assert amounts["INR"] >= 50000 and amounts["USD"] >= 500

    def test_recoverable_and_already_lost_are_separate_totals(self, session, contracts):
        open_one = contracts(contract_value=500000, currency="INR")
        lost_one = contracts(contract_value=500000, currency="INR")
        for contract, when in ((open_one, date(2026, 3, 1)), (lost_one, date(2020, 3, 1))):
            level = level_for(contract)
            session.add(level)
            session.flush()
            service_levels.record_reading(session, level, when, 98.7)
        session.flush()
        service_levels.expire_overdue(session, today=date(2026, 4, 2))
        session.commit()
        report = leakage.report(session, None)
        assert any(a["amount"] >= 10000 for a in report["recoverable"])
        assert any(a["amount"] >= 10000 for a in report["already_lost"])

    def test_every_category_explains_what_to_do_about_it(self, session, contracts):
        contract = contracts(contract_value=100000, currency="INR")
        session.add(PaymentScheduleItem(
            contract_id=contract.sr_no, amount=150000, currency="INR",
            status=PaymentStatus.PAID, paid_date=date(2026, 2, 1)))
        session.commit()
        report = leakage.report(session, None)
        for row in report["summary"]:
            assert row["label"] and row["meaning"]

    def test_a_finding_names_the_contract_and_the_evidence(self, session, contracts):
        """"£240,000 of estimated leakage" persuades nobody; an invoice number
        and a date get acted on the same afternoon."""
        contract = contracts(contract_value=100000, currency="INR",
                             end_date=date(2026, 3, 31))
        session.add(PaymentScheduleItem(
            contract_id=contract.sr_no, amount=40000, currency="INR",
            status=PaymentStatus.PAID, paid_date=date(2026, 9, 1),
            invoice_reference="INV-9001"))
        session.commit()
        row = next(r for r in leakage.findings(session, None)
                   if r["sr_no"] == contract.sr_no and r["category"] == "payment_after_expiry")
        assert row["vendor"] and "INV-9001" in row["detail"]
        assert "31 Mar 2026" in row["detail"]


# ---------------------------------------------------------------------------
# Over HTTP
# ---------------------------------------------------------------------------

class TestTheEndpoints:
    def test_a_validator_records_a_level_and_a_period(self, client, admin_headers,
                                                      session, contracts):
        contract = contracts(contract_value=500000, currency="INR")
        session.commit()
        made = client.post(f"/api/contracts/{contract.sr_no}/service-levels",
                           headers=admin_headers, json={
                               "name": "Availability", "target": 99.5, "period": "monthly",
                               "credit_tiers": [{"threshold": 99.5, "credit_pct": 5},
                                                {"threshold": 99.0, "credit_pct": 10}],
                               "period_fee": 100000, "claim_window_days": 30})
        assert made.status_code == 201, made.text
        level_id = made.json()["id"]

        reading = client.post(f"/api/service-levels/{level_id}/readings",
                              headers=admin_headers,
                              json={"period_start": "2026-03-10", "value": 98.9})
        assert reading.status_code == 201, reading.text
        body = reading.json()
        assert body["met"] is False and body["credit_amount"] == 10000.0
        assert body["claim_status"] == "CLAIMABLE"
        assert body["obligation_raised"] is True

        listed = client.get(f"/api/contracts/{contract.sr_no}/service-levels",
                            headers=admin_headers).json()
        assert listed["levels"][0]["readings"][0]["value"] == 98.9
        assert any(m["metric"] == "uptime_pct" for m in listed["metrics"])

    def test_a_claim_can_be_settled_over_http(self, client, admin_headers, session,
                                              contracts):
        contract = contracts(contract_value=500000, currency="INR")
        session.commit()
        level_id = client.post(f"/api/contracts/{contract.sr_no}/service-levels",
                               headers=admin_headers,
                               json={"name": "Availability", "target": 99.5,
                                     "credit_tiers": [{"threshold": 99.5, "credit_pct": 5}],
                                     "period_fee": 100000}).json()["id"]
        reading = client.post(f"/api/service-levels/{level_id}/readings",
                              headers=admin_headers,
                              json={"period_start": "2026-03-10", "value": 99.0}).json()
        settled = client.patch(f"/api/readings/{reading['id']}/claim",
                               headers=admin_headers,
                               json={"status": "CLAIMED", "reference": "CN-77"})
        assert settled.status_code == 200
        assert settled.json()["claim_status"] == "CLAIMED"

        refused = client.patch(f"/api/readings/{reading['id']}/claim",
                               headers=admin_headers, json={"status": "WAIVED"})
        assert refused.status_code == 400

    def test_a_service_level_is_as_confidential_as_its_contract(self, client, session,
                                                                contracts, admin_headers,
                                                                tag):
        """It states the contract's commercial terms — the fee, the penalties —
        so it cannot be readable by somebody the contract is not."""
        from app.auth import hash_password
        from app.models import User, UserRole

        contract = contracts(contract_value=100000, currency="INR",
                             confidentiality="RESTRICTED")
        session.add(PaymentScheduleItem(
            contract_id=contract.sr_no, amount=180000, currency="INR",
            status=PaymentStatus.PAID, paid_date=date(2026, 2, 1)))
        session.commit()
        level_id = client.post(f"/api/contracts/{contract.sr_no}/service-levels",
                               headers=admin_headers,
                               json={"name": "Availability", "target": 99.5}).json()["id"]
        email = f"outsider-{tag}@example.com"
        # A validator, so the role check passes and what refuses them is the
        # record-level check this test is about.
        session.add(User(email=email, name="Outsider",
                         hashed_password=hash_password("outsiderpass123"),
                         role=UserRole.VALIDATOR))
        session.commit()
        try:
            login = client.post("/api/auth/login",
                                json={"email": email, "password": "outsiderpass123"})
            client.cookies.clear()
            headers = {"Authorization": f"Bearer {login.json()['token']}"}
            assert client.get(f"/api/contracts/{contract.sr_no}/service-levels",
                              headers=headers).status_code == 404
            # 404 rather than 403: confirming it exists is itself a disclosure.
            assert client.post(f"/api/service-levels/{level_id}/readings",
                               headers=headers,
                               json={"period_start": "2026-03-01",
                                     "value": 98.0}).status_code == 404
            # The contract has a real finding against it, so this says
            # something: an empty report would pass whatever the filter did.
            mine = client.get("/api/leakage", headers=admin_headers).json()
            assert contract.sr_no in {r["sr_no"] for r in mine["findings"]}
            theirs = client.get("/api/leakage", headers=headers).json()
            assert contract.sr_no not in {r["sr_no"] for r in theirs["findings"]}
        finally:
            from datetime import datetime, timezone
            user = session.query(User).filter(User.email == email).one()
            user.deleted_at = datetime.now(timezone.utc)
            user.is_active = False
            session.commit()

    def test_the_report_exports(self, client, admin_headers, session, contracts):
        contract = contracts(contract_value=100000, currency="INR")
        session.add(PaymentScheduleItem(
            contract_id=contract.sr_no, amount=180000, currency="INR",
            status=PaymentStatus.PAID, paid_date=date(2026, 2, 1)))
        session.commit()
        res = client.get("/api/leakage/export.csv", headers=admin_headers)
        assert res.status_code == 200
        assert res.headers["content-type"].startswith("text/csv")
        lines = res.text.strip().splitlines()
        assert lines[0].startswith("sr_no,vendor")
        assert any(str(contract.sr_no) in line and "overspend" in line for line in lines)
