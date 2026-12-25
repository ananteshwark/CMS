"""Has this document actually been signed by at least one party?

The register is meant to hold executed contracts. Unsigned drafts, templates and
mark-ups arriving in the watched folder become rows somebody has to validate and
then reject, and every one of them looks exactly like the real thing until you
open it.

The distinction is harder than looking for the word "signature": an unsigned
template contains the entire signature block — "IN WITNESS WHEREOF", "Signed for
and on behalf of", "Name:", "Date:" — with nothing filled in. That block is
evidence of where a signature *would* go, not that one was given. What separates
the two is a signature block whose fields have been *completed*, or a
cryptographic/e-sign artefact that only exists once someone has signed.

The check leans towards "signed" when the evidence is ambiguous. The two
mistakes are not equal: treating a signed contract as unsigned hides a real
obligation from the register, while treating an unsigned draft as signed only
leaves it in the validation queue, where a person looks at it anyway.
"""
from __future__ import annotations

import logging
import re
from pathlib import Path

log = logging.getLogger(__name__)

# Artefacts that only exist once a document has been signed. Any one of these is
# conclusive on its own.
_EXECUTED_MARKERS = [
    (re.compile(r"\bdigitally\s+signed\s+by\b", re.I), "a digital signature block"),
    (re.compile(r"\bdocusign\s+envelope\s+id\b", re.I), "a DocuSign envelope id"),
    (re.compile(r"\benvelope\s+id\s*:\s*[0-9a-f-]{8,}", re.I), "an e-signature envelope id"),
    (re.compile(r"\badobe\s+(?:acrobat\s+)?sign\b", re.I), "an Adobe Sign block"),
    (re.compile(r"\b(?:e-?signed|electronically\s+signed)\s+by\b", re.I), "an e-signature"),
    (re.compile(r"\bsignature\s+(?:is\s+)?valid\b", re.I), "a validated signature"),
    (re.compile(r"\bdsc\s+(?:serial|certificate)\b", re.I), "a digital signature certificate"),
    (re.compile(r"/s/\s*\S", re.I), "a conformed signature (/s/)"),
]

# The signature block itself. Present in signed and unsigned documents alike, so
# on its own it proves nothing — it only tells us where to look.
_BLOCK_MARKERS = re.compile(
    r"\bin\s+witness\s+whereof\b"
    r"|\bsigned\s+(?:for\s+and\s+)?on\s+behalf\s+of\b"
    r"|\bauthoris?zed\s+signatory\b"
    r"|\bfor\s+and\s+on\s+behalf\s+of\b"
    r"|\bsignature\s*:"
    r"|\bsigned\s*:"
    r"|\bsigned\s+by\s*:"
    r"|\bexecuted\s+(?:as\s+a\s+deed|by|on)\b",
    re.I,
)

# A labelled value inside the signature block. The value is what matters: an
# unsigned template leaves it blank, or as a rule of underscores or dots.
#
# Only identity labels count. A filled *date* or *place* is not evidence of a
# signature — templates routinely carry a pre-printed date, and OCR picks dates
# up from anywhere on the page. Who signed is the thing that distinguishes an
# executed contract from a blank one.
_FILLED_LABEL = re.compile(
    r"^\s*(?:name|signatory|signed\s+by|designation|title)"
    r"\s*[:\-]\s*(?P<value>.+?)\s*$",
    re.I,
)

# What an unfilled field looks like: underscores, dots, dashes, a lone bracket
# or placeholder text. Anything made only of these is still blank.
_BLANK_VALUE = re.compile(r"^(?:[_\-.…\s\[\]()]*|n/?a|tbd|tba|xxx+|\.{2,})$", re.I)

# Placeholder wording a template uses in place of a real name.
_PLACEHOLDER = re.compile(
    r"^(?:\[.*\]|<.*>|\{.*\}|insert\b.*|to\s+be\s+(?:advised|confirmed|filled).*"
    r"|name\s+of\s+(?:the\s+)?signatory|signature\s+of\b.*|full\s+name)$",
    re.I,
)

