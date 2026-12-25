"""Redacted copies of a contract (R13).

Contracts get shared outside the people who signed them, and until now the
options were the whole document or nothing. The obvious way to fix that — draw
black rectangles over the PDF — is the one that has embarrassed governments and
law firms repeatedly: the text is still in the file underneath the rectangle,
and a reader can select it, copy it or extract it. It looks right and leaks
completely.

So the copy here is built from scratch out of text that never contained the
sensitive spans. The test that matters is therefore not "was a rectangle drawn"
but **"can the words still be read out of the finished file"**, and it is asked
of the produced PDF rather than of the string that went into it.

The rest is about the two ways a redaction fails short of that: removing too
little, and cutting in the wrong place so half a card number survives.
"""
import re
import uuid
from datetime import datetime, timezone

import pytest

from app.models import AuditLog, Contract, ContractStatus
from app.services import redaction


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


SAMPLE = (
    "MASTER SERVICES AGREEMENT\n\n"
    "This Agreement is made between IKS Health and Acme Radiology Services.\n"
    "Signed by Mr. Anil Kumar for the Vendor.\n"
    "The monthly fee is INR 4,50,000 payable within 30 days.\n"
    "Notices to asha.rao@acme.example or +91 98765 43210.\n"
    "Vendor PAN ABCDE1234F and GSTIN 27ABCDE1234F1Z5.\n"
    "Payment to account no: 123456789012, IFSC HDFC0001234.\n"
    "Either party may terminate on 90 days written notice.\n"
)


@pytest.fixture
def contract(session, tag):
    row = Contract(vendor_name_raw=f"Acme-{tag}", contract_type="MSA",
                   status=ContractStatus.VALIDATED, contract_value=5400000,
                   currency="INR", extracted_text=SAMPLE, raw_extracted={}, confidence={})
    session.add(row)
    session.commit()
    sr = row.sr_no
    yield row
    session.rollback()
    session.query(Contract).filter(Contract.sr_no == sr).delete()
    session.commit()


def pdf_text(data: bytes) -> str:
    import io

    from pypdf import PdfReader
    reader = PdfReader(io.BytesIO(data))
    return "\n".join((page.extract_text() or "") for page in reader.pages)


# ---------------------------------------------------------------------------
# Finding what to remove
# ---------------------------------------------------------------------------

