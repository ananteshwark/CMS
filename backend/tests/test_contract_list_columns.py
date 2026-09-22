"""The contracts list shows the document's file name and who validated it.

Both were already on the record and neither reached the list: `validated_by_id`
was detail-only and had no name attached, and the file name existed only inside
`contract_link`, a server filesystem path.

The file name matters because it is how people refer to a contract before it
has a vendor and a number — "the one Finance sent on Tuesday" is a filename, not
a register entry.
"""
import uuid

import pytest

from app.models import Contract, ContractStatus, LifecycleStatus


@pytest.fixture
def validator(client, admin_headers):
    """A user to attribute a validation to."""
    from app.auth import hash_password
    from app.database import SessionLocal
    from app.models import User, UserRole
    email = f"listval-{uuid.uuid4().hex[:6]}@example.com"
    session = SessionLocal()
    try:
        user = User(email=email, name="Priya Nair", role=UserRole.VALIDATOR,
                    hashed_password=hash_password("validatorpass123"))
        session.add(user)
        session.commit()
        return {"id": user.id, "name": user.name}
    finally:
        session.close()


@pytest.fixture
def contract(client, validator):
    from app.database import SessionLocal
    from app.models import utcnow
    session = SessionLocal()
    try:
        row = Contract(
            vendor_name_raw=f"ListCo-{uuid.uuid4().hex[:6]}", contract_service="Managed services",
            status=ContractStatus.VALIDATED, lifecycle_status=LifecycleStatus.ACTIVE,
            contract_link="/opt/cms/watched/2026/Acme MSA signed.pdf",
            validated_by_id=validator["id"], validated_at=utcnow(),
            raw_extracted={}, confidence={})
        session.add(row)
        session.commit()
        return {"sr_no": row.sr_no, "vendor": row.vendor_name_raw}
    finally:
        session.close()


def _row(client, headers, contract):
    r = client.get(f"/api/contracts?q={contract['vendor']}", headers=headers)
    assert r.status_code == 200, r.text
    items = [c for c in r.json()["items"] if c["sr_no"] == contract["sr_no"]]
    assert items, r.json()
    return items[0]


class TestTheListPayload:
    def test_the_file_name_is_served(self, client, admin_headers, contract):
        assert _row(client, admin_headers, contract)["document_filename"] == "Acme MSA signed.pdf"

    def test_the_server_path_is_not_parsed_in_the_browser(self, client, admin_headers, contract):
        """The name is taken off the path server-side: which separator the path
        uses is the server's business, not the client's."""
        row = _row(client, admin_headers, contract)
        assert "/" not in row["document_filename"]
        assert row["document_filename"] != row["contract_link"]

    def test_the_validator_name_is_served(self, client, admin_headers, contract, validator):
        assert _row(client, admin_headers, contract)["validated_by_name"] == validator["name"]

    def test_a_contract_with_no_document_or_validator(self, client, admin_headers):
        """Both are null on an unvalidated row with no file — the list must not
        break on the ordinary case."""
        from app.database import SessionLocal
        session = SessionLocal()
        vendor = f"BareCo-{uuid.uuid4().hex[:6]}"
        row = Contract(vendor_name_raw=vendor, contract_service="svc",
                       status=ContractStatus.PENDING_VALIDATION,
                       lifecycle_status=LifecycleStatus.ACTIVE, raw_extracted={}, confidence={})
        session.add(row)
        session.commit()
        sr_no = row.sr_no
        session.close()
        item = _row(client, admin_headers, {"sr_no": sr_no, "vendor": vendor})
        assert item["document_filename"] is None
        assert item["validated_by_name"] is None


class TestNoExtraQueries:
    def test_the_validator_is_eager_loaded(self, client, admin_headers, validator):
        """The list is the one place an N+1 really hurts, and this adds a second
        user relationship to every row. Asserted by count, because "it looked
        fine" is how the last one got in.
        """
        from sqlalchemy import event
        from app.database import SessionLocal, engine
        from app.models import utcnow

        from app.auth import hash_password
        from app.models import User, UserRole

        session = SessionLocal()
        try:
            # A *different* validator on every row. With one validator shared by
            # all twelve, a lazy load fires once and the identity map serves the
            # rest, so the count does not grow and the test passes with the
            # eager load deleted — it was measuring nothing. Distinct users are
            # what make an N+1 an N+1.
            for i in range(12):
                who = User(email=f"npo-{uuid.uuid4().hex[:8]}@example.com",
                           name=f"Validator {i}", role=UserRole.VALIDATOR,
                           hashed_password=hash_password("validatorpass123"))
                session.add(who)
                session.flush()
                session.add(Contract(
                    vendor_name_raw=f"NPlusOne-{uuid.uuid4().hex[:6]}", contract_service="svc",
                    status=ContractStatus.VALIDATED, lifecycle_status=LifecycleStatus.ACTIVE,
                    contract_link=f"/opt/cms/watched/file-{i}.pdf",
                    validated_by_id=who.id, validated_at=utcnow(),
                    raw_extracted={}, confidence={}))
            session.commit()
        finally:
            session.close()

        def count_for(limit):
            statements = []
            def before(conn, cursor, statement, *a):
                statements.append(statement)
            event.listen(engine, "before_cursor_execute", before)
            try:
                r = client.get(f"/api/contracts?limit={limit}", headers=admin_headers)
                assert r.status_code == 200, r.text
            finally:
                event.remove(engine, "before_cursor_execute", before)
            return len(statements)

        # Discarded. The first call to this endpoint after the fixtures are
        # built does work the later ones do not — it settles any contract whose
        # end date has passed, and reads a setting that is then in the session's
        # identity map. Measuring a cold call against a warm one made the count
        # *fall* as the page grew, which is not an N+1 in either direction: it
        # was the warm-up being counted as signal.
        count_for(3)

        few, many = count_for(3), count_for(12)
        assert few == many, (
            f"query count grew with page size ({few} -> {many}): a relationship "
            f"on the list is being loaded per row"
        )
