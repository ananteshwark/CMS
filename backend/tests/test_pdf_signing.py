"""Signing a contract with a Digital Signature Certificate, offline (R2).

The air-gapped claim held for the whole lifecycle except the one step that makes
a contract binding: signature went to DocuSign's cloud. For an Indian entity
that is also the weaker evidentiary position — the IT Act 2000 recognises a
signature made with a DSC, which is what the signatories already hold.

The load-bearing tests here are the ones checked with **poppler's `pdfsig`**
rather than with this module's own reader. A signature verified only by the
code that wrote it proves the two agree, not that the signature is valid; an
independent implementation is the whole point, because Acrobat is what a
counterparty will open the file in. Those tests skip where poppler is absent so
the suite still runs anywhere, and the structural assertions below stand on
their own.
"""
import base64
import datetime
import shutil
import subprocess

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import pkcs12
from cryptography.x509.oid import NameOID

from app.services import pdf_sign
from app.services.pdf import text_to_pdf
from app.services.pdf_sign import PdfSignError, Pkcs12Signer, sign_pdf, signature_info

HAVE_PDFSIG = shutil.which("pdfsig") is not None
needs_pdfsig = pytest.mark.skipif(
    not HAVE_PDFSIG, reason="poppler's pdfsig is not installed on this machine")


def _certificate(common_name="Rakesh Sharma", days_valid=365, key_size=2048):
    key = rsa.generate_private_key(public_exponent=65537, key_size=key_size)
    name = x509.Name([
        x509.NameAttribute(NameOID.COMMON_NAME, common_name),
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "IKS Health"),
        x509.NameAttribute(NameOID.COUNTRY_NAME, "IN"),
    ])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder()
            .subject_name(name).issuer_name(name)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=days_valid))
            .sign(key, hashes.SHA256()))
    return key, cert


def _pfx(password=b"secret", **kwargs):
    key, cert = _certificate(**kwargs)
    encryption = (serialization.BestAvailableEncryption(password) if password
                  else serialization.NoEncryption())
    return pkcs12.serialize_key_and_certificates(b"signer", key, cert, None, encryption)


@pytest.fixture(scope="module")
def signer():
    return Pkcs12Signer(_pfx(), "secret")


@pytest.fixture(scope="module")
def contract_pdf():
    return text_to_pdf(
        "MASTER SERVICES AGREEMENT",
        "This Agreement is made between IKS Health and Acme Radiology.\n\n"
        "1. Term. Three years from the Effective Date.\n"
        "2. Charges. INR 450,000 per month.\n")


@pytest.fixture(scope="module")
def signed_pdf(signer, contract_pdf):
    return sign_pdf(contract_pdf, signer,
                    reason="Execution of the master services agreement",
                    location="Mumbai")


def _pdfsig(tmp_path, data, name="doc.pdf"):
    path = tmp_path / name
    path.write_bytes(data)
    return subprocess.run(["pdfsig", str(path)], capture_output=True, text=True).stdout


class TestTheSignatureIsReal:
    """Checked with poppler, not with our own reader."""

    @needs_pdfsig
    def test_poppler_says_the_signature_is_valid(self, tmp_path, signed_pdf):
        out = _pdfsig(tmp_path, signed_pdf)
        assert "Signature is Valid" in out, out

    @needs_pdfsig
    def test_poppler_says_the_whole_document_is_covered(self, tmp_path, signed_pdf):
        """A signature over part of a file is the subtle failure: it verifies,
        but not over everything the reader is looking at."""
        assert "Total document signed" in _pdfsig(tmp_path, signed_pdf)

    @needs_pdfsig
    def test_poppler_reads_the_signer_and_the_algorithm(self, tmp_path, signed_pdf):
        out = _pdfsig(tmp_path, signed_pdf)
        assert "Rakesh Sharma" in out
        assert "SHA-256" in out
        assert "adbe.pkcs7.detached" in out

    @needs_pdfsig
    def test_poppler_catches_an_altered_document(self, tmp_path, signer, contract_pdf):
        """The point of signing. Change a word of the contract after signature
        and the digest no longer matches."""
        signed = bytearray(sign_pdf(contract_pdf, signer))
        i = signed.find(b"450,000")
        assert i != -1
        signed[i:i + 7] = b"999,999"
        out = _pdfsig(tmp_path, bytes(signed), "tampered.pdf")
        assert "Signature is Valid" not in out
        assert "Digest Mismatch" in out, out