class TestWhatIsProposed:
    def test_the_things_a_contract_actually_leaks(self):
        found = {s["category"]: s["text"] for s in redaction.detect(SAMPLE)}
        assert "amount" in found and "4,50,000" in found["amount"]
        assert found["email"] == "asha.rao@acme.example"
        assert "phone" in found
        assert "person" in found

    def test_a_name_is_taken_and_not_its_title(self):
        """"Signed by Mr. Anil Kumar" must give up the name. Capturing "Mr"
        instead redacts the honorific and leaves the person named — the whole
        failure, in miniature. Tested with the cue in both cases, because a
        capitalised "Signed by" opens a line as often as a lower-case one closes
        a sentence, and only one of the two reaches the honorific.
        """
        for line in ("Signed by Mr. Anil Kumar for the Vendor.",
                     "The agreement was signed by Mr. Anil Kumar."):
            people = [s["text"] for s in redaction.detect(line, categories={"person"})]
            assert "Anil Kumar" in people, line
            assert "Mr" not in people, line

    def test_a_phone_number_is_taken_whole(self):
        """However the writer grouped it, and including the last digits when the
        number ends a sentence."""
        text = "Call (022) 4567 8900. Or 555-123-4567, or +91 98765 43210."
        redacted = redaction.apply(text, redaction.detect(text, categories={"phone"}))
        for fragment in ("4567 8900", "123-4567", "98765 43210", "8900"):
            assert fragment not in redacted

    def test_an_indian_tax_number_is_recognised(self):
        found = {s["text"] for s in redaction.detect(SAMPLE, categories={"identifier"})}
        assert "ABCDE1234F" in found
        assert "27ABCDE1234F1Z5" in found

    def test_an_identifier_written_against_its_label_is_still_found(self):
        """There is no word boundary between a letter and a digit, so an
        identifier typed straight after its label — which is how they arrive in
        tables — is invisible to a pattern that relies on one. Under-redaction
        is the failure that matters."""
        text = "Row: ID1234 5678 9012 belongs to the signatory."
        found = [s["text"] for s in redaction.detect(text, categories={"identifier"})]
        assert "1234 5678 9012" in found

    def test_a_twelve_digit_id_is_not_found_inside_a_longer_number(self):
        """A pattern that fires inside an eighteen-digit account number tells
        the reader the wrong thing about what was removed."""
        text = "Reference 987654321098765432 is not an identity number."
        assert redaction.detect(text, categories={"identifier"}) == []

    def test_a_term_the_person_adds_is_found_everywhere(self):
        spans = redaction.detect(SAMPLE, categories=set(), terms=["Acme Radiology"])
        assert [s["category"] for s in spans] == ["custom"]
        assert spans[0]["text"] == "Acme Radiology"

    def test_a_one_character_term_is_ignored(self):
        """It would match inside half the words in the document and redact it
        to nothing."""
        assert redaction.detect(SAMPLE, categories=set(), terms=["a", " ", ""]) == []

    def test_only_the_categories_asked_for_are_proposed(self):
        spans = redaction.detect(SAMPLE, categories={"email"})
        assert {s["category"] for s in spans} == {"email"}

    def test_a_runaway_match_is_dropped_rather_than_swallowing_the_page(self):
        """Removing too much is a different failure from removing too little,
        but it is still a failure."""
        long_term = "x" * (redaction.MAX_SPAN + 10)
        text = f"before {long_term} after"
        assert redaction.detect(text, categories=set(), terms=[long_term]) == []


class TestOverlaps:
    def test_two_patterns_on_the_same_words_become_one_span(self):
        """Left apart, the second replacement would cut against offsets the
        first had already moved."""
        text = "GSTIN 27ABCDE1234F1Z5 refers."
        spans = redaction.detect(text, categories={"identifier"})
        assert len(spans) == 1
        assert spans[0]["text"] == "27ABCDE1234F1Z5"

    def test_a_merged_span_of_two_kinds_says_mixed(self):
        """Picking one of them would tell the reader the wrong thing about what
        is missing."""
        text = "Contact 1234 5678 9012 about it."
        spans = redaction.detect(text, categories={"identifier", "phone"})
        assert len(spans) == 1 and spans[0]["category"] == "mixed"

    def test_the_merged_text_is_what_the_offsets_actually_cover(self):
        text = "abc DEFGH1234I jkl"
        spans = redaction.merge([
            {"start": 4, "end": 9, "category": "custom", "text": "DEFGH"},
            {"start": 6, "end": 14, "category": "identifier", "text": "FGH1234I"},
        ], text)
        assert len(spans) == 1
        assert spans[0]["text"] == text[spans[0]["start"]:spans[0]["end"]]


