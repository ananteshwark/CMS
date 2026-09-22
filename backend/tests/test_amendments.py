"""Amendments as changes to a contract, rather than attachments beside it.

The register used to answer "what is this contract worth after three
amendments" with the original figure, because an amendment was a PDF stapled to
the record. These tests are mostly about the three judgements in
services/amendments.py: applying rather than resolving on read, waiting for the
effective date, and what a void may and may not undo.
"""
from datetime import date, timedelta
from decimal import Decimal

import pytest

from app.database import SessionLocal
from app.models import Contract, ContractAmendment, ContractStatus, LifecycleStatus
from app.services import amendments as AM


@pytest.fixture
def db(client):
    s = SessionLocal()
    yield s
    s.rollback()
    s.close()


@pytest.fixture
def contract(db):
    c = Contract(
        signing_entity="Acme Holdings", vendor_name_raw="Widget Supply Co",
        start_date=date(2025, 4, 1), end_date=date(2026, 3, 31),
        contract_value=1_000_000, currency="INR", payment_term="Net 30",
        notice_period="30 days", contract_type="MSA",
        status=ContractStatus.VALIDATED, lifecycle_status=LifecycleStatus.ACTIVE)
    db.add(c)
    db.commit()
    yield c
    db.query(ContractAmendment).filter(
        ContractAmendment.contract_id == c.sr_no).delete(synchronize_session=False)
    db.delete(c)
    db.commit()


def _create(client, headers, contract, **body):
    payload = {"changes": {}, **body}
    return client.post(f"/api/contracts/{contract.sr_no}/amendments",
                       headers=headers, json=payload)


class TestTheRegisterSaysWhatTheContractNowSays:
    def test_an_executed_amendment_moves_the_value(self, client, admin_headers, db, contract):
        made = _create(client, admin_headers, contract,
                       title="Amendment No. 1", changes={"contract_value": 1_250_000}).json()
        client.post(f"/api/contracts/{contract.sr_no}/amendments/{made['id']}/execute",
                    headers=admin_headers)

        db.refresh(contract)
        # The whole point. Resolving this on read instead would leave the expiry
        # scan, the portfolio totals, the exports and the search index each
        # reporting a figure nobody agreed to any more.
        assert float(contract.contract_value) == 1_250_000

    def test_three_amendments_compose(self, client, admin_headers, db, contract):
        for value in (1_100_000, 1_200_000, 1_350_000):
            made = _create(client, admin_headers, contract,
                           changes={"contract_value": value}).json()
            client.post(f"/api/contracts/{contract.sr_no}/amendments/{made['id']}/execute",
                        headers=admin_headers)
        db.refresh(contract)
        assert float(contract.contract_value) == 1_350_000

    def test_an_extension_moves_the_end_date(self, client, admin_headers, db, contract):
        made = _create(client, admin_headers, contract,
                       changes={"end_date": "2027-03-31"}).json()
        client.post(f"/api/contracts/{contract.sr_no}/amendments/{made['id']}/execute",
                    headers=admin_headers)
        db.refresh(contract)
        # A string into a Date column works on SQLite's type affinity and fails
        # on Postgres, which is why coerce() exists.
        assert contract.end_date == date(2027, 3, 31)

    def test_a_draft_changes_nothing(self, client, admin_headers, db, contract):
        _create(client, admin_headers, contract, changes={"contract_value": 9_000_000})
        db.refresh(contract)
        assert float(contract.contract_value) == 1_000_000

    def test_what_it_was_before_is_kept(self, client, admin_headers, db, contract):
        made = _create(client, admin_headers, contract,
                       changes={"contract_value": 1_250_000}).json()
        row = client.post(
            f"/api/contracts/{contract.sr_no}/amendments/{made['id']}/execute",
            headers=admin_headers).json()
        # Applying the change overwrites the column; the amendment row is what
        # stops that destroying the history.
        assert row["changes"]["contract_value"]["from"] == 1_000_000
        assert row["changes"]["contract_value"]["to"] == 1_250_000