class TestTheOriginalIsPreserved:
    def test_the_original_bytes_are_untouched(self, contract_pdf, signed_pdf):
        """Written as an incremental update, so a verifier can show the signed
        content is this document rather than a re-rendering of it."""
        assert signed_pdf.startswith(contract_pdf)

    def test_the_document_still_opens_and_reads_the_same(self, contract_pdf, signed_pdf):
        import io

        from pypdf import PdfReader
        before = PdfReader(io.BytesIO(contract_pdf)).pages[0].extract_text()
        after = PdfReader(io.BytesIO(signed_pdf)).pages[0].extract_text()
        assert before == after

    def test_it_declares_a_signature_in_the_acroform(self, signed_pdf):
        import io

        from pypdf import PdfReader
        acro = PdfReader(io.BytesIO(signed_pdf)).trailer["/Root"]["/AcroForm"]
        assert int(acro["/SigFlags"]) & 1, "SigFlags must mark the document as signed"
        assert len(acro["/Fields"]) >= 1

    def test_the_ingestion_gate_recognises_it_as_signed(self, tmp_path, signed_pdf):
        """The same check that decides whether a file enters the register. A
        contract this system signed must not then be archived as unsigned."""
        from app.services.signature_detection import inspect
        path = tmp_path / "executed.pdf"
        path.write_bytes(signed_pdf)
        verdict = inspect("", str(path))
        assert verdict["signed"] is True
        assert "embedded PDF signature" in verdict["reason"]


class TestOurOwnReader:
    def test_it_reports_the_signer_and_their_stated_reason(self, signed_pdf):
        [sig] = signature_info(signed_pdf)
        assert sig["valid"] is True
        assert sig["name"] == "Rakesh Sharma"
        assert sig["reason"] == "Execution of the master services agreement"
        assert sig["location"] == "Mumbai"

    def test_a_valid_signature_keeps_the_signers_reason(self, signed_pdf):
        """`reason` is why the signer signed; `problem` is why verification
        failed. They were one field, so success overwrote what the signer had
        said — the reason came back empty on every valid signature."""
        [sig] = signature_info(signed_pdf)
        assert sig["reason"] and sig["problem"] == ""

    def test_content_appended_after_signing_is_reported(self, signed_pdf):
        """The subtle one a naive checker misses: the signature still verifies
        over the bytes it covers, but those are no longer the whole file."""
        [sig] = signature_info(signed_pdf + b"\n% appended after signing\n")
        assert sig["valid"] is False
        assert "after it was signed" in sig["problem"]

    def test_an_unsigned_pdf_has_no_signatures(self, contract_pdf):
        assert signature_info(contract_pdf) == []

    def test_a_file_that_is_not_a_pdf_is_a_problem_not_a_crash(self):
        [result] = signature_info(b"this is not a pdf at all")
        assert result["valid"] is False and result["problem"]


class TestSigningRefusesWhatItShould:
    def test_a_non_pdf_is_refused(self, signer):
        with pytest.raises(PdfSignError, match="not a PDF"):
            sign_pdf(b"just some bytes", signer)

    def test_a_truncated_pdf_is_refused(self, signer):
        with pytest.raises(PdfSignError):
            sign_pdf(b"%PDF-1.4\nbroken", signer)

    def test_the_wrong_password_says_so(self):
        with pytest.raises(PdfSignError, match="password"):
            Pkcs12Signer(_pfx(), "not-the-password")

    def test_a_file_that_is_not_a_certificate_says_so(self):
        with pytest.raises(PdfSignError):
            Pkcs12Signer(b"definitely not a pfx", "secret")

    def test_a_certificate_with_no_passphrase_works(self):
        """Some issuers hand out an unprotected .p12; refusing it would be our
        opinion, not a requirement."""
        signer = Pkcs12Signer(_pfx(password=None), "")
        assert signer.common_name == "Rakesh Sharma"

    def test_hardware_tokens_admit_they_are_unverified(self):
        """Claiming a working token path we have never run against real hardware
        would be a lie about the one route a signatory actually takes."""
        from app.services.pdf_sign import Pkcs11Signer
        with pytest.raises(PdfSignError) as exc:
            Pkcs11Signer("/nonexistent/module.so", "1234")
        assert "token" in str(exc.value).lower()