class TestApplying:
    def test_every_span_goes_and_the_rest_stays(self):
        spans = redaction.detect(SAMPLE)
        out = redaction.apply(SAMPLE, spans)
        for span in spans:
            assert span["text"] not in out
        assert "Either party may terminate on 90 days written notice." in out

    def test_replacement_works_backwards_so_later_spans_still_fit(self):
        """Forwards, every replacement after the first cuts in the wrong place —
        which is how a redaction removes half a sentence and leaves half a card
        number."""
        text = "A aaa B bbb C ccc"
        spans = redaction.merge([
            {"start": 2, "end": 5, "category": "custom", "text": "aaa"},
            {"start": 8, "end": 11, "category": "custom", "text": "bbb"},
            {"start": 14, "end": 17, "category": "custom", "text": "ccc"},
        ], text)
        out = redaction.apply(text, spans)
        assert "aaa" not in out and "bbb" not in out and "ccc" not in out
        assert out.count(redaction.label_for("custom")) == 3
        assert out.startswith("A ") and " B " in out and " C " in out

    def test_the_label_says_what_kind_of_thing_went(self):
        """"[REDACTED]" tells a reader nothing; knowing a number went and not a
        name is often the difference between a usable document and a useless
        one."""
        out = redaction.apply(SAMPLE, redaction.detect(SAMPLE, categories={"amount"}))
        assert "[REDACTED — amount]" in out

    def test_a_span_that_does_not_fit_the_text_is_refused(self):
        """The preview and the document can drift apart if the text is
        re-extracted in between. Cutting at stale offsets would remove the wrong
        words and leave the right ones."""
        with pytest.raises(redaction.RedactionError):
            redaction.apply("short", [{"start": 0, "end": 900, "category": "custom"}])

    def test_nothing_to_redact_leaves_the_text_alone(self):
        assert redaction.apply(SAMPLE, []) == SAMPLE


# ---------------------------------------------------------------------------
# The file that goes out
# ---------------------------------------------------------------------------

class TestTheProducedCopy:
    def test_the_redacted_words_cannot_be_read_out_of_the_pdf(self, contract):
        """The test this whole module exists for.

        A black rectangle over the original passes every check except this one,
        which is exactly why it keeps happening. Asked of the finished file, not
        of the string that went into it.
        """
        spans = redaction.detect(SAMPLE)
        pdf = redaction.build_pdf(contract, SAMPLE, spans, reason="Audit", by="A Tester")
        out = pdf_text(pdf)
        for secret in ("4,50,000", "asha.rao@acme.example", "ABCDE1234F",
                       "123456789012", "HDFC0001234", "Anil Kumar"):
            assert secret not in out, f"{secret!r} survived into the produced copy"

    def test_the_rest_of_the_contract_survives(self, contract):
        """A copy with everything removed is not a redaction, it is a refusal."""
        spans = redaction.detect(SAMPLE)
        out = pdf_text(redaction.build_pdf(contract, SAMPLE, spans,
                                           reason="Audit", by="A Tester"))
        assert "MASTER SERVICES AGREEMENT" in out
        assert "90 days written notice" in out.replace("\n", " ")

    def test_the_verifier_notices_a_word_that_survived(self, contract):
        """The check has to be able to fail, or it proves nothing."""
        pdf = redaction.build_pdf(contract, SAMPLE, [], reason="Audit", by="A Tester")
        leaked = redaction.verify(pdf, ["Anil Kumar", "not-in-this-document"])
        assert leaked == ["Anil Kumar"]

    def test_an_unreadable_copy_is_treated_as_unverified_not_as_clean(self):
        """Unverifiable is not the same as verified, and the difference is a
        document leaving the building."""
        with pytest.raises(redaction.RedactionError):
            redaction.verify(b"not a pdf at all", ["something"])

    def test_the_copy_says_what_was_taken_out(self, contract):
        """A document with unexplained gaps proves nothing and invites the
        suspicion that something else was changed too."""
        spans = redaction.detect(SAMPLE)
        out = pdf_text(redaction.build_pdf(
            contract, SAMPLE, spans, reason="Insurance renewal",
            by="Asha Rao", when=datetime(2026, 5, 4, tzinfo=timezone.utc)))
        flat = re.sub(r"\s+", " ", out)
        assert "REDACTED COPY" in flat
        assert "Insurance renewal" in flat
        assert "Asha Rao" in flat
        assert "04 May 2026" in flat
        assert f"Total passages removed: {len(spans)}" in flat

    def test_the_manifest_counts_each_kind(self, contract):
        spans = redaction.detect(SAMPLE, categories={"email", "amount"})
        rows = {r["category"]: r["count"] for r in redaction.summarise(spans)}
        assert rows["email"] >= 1 and rows["amount"] >= 1

    def test_a_copy_with_nothing_removed_says_so(self, contract):
        """Rather than looking like a redaction that failed."""
        out = pdf_text(redaction.build_pdf(contract, SAMPLE, [],
                                           reason="Full copy", by="A Tester"))
        assert "Nothing" in re.sub(r"\s+", " ", out)

    def test_the_copy_is_watermarked_as_one(self, contract):
        """A redacted copy that circulates without saying it is one gets quoted
        as though it were the contract.

        Checked by the rotation matrix the watermark is drawn with, not by the
        word: "REDACTED" appears in the manifest and in every label, so looking
        for the string would pass on a copy carrying no watermark at all.
        """
        pdf = redaction.build_pdf(contract, SAMPLE, redaction.detect(SAMPLE),
                                  reason="Audit", by="A Tester")
        assert b"0.707 0.707 -0.707 0.707" in pdf


