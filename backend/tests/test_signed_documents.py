"""Only executed contracts enter the register.

An unsigned draft, a template or a covering note arriving in the watched folder
used to become a PENDING_VALIDATION row that somebody had to open, read, and
reject — and it looked exactly like a real contract until they did.

The hard part is that an unsigned template contains the whole signature block:
"IN WITNESS WHEREOF", "Signed for and on behalf of", "Name:", "Date:". That
block says where a signature would go, not that one was given. What separates
the two is a block whose fields are *filled*, or an artefact that only exists
once someone has signed.

These tests lean the same way the detector does: the two mistakes are not equal.
Calling a signed contract unsigned hides a real obligation from the register;
calling a draft signed only leaves it in the validation queue, where a person
looks at it anyway.
"""
import pathlib
import uuid
from unittest.mock import patch

import pytest

from app.models import Contract, IngestionFile, IngestionStatus
from app.services import signature_detection as SD
from app.services.pdf import text_to_pdf
from app.services.settings_store import set_setting

SIGNATURE_BLOCK = (
    "IN WITNESS WHEREOF the parties have executed this Agreement.\n\n"
    "Signed for and on behalf of ABC Ltd\n"
)


def _setting(key: str, value: str) -> None:
    from app.database import SessionLocal
    session = SessionLocal()
    try:
        set_setting(session, key, value)
        session.commit()
    finally:
        session.close()


@pytest.fixture(autouse=True)
def gate_on(client):
    _setting("require_signed_documents", "true")
    yield
    _setting("require_signed_documents", "true")


@pytest.fixture
def ingest(tmp_path):
    """Put a document on disk and queue it, returning the ingestion id."""
    from app.database import SessionLocal

    def _make(body: str, name: str = "contract.pdf") -> int:
        path = tmp_path / name
        path.write_bytes(text_to_pdf("MASTER SERVICES AGREEMENT", body))
        session = SessionLocal()
        try:
            record = IngestionFile(
                path=str(path), filename=name, sha256=uuid.uuid4().hex * 2,
                size_bytes=path.stat().st_size, status=IngestionStatus.QUEUED)
            session.add(record)
            session.commit()
            return record.id
        finally:
            session.close()
    return _make


@pytest.fixture
def run_extraction():
    """Run the worker with the model stubbed out, reporting whether it was called."""
    from app.services.extraction_worker import process_file

    def _run(ingestion_id: int, data: dict | None = None):
        result = {"data": data or {"vendor": "Acme Ltd"}, "confidence": {},
                  "model": "test", "usage": {"input_tokens": 1, "output_tokens": 1}}
        with patch("app.services.extraction_worker.extract_contract_data",
                   return_value=result) as call:
            process_file(ingestion_id)
        return call.call_count
    return _run


def _record(ingestion_id: int) -> IngestionFile:
    from app.database import SessionLocal
    session = SessionLocal()
    try:
        record = session.get(IngestionFile, ingestion_id)
        session.expunge(record)
        return record
    finally:
        session.close()


# ---------------------------------------------------------------------------
# Telling a signed document from a draft
# ---------------------------------------------------------------------------