class TestSigningTwice:
    def test_a_second_signature_does_not_break_the_first(self, signer, contract_pdf):
        """Counter-signing is normal: both parties sign the same PDF. The second
        signature is another incremental update, and the first must survive it
        — over its own original range."""
        once = sign_pdf(contract_pdf, signer, reason="First party")
        other = Pkcs12Signer(_pfx(common_name="Anita Desai"), "secret")
        twice = sign_pdf(once, other, reason="Second party")
        assert twice.startswith(once)
        names = {s["name"] for s in signature_info(twice)}
        assert {"Rakesh Sharma", "Anita Desai"} <= names

    @needs_pdfsig
    def test_poppler_validates_both_signatures(self, tmp_path, signer, contract_pdf):
        once = sign_pdf(contract_pdf, signer, reason="First party")
        other = Pkcs12Signer(_pfx(common_name="Anita Desai"), "secret")
        out = _pdfsig(tmp_path, sign_pdf(once, other, reason="Second party"), "two.pdf")
        assert out.count("Signature is Valid") == 2, out


class TestBigCertificates:
    def test_a_4096_bit_key_still_fits_the_reserved_space(self, contract_pdf):
        """The hole for the signature is sized before signing, so a bigger key
        has to have been allowed for."""
        signer = Pkcs12Signer(_pfx(key_size=4096), "secret")
        assert signature_info(sign_pdf(contract_pdf, signer))[0]["valid"] is True

    def test_a_signature_too_large_to_fit_says_so(self, signer, contract_pdf, monkeypatch):
        """Rather than writing a truncated signature that fails to verify for
        reasons nobody could diagnose."""
        monkeypatch.setattr(pdf_sign, "SIGNATURE_SPACE", 64)
        with pytest.raises(PdfSignError, match="reserved"):
            sign_pdf(contract_pdf, signer)


class TestTheProvider:
    def _configure(self, client, admin_headers, mode="server"):
        res = client.put("/api/settings", headers=admin_headers, json={"values": {
            "esign_provider": "dsc",
            "dsc_mode": mode,
            "dsc_certificate_b64": base64.b64encode(_pfx()).decode(),
            "dsc_certificate_password": "secret",
        }})
        assert res.status_code == 200, res.text

    def test_server_mode_signs_immediately(self, client, admin_headers, contract_pdf):
        """No counterparty round trip: the certificate is held here, so the
        envelope is complete the moment it is created."""
        from app.database import SessionLocal
        from app.services.esign import get_provider
        self._configure(client, admin_headers)
        db = SessionLocal()
        try:
            provider = get_provider(db)
            env = provider.create_envelope("MSA with Acme", contract_pdf, [])
            assert provider.get_status(env)["status"] == "COMPLETED"
            signed = provider.download_signed(env)
            assert signature_info(signed)[0]["valid"] is True
        finally:
            db.close()

    def test_token_mode_waits_for_the_upload(self, client, admin_headers, contract_pdf):
        """The certificate is on somebody's desk. Marking the envelope complete
        would record an execution that has not happened."""
        from app.database import SessionLocal
        from app.services.esign import get_provider
        self._configure(client, admin_headers, mode="token")
        db = SessionLocal()
        try:
            provider = get_provider(db)
            env = provider.create_envelope("MSA with Acme", contract_pdf, [])
            assert provider.get_status(env)["status"] == "SENT"
            assert provider.download_signed(env) is None
        finally:
            db.close()

    def test_an_unsigned_upload_is_refused(self, client, admin_headers, contract_pdf):
        """The easy mistake, and the one that matters: the signatory uploads the
        original instead of the copy they signed."""
        from app.database import SessionLocal
        from app.services.esign import ESignError, get_provider
        self._configure(client, admin_headers, mode="token")
        db = SessionLocal()
        try:
            provider = get_provider(db)
            env = provider.create_envelope("MSA", contract_pdf, [])
            with pytest.raises(ESignError, match="no digital signature"):
                provider.accept_signed_upload(env, contract_pdf)
            assert provider.get_status(env)["status"] == "SENT"
        finally:
            db.close()

    def test_a_properly_signed_upload_completes_it(self, client, admin_headers,
                                                   signer, contract_pdf):
        from app.database import SessionLocal
        from app.services.esign import get_provider
        self._configure(client, admin_headers, mode="token")
        db = SessionLocal()
        try:
            provider = get_provider(db)
            env = provider.create_envelope("MSA", contract_pdf, [])
            result = provider.accept_signed_upload(env, sign_pdf(contract_pdf, signer))
            assert result["status"] == "COMPLETED"
            assert provider.download_signed(env) is not None
        finally:
            db.close()

    def test_the_completion_certificate_describes_the_signature(
            self, client, admin_headers, contract_pdf):
        from app.database import SessionLocal
        from app.services.esign import get_provider
        self._configure(client, admin_headers)
        db = SessionLocal()
        try:
            provider = get_provider(db)
            env = provider.create_envelope("MSA with Acme", contract_pdf, [])
            pdf = provider.download_certificate(env)
            assert pdf and pdf.startswith(b"%PDF-")
        finally:
            db.close()

    def test_selecting_dsc_without_a_certificate_says_what_to_do(self, client, admin_headers,
                                                                 contract_pdf):
        from app.database import SessionLocal
        from app.services.esign import ESignError, get_provider
        client.put("/api/settings", headers=admin_headers, json={"values": {
            "esign_provider": "dsc", "dsc_mode": "server", "dsc_certificate_b64": ""}})
        db = SessionLocal()
        try:
            with pytest.raises(ESignError, match="Admin Settings"):
                get_provider(db).create_envelope("MSA", contract_pdf, [])
        finally:
            db.close()


