"""Showing a document a browser will not render.

No browser displays a Word file, so the validation screen — whose whole job is
reading the document against the extracted fields — showed nothing at all for
one, under a message telling the reader to use a download link that was not on
the page.

These tests are about the four answers the text endpoint has to tell apart:
text read at filing, text read just now, a format that can never yield any, and
a file that is no longer there.
"""
import uuid
from pathlib import Path

import pytest

from app.database import SessionLocal
from app.models import Contract, ContractStatus


@pytest.fixture
def db(client):
    s = SessionLocal()
    yield s
    s.rollback()
    s.close()


def _contract(db, tmp_path, *, name, text=None, suffix=".docx", write=True,
              body=None):
    path = tmp_path / f"{uuid.uuid4().hex[:8]}{suffix}"
    if write:
        if suffix == ".docx":
            import docx
            d = docx.Document()
            d.add_heading(body or "Master Services Agreement", level=1)
            d.add_paragraph("Notice period: 60 days.")
            t = d.add_table(rows=2, cols=2)
            t.rows[0].cells[0].text = "Service"
            t.rows[0].cells[1].text = "Rate"
            t.rows[1].cells[0].text = "L2 support"
            t.rows[1].cells[1].text = "450,000"
            d.save(str(path))
        else:
            path.write_bytes(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\x00" * 64)
    c = Contract(vendor_name_raw=name, contract_service="svc",
                 status=ContractStatus.PENDING_VALIDATION,
                 contract_link=str(path), extracted_text=text,
                 raw_extracted={}, confidence={})
    db.add(c)
    db.commit()
    sr = c.sr_no
    yield_path = path
    return sr, yield_path


class TestAWordFileIsReadable:
    def test_the_text_read_at_filing_is_served(self, client, admin_headers, db, tmp_path):
        sr, _ = _contract(db, tmp_path, name="Filed Co",
                          text="# Master Services Agreement\nNotice period: 60 days.")
        body = client.get(f"/api/contracts/{sr}/text", headers=admin_headers).json()
        assert "Notice period: 60 days." in body["text"]
        # Which text this is matters: what the extraction was given and what the
        # document says now are different evidence when they disagree.
        assert body["source"] == "stored"
        assert body["readable"] is True
        assert body["browser_renderable"] is False

    def test_a_docx_that_was_never_extracted_is_read_now(self, client, admin_headers,
                                                         db, tmp_path):
        """A document uploaded straight onto a manually created contract never
        went through extraction, so the stored text is empty. Reading it here is
        the only way anybody sees it."""
        sr, _ = _contract(db, tmp_path, name="Never Extracted Co", text=None)
        body = client.get(f"/api/contracts/{sr}/text", headers=admin_headers).json()
        assert "Notice period: 60 days." in body["text"]
        assert body["source"] == "live"

    def test_the_table_survives(self, client, admin_headers, db, tmp_path):
        sr, _ = _contract(db, tmp_path, name="Rate Card Co", text=None)
        body = client.get(f"/api/contracts/{sr}/text", headers=admin_headers).json()
        # The commercial substance of a contract is in its tables. A rate flattened
        # into a run of words stops being the rate for anything.
        assert "450,000" in body["text"]
        assert "Service | Rate" in body["text"]


class TestWhatCannotBeRead:
    def test_a_legacy_doc_says_so_rather_than_showing_an_empty_box(
            self, client, admin_headers, db, tmp_path):
        sr, _ = _contract(db, tmp_path, name="Legacy Co", suffix=".doc", text=None)
        body = client.get(f"/api/contracts/{sr}/text", headers=admin_headers).json()
        assert body["text"] == ""
        # "No text yet" and "no text ever" need different answers: one is worth
        # re-extracting, the other is worth converting the file.
        assert body["readable"] is False
        assert body["extension"] == ".doc"

    def test_a_missing_file_is_reported_as_missing(self, client, admin_headers,
                                                   db, tmp_path):
        sr, path = _contract(db, tmp_path, name="Gone Co", text=None, write=False)
        body = client.get(f"/api/contracts/{sr}/text", headers=admin_headers).json()
        assert body["missing_on_disk"] is True
        assert not Path(path).exists()

    def test_text_outlives_the_file(self, client, admin_headers, db, tmp_path):
        """The file can go and the register still hold what it said.

        That text is then the only account of the contract anybody has, so it is
        served even though the document behind it is gone.
        """
        sr, _ = _contract(db, tmp_path, name="Outlived Co", write=False,
                          text="# Outlived Co\nThe file is gone; this is not.")
        body = client.get(f"/api/contracts/{sr}/text", headers=admin_headers).json()
        assert "The file is gone; this is not." in body["text"]
        assert body["missing_on_disk"] is True

    def test_a_contract_with_no_document_at_all(self, client, admin_headers, db):
        c = Contract(vendor_name_raw="Typed In Co", contract_service="svc",
                     status=ContractStatus.PENDING_VALIDATION,
                     raw_extracted={}, confidence={})
        db.add(c)
        db.commit()
        body = client.get(f"/api/contracts/{c.sr_no}/text", headers=admin_headers).json()
        assert body["text"] == ""
        assert body["filename"] is None and body["extension"] is None
        assert body["readable"] is False


class TestItIsNotServedToEverybody:
    def test_signing_in_is_required(self, client, admin_headers, db, tmp_path):
        sr, _ = _contract(db, tmp_path, name="Private Co", text="confidential wording")
        client.cookies.clear()
        # The document text is the contract. It cannot be looser than the file.
        assert client.get(f"/api/contracts/{sr}/text").status_code == 401

    def test_a_missing_contract_is_404_not_an_empty_document(self, client, admin_headers):
        assert client.get("/api/contracts/99999999/text",
                          headers=admin_headers).status_code == 404


class TestTheFormatListsAgree:
    def test_every_browser_renderable_format_is_also_extractable(self):
        """The viewer picks a path from one list and the empty state words
        itself from the other. A format in neither falls between them."""
        from app.services.text_extraction import (
            BROWSER_RENDERABLE_EXTS, EXTRACTABLE_EXTS,
        )
        assert BROWSER_RENDERABLE_EXTS <= EXTRACTABLE_EXTS

    def test_the_dispatcher_accepts_exactly_what_the_list_claims(self, tmp_path):
        """The list is advertised to the UI; the dispatcher is what actually
        runs. Letting them drift would have the screen promise a preview the
        extractor then refuses."""
        from app.services.text_extraction import (
            EXTRACTABLE_EXTS, TextExtractionError, extract_text_with_layout,
        )
        for suffix in (".doc", ".rtf", ".odt", ".pages"):
            assert suffix not in EXTRACTABLE_EXTS
            path = tmp_path / f"x{suffix}"
            path.write_bytes(b"not really a document")
            with pytest.raises(TextExtractionError) as exc:
                extract_text_with_layout(path)
            assert "Unsupported file type" in str(exc.value)

    def test_docx_is_claimed_and_delivered(self, tmp_path):
        from app.services.text_extraction import EXTRACTABLE_EXTS, extract_text
        import docx
        assert ".docx" in EXTRACTABLE_EXTS
        path = tmp_path / "ok.docx"
        d = docx.Document()
        d.add_paragraph("A real paragraph.")
        d.save(str(path))
        assert "A real paragraph." in extract_text(path)