# How far from a signature-block marker a filled label still counts as part of
# that block. Signature blocks are compact; a name 40 lines away is body text.
_BLOCK_WINDOW_LINES = 12


def _pdf_signature_fields(path: Path) -> bool:
    """Does the PDF carry an actual signature object?

    A PDF signature is a `/Sig` dictionary in the AcroForm — it is written when
    the document is signed and cannot be present in an unsigned original, which
    makes it the one completely reliable signal available offline.
    """
    try:
        from pypdf import PdfReader

        reader = PdfReader(str(path))
        root = reader.trailer.get("/Root") or {}
        acro = root.get("/AcroForm")
        if not acro:
            return False
        acro = acro.get_object() if hasattr(acro, "get_object") else acro
        # SigFlags bit 1 means the document contains at least one signature.
        try:
            if int(acro.get("/SigFlags") or 0) & 1:
                return True
        except (TypeError, ValueError):
            pass
        for field in (acro.get("/Fields") or []):
            field = field.get_object() if hasattr(field, "get_object") else field
            if (field or {}).get("/FT") == "/Sig" and field.get("/V") is not None:
                return True
    except Exception:  # a malformed or unreadable PDF is not a signature
        log.debug("Could not inspect %s for signature fields", path, exc_info=True)
    return False


def _filled_labels_near_blocks(text: str) -> list[str]:
    """Completed `Name:`/`Signed by:` style values inside a signature block.

    Each line is split on `|` first. Signature blocks are very often laid out as
    a two-column table — one party per column — which extraction now renders as
    a pipe table, and matching the whole line would read the blank row
    "Name: | Name:" as the value "Name:" and call the document signed.
    """
    lines = text.splitlines()
    block_lines = {i for i, line in enumerate(lines) if _BLOCK_MARKERS.search(line)}
    if not block_lines:
        return []

    found: list[str] = []
    for line_no, line in enumerate(lines):
        if not any(abs(line_no - b) <= _BLOCK_WINDOW_LINES for b in block_lines):
            continue
        for cell in line.split("|"):
            match = _FILLED_LABEL.match(cell.strip())
            if not match:
                continue
            value = (match.group("value") or "").strip()
            if not value or _BLANK_VALUE.match(value) or _PLACEHOLDER.match(value):
                continue
            # A single stray character is OCR noise on a ruled line, not a name.
            if len(value) < 2:
                continue
            found.append(value)
    return found


def inspect(text: str, path: str | Path | None = None) -> dict:
    """Report whether the document shows evidence of having been signed.

    Returns ``{"signed": bool, "reason": str, "signals": [...]}``. ``reason`` is
    written for whoever has to look at the archived file and decide whether the
    check got it wrong.
    """
    text = text or ""
    signals: list[str] = []

    if path:
        suffix = Path(path).suffix.lower()
        if suffix == ".pdf" and _pdf_signature_fields(Path(path)):
            signals.append("an embedded PDF signature")

    for pattern, label in _EXECUTED_MARKERS:
        if pattern.search(text):
            signals.append(label)

    filled = _filled_labels_near_blocks(text)
    if filled:
        signals.append(f"a completed signature block ({', '.join(filled[:3])})")

    if signals:
        return {"signed": True, "signals": signals,
                "reason": "Signed — found " + "; ".join(signals) + "."}

    if not _BLOCK_MARKERS.search(text):
        # No signature block at all. This is the shape of a covering note, an
        # invoice, or a page of terms — not a contract awaiting signature.
        return {
            "signed": False, "signals": [],
            "reason": ("No signature block was found in this document, and no "
                       "signature or e-signature record."),
        }

    return {
        "signed": False, "signals": [],
        "reason": ("A signature block was found but nothing in it was filled in, "
                   "and the document carries no digital or e-signature record — "
                   "it looks like an unsigned draft."),
    }


def is_signed(text: str, path: str | Path | None = None) -> bool:
    return inspect(text, path)["signed"]
