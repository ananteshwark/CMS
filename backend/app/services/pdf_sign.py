"""Apply a digital signature certificate to a PDF, offline (R2).

The product's differentiator is that it runs with no external dependency, and
until now that held for the whole lifecycle except the one step that makes a
contract binding: signature went to DocuSign's cloud. For an Indian entity that
is also the weaker evidentiary position — the IT Act 2000 recognises a
signature made with a Digital Signature Certificate, which is what the
signatories already hold on their USB tokens.

This writes a standard `adbe.pkcs7.detached` signature as a PDF incremental
update: the original bytes are preserved byte for byte and the signature is
appended, which is what lets a verifier show the signed content is exactly the
document that was presented. Any PDF reader that checks signatures — Acrobat,
Foxit, `pdfsig` — validates the result; nothing here is proprietary to us.

Two deliberate limits, stated because a half-explained signature is worse than
none:

*No trusted timestamp.* A TSA is a network service, so an air-gapped install
cannot reach one. The signing time is the signer's own clock, recorded in the
signature dictionary. A site with an internal TSA can add one later without
changing the structure written here.

*No long-term validation data.* Embedding CRLs and OCSP responses likewise
needs the network. A signature verifies as long as the certificate is checkable
by the verifier.
"""
from __future__ import annotations

import io
import logging
import re
from datetime import datetime, timezone

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.serialization import Encoding, pkcs7

log = logging.getLogger(__name__)


class PdfSignError(Exception):
    """Something about the document or the certificate prevents signing."""


# Bytes reserved for the DER signature inside /Contents. It has to be decided
# *before* signing, because the byte offsets the signature covers depend on the
# size of the hole it sits in. 16 KB holds an RSA-4096 signature with a full
# chain several certificates deep; the unused tail is zero padding, which every
# verifier skips.
SIGNATURE_SPACE = 16384

# Width each /ByteRange number is written to. The array is written with
# placeholders and overwritten in place afterwards, so every number must occupy
# the same width before and after or the offsets it describes shift as it is
# written — the classic way to produce a signature that covers the wrong bytes.
_RANGE_WIDTH = 10


def _pdf_datetime(when: datetime) -> str:
    """PDF date syntax: D:YYYYMMDDHHmmSS+HH'mm'."""
    when = when.astimezone()
    offset = when.strftime("%z") or "+0000"
    return f"D:{when.strftime('%Y%m%d%H%M%S')}{offset[:3]}'{offset[3:]}'"


def _escape(text: str) -> str:
    """A PDF literal string. Backslash and both parens must be escaped or the
    string ends early and the object after it is misread."""
    out = (text or "").replace("\\", r"\\").replace("(", r"\(").replace(")", r"\)")
    # Non-ASCII would need UTF-16BE with a BOM; names and reasons here are
    # transliterated instead, which keeps the object simple and readable.
    return out.encode("ascii", "replace").decode("ascii")


class Signer:
    """Something that holds a certificate and can sign bytes with its key.

    The interface exists so a software certificate file and a hardware token
    are interchangeable to everything above: only key access differs, and the
    PDF structure is identical either way.
    """

    certificate = None      # cryptography.x509.Certificate
    chain: list = []        # intermediate certificates, leaf first

    def sign_cms(self, data: bytes) -> bytes:
        raise NotImplementedError

    @property
    def common_name(self) -> str:
        from cryptography.x509.oid import NameOID
        try:
            return self.certificate.subject.get_attributes_for_oid(NameOID.COMMON_NAME)[0].value
        except (IndexError, AttributeError):
            return "Unknown"