class TestDetection:
    @pytest.mark.parametrize("label,text", [
        ("blank rules", SIGNATURE_BLOCK + "Name: ____________\nTitle: ____________"),
        ("dotted rules", "Executed as a deed.\nSignature: .........\nName: ........."),
        ("placeholders", SIGNATURE_BLOCK + "Name: [Insert name]\nDesignation: <TITLE>"),
        ("no block at all", "1. Definitions. Charges are payable within 30 days."),
        ("empty", ""),
        # A blank two-column block: extraction renders these as a pipe table, and
        # matching the whole line would read "Name:" as the value of "Name:".
        ("blank pipe table", SIGNATURE_BLOCK + "\nFor ABC | For Vendor\n--- | ---\nName: | Name:"),
        # A date is not a signature: templates carry pre-printed dates, and OCR
        # picks them up from anywhere on the page.
        ("date filled, no name", SIGNATURE_BLOCK + "Name: ______\nDate: 1 April 2026"),
        ("one stray character", SIGNATURE_BLOCK + "Name: x"),
    ])
    def test_unsigned(self, label, text):
        assert SD.inspect(text)["signed"] is False, label

    @pytest.mark.parametrize("label,text", [
        ("typed name", SIGNATURE_BLOCK + "Name: Rakesh Sharma\nDesignation: Director"),
        ("docusign", "DocuSign Envelope ID: 9F2C1A55-3B77-4E21-9C0E-6A1B2D3E4F55"),
        ("digital signature", "Digitally signed by ANANTESHWAR K\nDate: 2026.04.01"),
        ("conformed", "Executed by the parties.\n/s/ Jane Doe\nFor and on behalf of Vendor Ltd"),
        ("adobe sign", "Adobe Acrobat Sign\nAgreement completed."),
        ("scan, name captured", SIGNATURE_BLOCK + "Name: A. Kulkarni\nTitle: Director"),
        # Only one side has signed. "At least one party" is the bar.
        ("one party of two", SIGNATURE_BLOCK
         + "\nFor ABC | For Vendor\n--- | ---\nName: Rakesh Sharma | Name:"),
    ])
    def test_signed(self, label, text):
        assert SD.inspect(text)["signed"] is True, label

    def test_the_reason_explains_itself(self):
        """Whoever opens an archived file needs to know what the check saw."""
        reason = SD.inspect(SIGNATURE_BLOCK + "Name: ______")["reason"]
        assert "unsigned draft" in reason

        reason = SD.inspect("1. Definitions only.")["reason"]
        assert "No signature block" in reason

    def test_an_unreadable_pdf_is_not_a_signature(self, tmp_path):
        broken = tmp_path / "broken.pdf"
        broken.write_bytes(b"%PDF-1.4 truncated")
        assert SD.inspect("some text", broken)["signed"] is False


# ---------------------------------------------------------------------------
# What the pipeline does with each
# ---------------------------------------------------------------------------

class TestPipeline:
    def test_a_signed_contract_is_processed(self, ingest, run_extraction):
        ingestion_id = ingest(SIGNATURE_BLOCK + "Name: Rakesh Sharma\nTitle: Director")
        assert run_extraction(ingestion_id) == 1
        assert _record(ingestion_id).status == IngestionStatus.PENDING_VALIDATION

    def test_an_unsigned_draft_is_archived(self, ingest, run_extraction):
        ingestion_id = ingest(SIGNATURE_BLOCK + "Name: ____________\nTitle: ____________")
        assert run_extraction(ingestion_id) == 0, "the model was called on an unsigned file"
        record = _record(ingestion_id)
        assert record.status == IngestionStatus.ARCHIVED
        assert "unsigned draft" in (record.error or "")

    def test_archiving_creates_no_contract(self, ingest, run_extraction):
        """The point of the change: an unsigned file must not become a row in
        the register for somebody to validate and reject."""
        from app.database import SessionLocal
        ingestion_id = ingest(SIGNATURE_BLOCK + "Name: ____________")
        run_extraction(ingestion_id)
        session = SessionLocal()
        try:
            assert session.query(Contract).filter(
                Contract.ingestion_file_id == ingestion_id).count() == 0
        finally:
            session.close()
        assert _record(ingestion_id).contract_id is None

    def test_archiving_is_not_a_failure(self, ingest, run_extraction):
        """FAILED raises an alert and invites a retry that would reach the same
        conclusion. Nothing went wrong here."""
        ingestion_id = ingest("1. Definitions. Charges payable within 30 days.")
        run_extraction(ingestion_id)
        assert _record(ingestion_id).status != IngestionStatus.FAILED

    def test_the_setting_turns_the_gate_off(self, ingest, run_extraction):
        _setting("require_signed_documents", "false")
        ingestion_id = ingest(SIGNATURE_BLOCK + "Name: ____________")
        assert run_extraction(ingestion_id) == 1
        assert _record(ingestion_id).status == IngestionStatus.PENDING_VALIDATION

    def test_the_file_is_left_on_disk(self, ingest, run_extraction):
        """Archived, not discarded — somebody has to be able to open it and see
        whether the check was right."""
        ingestion_id = ingest(SIGNATURE_BLOCK + "Name: ____________")
        run_extraction(ingestion_id)
        assert pathlib.Path(_record(ingestion_id).path).is_file()