class TestTheEffectiveDateDecidesWhen:
    def test_a_future_amendment_is_signed_but_not_in_force(self, client, admin_headers,
                                                           db, contract):
        made = _create(client, admin_headers, contract,
                       effective_date=(date.today() + timedelta(days=30)).isoformat(),
                       changes={"contract_value": 2_000_000}).json()
        row = client.post(f"/api/contracts/{contract.sr_no}/amendments/{made['id']}/execute",
                          headers=admin_headers).json()

        assert row["status"] == "EXECUTED"
        assert row["in_force"] is False
        assert row["pending_effective"] is True
        db.refresh(contract)
        # Signed in March to take effect in April is not true in March.
        assert float(contract.contract_value) == 1_000_000

    def test_the_sweep_puts_it_in_force_on_the_day(self, client, admin_headers, db, contract):
        when = date.today() + timedelta(days=30)
        made = _create(client, admin_headers, contract, effective_date=when.isoformat(),
                       changes={"contract_value": 2_000_000}).json()
        client.post(f"/api/contracts/{contract.sr_no}/amendments/{made['id']}/execute",
                    headers=admin_headers)

        assert AM.sweep(db, on=when - timedelta(days=1))["applied"] == 0
        assert AM.sweep(db, on=when)["applied"] == 1
        db.commit()
        db.refresh(contract)
        assert float(contract.contract_value) == 2_000_000

    def test_the_sweep_does_not_apply_it_twice(self, client, admin_headers, db, contract):
        made = _create(client, admin_headers, contract,
                       effective_date=date.today().isoformat(),
                       changes={"contract_value": 2_000_000}).json()
        client.post(f"/api/contracts/{contract.sr_no}/amendments/{made['id']}/execute",
                    headers=admin_headers)
        # Already applied on execute, since the date had arrived.
        assert AM.sweep(db)["applied"] == 0
        db.refresh(contract)
        assert float(contract.contract_value) == 2_000_000

    def test_a_draft_is_never_swept_in(self, client, admin_headers, db, contract):
        _create(client, admin_headers, contract,
                effective_date=(date.today() - timedelta(days=5)).isoformat(),
                changes={"contract_value": 5_000_000})
        assert AM.sweep(db)["applied"] == 0
        db.refresh(contract)
        assert float(contract.contract_value) == 1_000_000


class TestVoiding:
    def _executed(self, client, headers, contract, **changes):
        made = _create(client, headers, contract, changes=changes).json()
        client.post(f"/api/contracts/{contract.sr_no}/amendments/{made['id']}/execute",
                    headers=headers)
        return made["id"]

    def test_voiding_puts_the_value_back(self, client, admin_headers, db, contract):
        aid = self._executed(client, admin_headers, contract, contract_value=1_250_000)
        out = client.post(f"/api/contracts/{contract.sr_no}/amendments/{aid}/void",
                          headers=admin_headers).json()
        assert out["restored"] == ["contract_value"]
        db.refresh(contract)
        assert float(contract.contract_value) == 1_000_000

    def test_voiding_an_earlier_one_does_not_clobber_a_later_one(
            self, client, admin_headers, db, contract):
        first = self._executed(client, admin_headers, contract, contract_value=1_250_000)
        self._executed(client, admin_headers, contract, contract_value=1_400_000)

        out = client.post(f"/api/contracts/{contract.sr_no}/amendments/{first}/void",
                          headers=admin_headers).json()
        db.refresh(contract)
        # Restoring blindly would throw away the second amendment's figure and
        # leave the contract stating 1,000,000 — a number nobody ever agreed to
        # after the second amendment was signed.
        assert float(contract.contract_value) == 1_400_000
        assert out["restored"] == []
        assert out["changed_since"] == ["contract_value"], \
            "the fields it could not undo were not named for whoever has to sort them out"

    def test_the_record_is_kept(self, client, admin_headers, db, contract):
        aid = self._executed(client, admin_headers, contract, contract_value=1_250_000)
        client.post(f"/api/contracts/{contract.sr_no}/amendments/{aid}/void",
                    headers=admin_headers)
        rows = client.get(f"/api/contracts/{contract.sr_no}/amendments",
                          headers=admin_headers).json()["amendments"]
        # An amendment signed and then withdrawn is part of what happened to
        # this contract; a history that omits it is tidiness that loses
        # arguments later.
        assert [r for r in rows if r["id"] == aid and r["status"] == "VOID"]

    def test_voiding_a_draft_changes_nothing_on_the_contract(self, client, admin_headers,
                                                             db, contract):
        made = _create(client, admin_headers, contract,
                       changes={"contract_value": 7_000_000}).json()
        out = client.post(f"/api/contracts/{contract.sr_no}/amendments/{made['id']}/void",
                          headers=admin_headers).json()
        assert out["restored"] == []
        db.refresh(contract)
        assert float(contract.contract_value) == 1_000_000

    def test_a_voided_amendment_cannot_be_executed(self, client, admin_headers, contract):
        made = _create(client, admin_headers, contract,
                       changes={"contract_value": 1_100_000}).json()
        client.post(f"/api/contracts/{contract.sr_no}/amendments/{made['id']}/void",
                    headers=admin_headers)
        r = client.post(f"/api/contracts/{contract.sr_no}/amendments/{made['id']}/execute",
                        headers=admin_headers)
        assert r.status_code == 409