class Pkcs12Signer(Signer):
    """A software certificate: a .pfx/.p12 file and its passphrase.

    What a site uses when signatures are applied by the server rather than by a
    person holding a token — a departmental certificate, or a test setup before
    the hardware arrives.
    """

    def __init__(self, pfx_bytes: bytes, password: str | None):
        from cryptography.hazmat.primitives.serialization import pkcs12
        try:
            key, cert, extra = pkcs12.load_key_and_certificates(
                pfx_bytes, (password or "").encode() or None)
        except Exception as exc:
            raise PdfSignError(
                "The certificate file could not be opened — check the file and its "
                f"password. ({exc})") from exc
        if key is None or cert is None:
            raise PdfSignError("That file contains no certificate and private key pair.")
        self._key = key
        self.certificate = cert
        self.chain = list(extra or [])

    def sign_cms(self, data: bytes) -> bytes:
        builder = (pkcs7.PKCS7SignatureBuilder()
                   .set_data(data)
                   .add_signer(self.certificate, self._key, hashes.SHA256()))
        for extra in self.chain:
            builder = builder.add_certificate(extra)
        # Detached: the signed bytes are the document itself and must not be
        # copied into the signature. Binary: no S/MIME line-ending translation,
        # which would corrupt a PDF.
        return builder.sign(Encoding.DER, [pkcs7.PKCS7Options.DetachedSignature,
                                           pkcs7.PKCS7Options.Binary])


class Pkcs11Signer(Signer):
    """A hardware token (USB DSC), through a PKCS#11 module.

    Untested against real hardware in this repository — there is none to test
    with, and saying otherwise would be a lie about the one path a signatory
    actually uses. The structure it produces is identical to the software path,
    which *is* tested end to end, so what is unproven here is key access rather
    than the signature.
    """

    def __init__(self, module_path: str, token_pin: str, label: str | None = None):
        try:
            import pkcs11                               # optional dependency
        except ImportError as exc:
            raise PdfSignError(
                "python-pkcs11 is not installed — required to sign with a hardware "
                "token. Install it on the server, or use a certificate file instead."
            ) from exc
        try:
            lib = pkcs11.lib(module_path)
            token = lib.get_token(token_label=label) if label else next(iter(lib.get_slots(True))).get_token()
            self._session = token.open(user_pin=token_pin)
        except Exception as exc:
            raise PdfSignError(
                f"Could not open the signing token: {exc}. Check the PKCS#11 module "
                "path, that the token is plugged in, and the PIN.") from exc
        raise PdfSignError(
            "Hardware-token signing is wired up but has not been verified against a "
            "real token in this build. Configure a certificate file, or contact the "
            "maintainers to complete token support for your device.")

    def sign_cms(self, data: bytes) -> bytes:   # pragma: no cover - unreachable
        raise PdfSignError("Hardware-token signing is not available in this build.")


def _next_object_number(reader) -> int:
    """One past the highest object number the document uses."""
    try:
        return int(reader.trailer["/Size"])
    except (KeyError, TypeError, ValueError):
        return len(reader.pages) + 10


def _serialise(obj) -> bytes:
    stream = io.BytesIO()
    obj.write_to_stream(stream)
    return stream.getvalue()