# ---------------------------------------------------------------------------
# Over HTTP
# ---------------------------------------------------------------------------

class TestTheEndpoints:
    def test_preview_proposes_and_changes_nothing(self, client, admin_headers, contract):
        res = client.post(f"/api/contracts/{contract.sr_no}/redaction/preview",
                          headers=admin_headers, json={})
        assert res.status_code == 200
        body = res.json()
        assert body["text"] == SAMPLE
        assert len(body["spans"]) >= 5
        assert any(c["key"] == "amount" for c in body["categories"])
        # The offsets have to address the text that came back with them.
        for span in body["spans"]:
            assert SAMPLE[span["start"]:span["end"]] == span["text"]

    def test_a_term_can_be_added_to_the_preview(self, client, admin_headers, contract):
        res = client.post(f"/api/contracts/{contract.sr_no}/redaction/preview",
                          headers=admin_headers,
                          json={"categories": [], "terms": ["Acme Radiology"]})
        assert [s["text"] for s in res.json()["spans"]] == ["Acme Radiology"]

    def test_producing_a_copy_returns_a_pdf_without_the_words(self, client,
                                                              admin_headers, contract):
        spans = client.post(f"/api/contracts/{contract.sr_no}/redaction/preview",
                            headers=admin_headers, json={}).json()["spans"]
        res = client.post(f"/api/contracts/{contract.sr_no}/redaction",
                          headers=admin_headers,
                          json={"spans": [{"start": s["start"], "end": s["end"],
                                           "category": s["category"]} for s in spans],
                                "reason": "Sharing with the auditor"})
        assert res.status_code == 200
        assert res.headers["content-type"] == "application/pdf"
        assert "attachment" in res.headers["content-disposition"]
        out = pdf_text(res.content)
        assert "asha.rao@acme.example" not in out and "Anil Kumar" not in out

    def test_only_the_approved_spans_are_removed(self, client, admin_headers, contract):
        """Detection proposes; the person decides. A reviewer who unticks a span
        must get it back in the copy, or the review is decoration."""
        spans = client.post(f"/api/contracts/{contract.sr_no}/redaction/preview",
                            headers=admin_headers,
                            json={"categories": ["email"]}).json()["spans"]
        res = client.post(f"/api/contracts/{contract.sr_no}/redaction",
                          headers=admin_headers,
                          json={"spans": [{"start": s["start"], "end": s["end"],
                                           "category": s["category"]} for s in spans],
                                "reason": "Email only"})
        out = pdf_text(res.content)
        assert "asha.rao@acme.example" not in out
        assert "Anil Kumar" in out          # not approved, so it stays

    def test_a_copy_that_still_contains_a_secret_is_not_handed_over(
            self, client, admin_headers, contract, monkeypatch, session):
        """The last gate, and the reason the rest of this module is built the
        way it is.

        If the builder ever produced a file with the redacted words still in
        it — a change of renderer, a bug, a future facsimile mode — the check
        stops it at the door rather than trusting that it worked.
        """
        from app.services.pdf import text_to_pdf

        def leaky(contract_row, text, spans, **kwargs):
            return text_to_pdf("Leaky copy", text)     # the original, unredacted

        monkeypatch.setattr(redaction, "build_pdf", leaky)
        res = client.post(f"/api/contracts/{contract.sr_no}/redaction",
                          headers=admin_headers,
                          json={"spans": [{"start": SAMPLE.index("Anil Kumar"),
                                           "end": SAMPLE.index("Anil Kumar") + 10,
                                           "category": "person"}],
                                "reason": "Should not be produced"})
        assert res.status_code == 500
        assert "still readable" in res.json()["detail"]
        # And nothing is recorded as having gone out, because nothing did.
        assert (session.query(AuditLog)
                .filter(AuditLog.entity_type == "contract",
                        AuditLog.entity_id == contract.sr_no,
                        AuditLog.action == "REDACTED_COPY",
                        AuditLog.new_value.like("Should not be produced%"))
                .count() == 0)

    def test_a_copy_needs_a_reason(self, client, admin_headers, contract):
        """It goes on the copy itself — a redacted document that does not say
        why it exists invites the reader to guess."""
        res = client.post(f"/api/contracts/{contract.sr_no}/redaction",
                          headers=admin_headers, json={"spans": [], "reason": "  "})
        assert res.status_code == 400

    def test_producing_a_copy_is_recorded(self, client, admin_headers, contract, session):
        """A contract leaving the building. "Who gave this to whom, and why" is
        the question asked afterwards."""
        reason = f"Given to the insurer {uuid.uuid4().hex[:6]}"
        client.post(f"/api/contracts/{contract.sr_no}/redaction", headers=admin_headers,
                    json={"spans": [], "reason": reason})
        entries = (session.query(AuditLog)
                   .filter(AuditLog.entity_type == "contract",
                           AuditLog.entity_id == contract.sr_no,
                           AuditLog.action == "REDACTED_COPY",
                           AuditLog.new_value.like(f"{reason}%"))
                   .all())
        assert len(entries) == 1
        assert entries[0].user_id is not None

    def test_a_contract_with_no_text_says_what_to_do(self, client, admin_headers,
                                                     session, tag):
        row = Contract(vendor_name_raw=f"Empty-{tag}", status=ContractStatus.VALIDATED,
                       extracted_text=None)
        session.add(row)
        session.commit()
        try:
            res = client.post(f"/api/contracts/{row.sr_no}/redaction/preview",
                              headers=admin_headers, json={})
            assert res.status_code == 400
            assert "extraction" in res.json()["detail"]
        finally:
            session.query(Contract).filter(Contract.sr_no == row.sr_no).delete()
            session.commit()

    def test_a_classified_contract_cannot_be_copied_by_an_outsider(self, client, session,
                                                                   admin_headers, tag):
        """Redaction is a way of getting a contract's text out. It has to be
        behind the same door as reading it."""
        from app.auth import hash_password
        from app.models import User, UserRole

        row = Contract(vendor_name_raw=f"Secret-{tag}", status=ContractStatus.VALIDATED,
                       extracted_text=SAMPLE, confidentiality="RESTRICTED")
        session.add(row)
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
            # 404 rather than 403: confirming it exists is itself a disclosure.
            assert client.post(f"/api/contracts/{row.sr_no}/redaction/preview",
                               headers=headers, json={}).status_code == 404
            assert client.post(f"/api/contracts/{row.sr_no}/redaction", headers=headers,
                               json={"spans": [], "reason": "x"}).status_code == 404
            assert client.post(f"/api/contracts/{row.sr_no}/redaction/preview",
                               headers=admin_headers, json={}).status_code == 200
        finally:
            user = session.query(User).filter(User.email == email).one()
            user.deleted_at = datetime.now(timezone.utc)
            user.is_active = False
            session.query(Contract).filter(Contract.sr_no == row.sr_no).delete()
            session.commit()