class TestWhatAnAmendmentMayChange:
    def test_the_counterparty_is_refused(self, client, admin_headers, contract):
        r = _create(client, admin_headers, contract, changes={"vendor_name_raw": "Someone Else"})
        assert r.status_code == 400
        # Changing who the agreement is with is a novation — a different
        # document, usually a three-way one.
        assert "vendor_name_raw" in r.json()["detail"]

    def test_the_currency_is_refused(self, client, admin_headers, contract):
        # An amendment that changed it would reinterpret the value rather than
        # restate it, turning ₹500,000 into $500,000 with no arithmetic.
        assert _create(client, admin_headers, contract,
                       changes={"currency": "USD"}).status_code == 400

    def test_an_amendment_that_changes_nothing_is_refused(self, client, admin_headers, contract):
        assert _create(client, admin_headers, contract, changes={}).status_code == 400

    def test_a_malformed_date_is_refused_not_stored(self, client, admin_headers, contract):
        assert _create(client, admin_headers, contract,
                       changes={"end_date": "next March"}).status_code == 400

    def test_payment_terms_and_notice_period_are_allowed(self, client, admin_headers,
                                                         db, contract):
        made = _create(client, admin_headers, contract,
                       changes={"payment_term": "Net 45", "notice_period": "60 days"}).json()
        client.post(f"/api/contracts/{contract.sr_no}/amendments/{made['id']}/execute",
                    headers=admin_headers)
        db.refresh(contract)
        assert contract.payment_term == "Net 45"
        assert contract.notice_period == "60 days"


class TestNumbering:
    def test_they_are_numbered_in_order(self, client, admin_headers, contract):
        made = [_create(client, admin_headers, contract,
                        changes={"payment_term": f"Net {n}"}).json() for n in (15, 30, 45)]
        assert [m["number"] for m in made] == [1, 2, 3]

    def test_a_voided_number_is_not_reused(self, client, admin_headers, contract):
        first = _create(client, admin_headers, contract,
                        changes={"payment_term": "Net 15"}).json()
        client.post(f"/api/contracts/{contract.sr_no}/amendments/{first['id']}/void",
                    headers=admin_headers)
        second = _create(client, admin_headers, contract,
                         changes={"payment_term": "Net 45"}).json()
        # People cite these numbers in correspondence; two documents called
        # "Amendment No. 1" invalidates the citation.
        assert second["number"] == 2


class TestEditing:
    def test_a_draft_can_be_corrected(self, client, admin_headers, contract):
        made = _create(client, admin_headers, contract,
                       changes={"contract_value": 1_100_000}).json()
        r = client.put(f"/api/contracts/{contract.sr_no}/amendments/{made['id']}",
                       headers=admin_headers, json={"changes": {"contract_value": 1_150_000}})
        assert r.status_code == 200
        assert r.json()["changes"]["contract_value"]["to"] == 1_150_000

    def test_an_executed_one_cannot_be(self, client, admin_headers, contract):
        made = _create(client, admin_headers, contract,
                       changes={"contract_value": 1_100_000}).json()
        client.post(f"/api/contracts/{contract.sr_no}/amendments/{made['id']}/execute",
                    headers=admin_headers)
        r = client.put(f"/api/contracts/{contract.sr_no}/amendments/{made['id']}",
                       headers=admin_headers, json={"changes": {"contract_value": 99}})
        # It is a signed document, not a form.
        assert r.status_code == 409


class TestTheService:
    def test_a_decimal_column_compares_equal_to_what_was_stored(self, db, contract):
        """The comparison `revert` depends on, in isolation.

        contract_value is a Numeric, so it reads back as a Decimal while the
        amendment stored a float. Left unnormalised the two never compare equal
        and a void silently restores nothing while reporting success.
        """
        assert AM._readable(Decimal("1250000.00")) == 1_250_000.0

    def test_an_amendment_with_no_effective_date_applies_on_signature(self, db, contract):
        row = ContractAmendment(contract_id=contract.sr_no, number=1, status=AM.EXECUTED,
                                changes=AM.validate_changes({"payment_term": "Net 60"}))
        db.add(row)
        db.commit()
        assert AM.is_due(row) is True

    def test_a_viewer_can_read_the_history(self, client, admin_headers, contract):
        r = client.get(f"/api/contracts/{contract.sr_no}/amendments", headers=admin_headers)
        assert r.status_code == 200
        assert "contract_value" in r.json()["amendable_fields"]
        assert "vendor_id" not in r.json()["amendable_fields"]