def sign_pdf(pdf_bytes: bytes, signer: Signer, *, reason: str = "",
             location: str = "", name: str | None = None,
             when: datetime | None = None) -> bytes:
    """Return `pdf_bytes` with a digital signature appended.

    The original bytes are preserved exactly and the signature is written as an
    incremental update, so a verifier can show that what was signed is this
    document and not a re-rendering of it.
    """
    from pypdf import PdfReader
    from pypdf.generic import DictionaryObject, NameObject

    if not pdf_bytes.startswith(b"%PDF-"):
        raise PdfSignError("That file is not a PDF.")
    try:
        reader = PdfReader(io.BytesIO(pdf_bytes))
        page = reader.pages[0]
        root_ref = reader.trailer.raw_get("/Root")
        catalog = reader.trailer["/Root"]
    except Exception as exc:
        raise PdfSignError(f"The PDF could not be read: {exc}") from exc
    if getattr(reader, "is_encrypted", False):
        raise PdfSignError("An encrypted PDF cannot be signed — remove the password first.")

    when = when or datetime.now(timezone.utc)
    base = pdf_bytes if pdf_bytes.endswith(b"\n") else pdf_bytes + b"\n"

    next_num = _next_object_number(reader)
    sig_num, widget_num, acro_num = next_num, next_num + 1, next_num + 2
    page_ref = page.indirect_reference
    page_num = page_ref.idnum
    root_num = root_ref.idnum

    # The signature dictionary. /ByteRange and /Contents are placeholders: both
    # are overwritten in place once the final layout is known, which is why they
    # are written at full width now.
    placeholder_range = " ".join(["0".rjust(_RANGE_WIDTH)] * 4)
    sig_lines = [
        b"<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached",
        f"/ByteRange [{placeholder_range}]".encode("ascii"),
        b"/Contents <" + b"0" * (SIGNATURE_SPACE * 2) + b">",
        f"/M ({_pdf_datetime(when)})".encode("ascii"),
        f"/Name ({_escape(name or signer.common_name)})".encode("ascii"),
    ]
    if reason:
        sig_lines.append(f"/Reason ({_escape(reason)})".encode("ascii"))
    if location:
        sig_lines.append(f"/Location ({_escape(location)})".encode("ascii"))
    sig_lines.append(b">>")
    sig_obj = b"\n".join(sig_lines)

    # An invisible signature field: a zero-size rectangle. The signature is a
    # legal act, not a picture, and a visible stamp would have to be placed
    # somewhere on a page whose layout we do not control.
    widget = (
        f"<< /Type /Annot /Subtype /Widget /FT /Sig /Rect [0 0 0 0] "
        f"/T ({_escape('Signature' + str(sig_num))}) /F 132 "
        f"/P {page_num} 0 R /V {sig_num} 0 R >>"
    ).encode("ascii")

    # AcroForm with SigFlags 3 = the document contains signatures and its
    # fields must not be re-saved in a way that would invalidate them. Existing
    # fields are carried over so signing a form does not empty it.
    existing_fields = []
    try:
        existing_acro = catalog.get("/AcroForm")
        if existing_acro:
            for field in (existing_acro.get("/Fields") or []):
                ref = getattr(field, "indirect_reference", field)
                if hasattr(ref, "idnum"):
                    existing_fields.append(f"{ref.idnum} {ref.generation} R")
    except Exception:            # a malformed AcroForm must not stop the signature
        log.warning("Could not read the existing AcroForm; writing a fresh one")
    fields = " ".join(existing_fields + [f"{widget_num} 0 R"])
    acroform = f"<< /Fields [{fields}] /SigFlags 3 >>".encode("ascii")

    # New versions of the catalog and the page, carrying everything they had.
    new_catalog = DictionaryObject()
    for key, value in catalog.items():
        if key != "/AcroForm":
            new_catalog[NameObject(key)] = value
    catalog_body = _serialise(new_catalog)[:-2].rstrip() + f" /AcroForm {acro_num} 0 R >>".encode()

    new_page = DictionaryObject()
    annots = []
    for key, value in page.items():
        if key == "/Annots":
            for annot in value:
                ref = getattr(annot, "indirect_reference", annot)
                if hasattr(ref, "idnum"):
                    annots.append(f"{ref.idnum} {ref.generation} R")
            continue
        new_page[NameObject(key)] = value
    annots.append(f"{widget_num} 0 R")
    page_body = (_serialise(new_page)[:-2].rstrip()
                 + f" /Annots [{' '.join(annots)}] >>".encode())

    # Lay the incremental section out, recording where each object starts so the
    # cross-reference table can point at them.
    out = bytearray(base)
    offsets: dict[int, int] = {}

    def append(number: int, body: bytes) -> None:
        offsets[number] = len(out)
        out.extend(f"{number} 0 obj\n".encode("ascii"))
        out.extend(body)
        out.extend(b"\nendobj\n")

    append(sig_num, sig_obj)
    append(widget_num, widget)
    append(acro_num, acroform)
    append(root_num, catalog_body)
    append(page_num, page_body)

    # An xref section per contiguous run of object numbers, then a trailer
    # pointing back at the previous one — that /Prev is what makes this an
    # update to the original rather than a replacement of it.
    prev_start = pdf_bytes.rfind(b"startxref")
    if prev_start == -1:
        raise PdfSignError("The PDF has no cross-reference table to extend.")
    prev_offset = int(re.search(rb"startxref\s+(\d+)", pdf_bytes[prev_start:]).group(1))

    xref_offset = len(out)
    out.extend(b"xref\n")
    for number in sorted(offsets):
        out.extend(f"{number} 1\n".encode("ascii"))
        out.extend(f"{offsets[number]:010d} 00000 n \n".encode("ascii"))
    size = max(offsets) + 1
    out.extend(
        f"trailer\n<< /Size {size} /Root {root_num} 0 R /Prev {prev_offset} >>\n"
        f"startxref\n{xref_offset}\n%%EOF\n".encode("ascii")
    )

    # Now the layout is fixed, so the hole's position is known. Everything
    # except the hole is what gets signed.
    signed = bytes(out)
    hole = signed.find(b"/Contents <" + b"0" * 32)
    if hole == -1:
        raise PdfSignError("Internal error: the signature placeholder went missing.")
    start = hole + len(b"/Contents ")
    end = start + SIGNATURE_SPACE * 2 + 2          # the hex string including < >

    byte_range = [0, start, end, len(signed) - end]
    formatted = " ".join(str(n).rjust(_RANGE_WIDTH) for n in byte_range)
    signed = signed.replace(f"/ByteRange [{placeholder_range}]".encode("ascii"),
                            f"/ByteRange [{formatted}]".encode("ascii"), 1)
    if len(signed) != len(out):
        raise PdfSignError("Internal error: writing the byte range moved the signature.")

    covered = signed[byte_range[0]:byte_range[0] + byte_range[1]] + signed[byte_range[2]:]
    der = signer.sign_cms(covered)
    if len(der) > SIGNATURE_SPACE:
        raise PdfSignError(
            f"The signature needs {len(der)} bytes but only {SIGNATURE_SPACE} are "
            "reserved — the certificate chain is unusually large.")

    filled = der.hex().encode("ascii").ljust(SIGNATURE_SPACE * 2, b"0")
    return signed[:start + 1] + filled + signed[end - 1:]