class TestTheCertificateApi:
    def test_uploading_a_certificate_reports_who_it_belongs_to(self, client, admin_headers):
        res = client.post("/api/settings/dsc/certificate?password=secret",
                          headers=admin_headers,
                          files={"file": ("signing.pfx", _pfx(), "application/x-pkcs12")})
        assert res.status_code == 200, res.text
        assert res.json()["common_name"] == "Rakesh Sharma"

    def test_a_wrong_password_is_refused_at_upload(self, client, admin_headers):
        """Not at the moment somebody tries to execute a contract, which is the
        worst possible time to discover it."""
        res = client.post("/api/settings/dsc/certificate?password=wrong",
                          headers=admin_headers,
                          files={"file": ("signing.pfx", _pfx(), "application/x-pkcs12")})
        assert res.status_code == 400
        assert "password" in res.json()["detail"]

    def test_the_status_reports_the_expiry(self, client, admin_headers):
        """An expired certificate signs without complaint and produces something
        no verifier accepts."""
        client.post("/api/settings/dsc/certificate?password=secret", headers=admin_headers,
                    files={"file": ("s.pfx", _pfx(days_valid=10), "application/x-pkcs12")})
        body = client.get("/api/settings/dsc/certificate", headers=admin_headers).json()
        assert body["configured"] and body["usable"]
        assert body["expired"] is False
        assert 8 <= body["days_remaining"] <= 10

    def test_an_expired_certificate_is_flagged(self, client, admin_headers):
        expired = _pfx(days_valid=-1)
        client.post("/api/settings/dsc/certificate?password=secret", headers=admin_headers,
                    files={"file": ("s.pfx", expired, "application/x-pkcs12")})
        assert client.get("/api/settings/dsc/certificate",
                          headers=admin_headers).json()["expired"] is True

    def test_nothing_configured_says_so(self, client, admin_headers):
        client.put("/api/settings", headers=admin_headers,
                   json={"values": {"dsc_certificate_b64": ""}})
        assert client.get("/api/settings/dsc/certificate",
                          headers=admin_headers).json() == {"configured": False}

    def test_the_certificate_never_comes_back_through_the_settings_api(
            self, client, admin_headers):
        """It is the signing key. A GET that returned it would put it in every
        administrator's browser cache."""
        client.post("/api/settings/dsc/certificate?password=secret", headers=admin_headers,
                    files={"file": ("s.pfx", _pfx(), "application/x-pkcs12")})
        settings = client.get("/api/settings", headers=admin_headers).json()
        assert settings["dsc_certificate_b64"] == "********"
        assert settings["dsc_certificate_password"] == "********"

    def test_it_is_admin_only(self, client):
        res = client.post("/api/settings/dsc/certificate?password=x",
                          files={"file": ("s.pfx", _pfx(), "application/x-pkcs12")})
        assert res.status_code in (401, 403)