class TestProcessAnyway:
    """The check is a heuristic. A faint scan or an unusual signature block is
    exactly what it gets wrong, and the person holding the document overrules
    it — otherwise a wrongly archived contract could only be rescued by turning
    the check off for everyone."""

    def test_it_queues_an_archived_file(self, client, admin_headers, ingest, run_extraction):
        ingestion_id = ingest(SIGNATURE_BLOCK + "Name: ____________")
        run_extraction(ingestion_id)
        assert _record(ingestion_id).status == IngestionStatus.ARCHIVED

        r = client.post(f"/api/ingestion/{ingestion_id}/process-anyway", headers=admin_headers)
        assert r.status_code == 200, r.text
        assert _record(ingestion_id).status == IngestionStatus.QUEUED

    def test_the_forced_run_extracts_despite_the_verdict(self, client, admin_headers,
                                                        ingest, run_extraction):
        ingestion_id = ingest(SIGNATURE_BLOCK + "Name: ____________")
        run_extraction(ingestion_id)
        client.post(f"/api/ingestion/{ingestion_id}/process-anyway", headers=admin_headers)
        assert run_extraction(ingestion_id) == 1
        assert _record(ingestion_id).status == IngestionStatus.PENDING_VALIDATION

    def test_the_override_is_consumed_once(self, client, admin_headers, ingest, run_extraction):
        """A second pass must be judged on its own merits, or one override would
        exempt the file for good."""
        ingestion_id = ingest(SIGNATURE_BLOCK + "Name: ____________")
        run_extraction(ingestion_id)
        client.post(f"/api/ingestion/{ingestion_id}/process-anyway", headers=admin_headers)
        run_extraction(ingestion_id)

        from app.database import SessionLocal
        session = SessionLocal()
        try:
            record = session.get(IngestionFile, ingestion_id)
            record.status = IngestionStatus.QUEUED
            session.commit()
        finally:
            session.close()
        assert run_extraction(ingestion_id) == 0
        assert _record(ingestion_id).status == IngestionStatus.ARCHIVED

    def test_only_an_archived_file_can_be_forced(self, client, admin_headers, ingest,
                                                 run_extraction):
        ingestion_id = ingest(SIGNATURE_BLOCK + "Name: Rakesh Sharma")
        run_extraction(ingestion_id)
        r = client.post(f"/api/ingestion/{ingestion_id}/process-anyway", headers=admin_headers)
        assert r.status_code == 400

    def test_a_viewer_may_not_force(self, client, ingest, run_extraction):
        from app.auth import hash_password
        from app.database import SessionLocal
        from app.models import User, UserRole
        from tests.conftest import _token
        session = SessionLocal()
        if not session.query(User).filter(User.email == "sig-viewer@example.com").first():
            session.add(User(email="sig-viewer@example.com", name="V", role=UserRole.VIEWER,
                             hashed_password=hash_password("viewerpass123")))
            session.commit()
        session.close()
        ingestion_id = ingest(SIGNATURE_BLOCK + "Name: ____________")
        run_extraction(ingestion_id)
        headers = {"Authorization":
                   f"Bearer {_token(client, 'sig-viewer@example.com', 'viewerpass123')}"}
        r = client.post(f"/api/ingestion/{ingestion_id}/process-anyway", headers=headers)
        assert r.status_code == 403