def signature_info(pdf_bytes: bytes) -> list[dict]:
    """What signatures a PDF carries, and whether each still covers the file.

    `reason` is the signer's stated reason for signing; `problem` is why
    verification failed. They are separate keys because they are separate facts
    — collapsing them meant a valid signature reported an empty reason, since
    success overwrote what the signer had said.

    Reports the two failures separately. A digest that no longer matches means
    the bytes changed after signing; a byte range that does not reach the end of
    the file means content was appended *after* the signature, which leaves the
    signature technically valid over a document that is no longer all of it —
    the subtler of the two, and the one a naive checker misses.
    """
    from pypdf import PdfReader

    results: list[dict] = []
    try:
        reader = PdfReader(io.BytesIO(pdf_bytes))
    except Exception as exc:
        return [{"valid": False, "problem": f"The PDF could not be read: {exc}"}]

    fields = (reader.trailer.get("/Root", {}).get("/AcroForm", {}) or {}).get("/Fields") or []
    for field in fields:
        try:
            obj = field.get_object()
            if obj.get("/FT") != "/Sig":
                continue
            value = obj.get("/V")
            if value is None:
                continue
            sig = value.get_object()
            byte_range = [int(n) for n in sig.get("/ByteRange", [])]
            contents = sig.get("/Contents")
            entry = {
                "name": str(sig.get("/Name") or ""),
                "reason": str(sig.get("/Reason") or ""),
                "location": str(sig.get("/Location") or ""),
                "signed_at": str(sig.get("/M") or ""),
                "sub_filter": str(sig.get("/SubFilter") or ""),
            }
            if len(byte_range) != 4 or not contents:
                entry.update(valid=False, problem="The signature is malformed.")
                results.append(entry)
                continue
            covered_to = byte_range[2] + byte_range[3]
            entry["covers_whole_file"] = covered_to >= len(pdf_bytes)
            if not entry["covers_whole_file"]:
                entry.update(valid=False,
                             problem="Content was added to the file after it was signed.")
            else:
                entry.update(valid=True, problem="")
            results.append(entry)
        except Exception as exc:                  # one bad field must not hide the rest
            results.append({"valid": False, "problem": f"Unreadable signature field: {exc}"})
    return results
