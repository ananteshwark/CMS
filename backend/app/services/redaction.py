"""Producing a copy of a contract that is safe to hand over (R13).

Contracts get shared outside the people who signed them — with an auditor, a
regulator, an insurer, the other side of a dispute, a bidder who needs to see
the terms they are inheriting. What they must not see is usually a small part
of the document: the pricing, the individuals named, the account numbers. Until
now the only options were send the whole thing or send nothing, and the first
happens more often than anybody admits.

The decision that shapes this module is how the redacted copy is *made*.

The obvious approach — draw black rectangles over the original PDF — is the one
that has embarrassed governments and law firms repeatedly, because the text is
still in the file underneath the rectangle and a reader can select, copy or
extract it. It looks right on screen and leaks completely.

So nothing is drawn over anything. The redacted copy is **built from scratch**
out of text that never contained the sensitive spans: they are replaced in the
string, and the result is rendered into a new document. The original bytes are
not edited, copied or embedded, which makes the classic failure structurally
impossible rather than merely avoided — there is nothing underneath.

The cost is honest and worth stating: the copy is a text rendering, not a
facsimile of the executed original. It carries the words, not the signatures and
the layout. For a document that has to *look* like the original, a scanned
paper redaction is still the right answer, and this does not pretend otherwise.

Two further rules.

*A person approves what goes.* Detection proposes; it never decides. Automatic
redaction that silently misses a name is worse than none, because it is trusted.

*The copy says what was taken.* A redacted document with unexplained gaps is
not evidence of anything. Each copy carries a manifest: how many spans, of what
kind, and who produced it under what reason.
"""
from __future__ import annotations

import logging
import re
from datetime import datetime, timezone

log = logging.getLogger(__name__)

# What the detector knows how to find, with the label that appears in the
# document in its place. The label matters: "[REDACTED]" tells a reader nothing,
# while "[REDACTED — amount]" tells them a number was removed and not a name,
# which is often the difference between a usable document and a useless one.
CATEGORIES = {
    "amount": "Money amounts",
    "email": "Email addresses",
    "phone": "Phone numbers",
    "identifier": "Tax and registration numbers",
    "bank": "Bank account details",
    "person": "Named individuals",
    "custom": "Terms chosen by the person redacting",
}

_AMOUNT = re.compile(
    r"(?:(?:₹|\$|€|£)\s?|\b(?:INR|USD|EUR|GBP|Rs\.?)\s+)"
    r"\d[\d,]*(?:\.\d{1,2})?(?:\s*(?:lakhs?|crores?|million|billion|mn|bn))?",
    re.I)
_EMAIL = re.compile(r"\b[\w.+-]+@[\w-]+\.[\w.-]+\b")
# A run of digits with the punctuation people put between them, counted rather
# than shaped. Writers group numbers every way there is — "+91 98765 43210",
# "(022) 4567 8900", "555-123-4567" — and a pattern that fixes the grouping
# misses whichever style the document in front of it happens to use. The
# boundaries look at word characters only: a number at the end of a sentence is
# followed by a full stop, and excluding one there cut the match short and left
# the last four digits standing. Deliberately loose — over-redacting a reference
# number costs a question, under-redacting a mobile number costs the person
# whose number it is, and a reviewer sees every span before anything is made.
_PHONE_RUN = re.compile(r"(?<!\w)\+?\d[\d\s\-()]{5,18}\d(?!\w)")
PHONE_MIN_DIGITS = 7
PHONE_MAX_DIGITS = 15
# India-specific identifiers plus the generic shapes seen in contracts here.
_PAN = re.compile(r"\b[A-Z]{5}\d{4}[A-Z]\b")
# Two state digits, the ten-character PAN, an entity digit, a literal Z and a
# checksum — fifteen characters in all.
_GSTIN = re.compile(r"\b\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]\b")
_CIN = re.compile(r"\b[LU]\d{5}[A-Z]{2}\d{4}[A-Z]{3}\d{6}\b")
# Exactly twelve digits, and the lookarounds are on digits rather than word
# boundaries. A word boundary does not exist between a letter and a digit, so
# "ID1234 5678 9012" — an identifier written against its label with no space,
# which is how they turn up in tables — would not be found at all.
_AADHAAR = re.compile(r"(?<!\d)\d{4}\s?\d{4}\s?\d{4}(?!\d)")
_IFSC = re.compile(r"\b[A-Z]{4}0[A-Z\d]{6}\b")
_ACCOUNT = re.compile(r"\b(?:a/?c|account)\s*(?:no\.?|number)?\s*[:\-]?\s*(\d{9,18})\b", re.I)

# A person's name after the words contracts use to introduce one. Pattern-based
# rather than a model, because this has to work with no network — and because a
# reviewer checks every span before anything is produced, a rule that finds most
# of them and lets a person add the rest beats a black box that finds more.
_HONORIFIC = r"(?:Mr|Mrs|Ms|Dr|Shri|Smt|Prof)\.?"
_PERSON_CUES = re.compile(
    # The cue is matched without regard to case — "Signed by" opens a line as
    # often as "signed by" closes a sentence — while the name itself stays
    # case-sensitive, because capitalisation is most of what distinguishes a
    # name from the words around it.
    r"\b(?i:" + _HONORIFIC + r"|Attn\.?|Attention|signed\s+by|represented\s+by|"
    r"for\s+and\s+on\s+behalf\s+of)\s+"
    # An honorific can sit between the cue and the name — "signed by Mr. Anil
    # Kumar". Without allowing for it the capture stops at "Mr", which redacts
    # the title and leaves the name standing: the whole failure, in miniature.
    r"(?:" + _HONORIFIC + r"\s+)?"
    r"((?:[A-Z][a-z'\-]+\s+){0,3}[A-Z][a-z'\-]+)")

# The most a single detected span may be. A runaway pattern that swallowed a
# page would silently delete most of the document, and a redaction that removes
# too much is a different failure but still a failure.
MAX_SPAN = 120


class RedactionError(Exception):
    """Something the person redacting can fix, phrased as such."""


def _add(spans: list[dict], start: int, end: int, category: str, text: str) -> None:
    if end - start > MAX_SPAN or end <= start:
        return
    spans.append({"start": start, "end": end, "category": category,
                  "text": text[start:end]})


def detect(text: str, *, categories: set[str] | None = None,
           terms: list[str] | None = None) -> list[dict]:
    """Propose the spans to remove. Proposes only — a person decides.

    Overlaps are merged rather than kept apart, because two patterns matching
    the same words would otherwise redact the inner one twice and leave the
    offsets disagreeing with the string they describe.
    """
    if not text:
        return []
    wanted = categories if categories is not None else set(CATEGORIES)
    spans: list[dict] = []

    if "amount" in wanted:
        for m in _AMOUNT.finditer(text):
            _add(spans, m.start(), m.end(), "amount", text)
    if "email" in wanted:
        for m in _EMAIL.finditer(text):
            _add(spans, m.start(), m.end(), "email", text)
    if "phone" in wanted:
        for m in _PHONE_RUN.finditer(text):
            digits = sum(c.isdigit() for c in m.group())
            if PHONE_MIN_DIGITS <= digits <= PHONE_MAX_DIGITS:
                _add(spans, m.start(), m.end(), "phone", text)
    if "identifier" in wanted:
        for pattern in (_PAN, _GSTIN, _CIN, _AADHAAR):
            for m in pattern.finditer(text):
                _add(spans, m.start(), m.end(), "identifier", text)
    if "bank" in wanted:
        for m in _IFSC.finditer(text):
            _add(spans, m.start(), m.end(), "bank", text)
        for m in _ACCOUNT.finditer(text):
            # Only the number, not the "Account no:" that introduced it — the
            # label is what tells the reader what was removed.
            _add(spans, m.start(1), m.end(1), "bank", text)
    if "person" in wanted:
        for m in _PERSON_CUES.finditer(text):
            _add(spans, m.start(1), m.end(1), "person", text)

    for term in terms or []:
        cleaned = (term or "").strip()
        if len(cleaned) < 2:
            # A one-character term would match inside half the words in the
            # document and redact it to nothing.
            continue
        for m in re.finditer(re.escape(cleaned), text, re.I):
            _add(spans, m.start(), m.end(), "custom", text)

    return merge(spans, text)


def merge(spans: list[dict], text: str) -> list[dict]:
    """Sort and coalesce overlapping spans, keeping the widest coverage.

    Two patterns matching the same words would otherwise redact the inner one
    twice, and the second replacement would cut against offsets the first had
    already moved.
    """
    ordered = sorted(spans, key=lambda s: (s["start"], -s["end"]))
    out: list[dict] = []
    for span in ordered:
        if out and span["start"] <= out[-1]["end"]:
            last = out[-1]
            last["end"] = max(last["end"], span["end"])
            last["text"] = text[last["start"]:last["end"]]
            if span["category"] != last["category"]:
                # Two kinds in one span. Saying "mixed" is honest; picking one
                # would tell the reader the wrong thing about what is missing.
                last["category"] = "mixed"
        else:
            out.append(dict(span))
    return out


def label_for(category: str) -> str:
    return f"[REDACTED — {category}]" if category in CATEGORIES or category == "mixed" \
        else "[REDACTED]"


def apply(text: str, spans: list[dict]) -> str:
    """Replace every span with its label, working backwards.

    Backwards so each replacement cannot move the offsets of the ones not yet
    applied — forwards, every replacement after the first would cut in the wrong
    place, which is how a redaction removes half a sentence and leaves half a
    card number.
    """
    if not spans:
        return text
    out = text
    for span in sorted(spans, key=lambda s: s["start"], reverse=True):
        start, end = int(span["start"]), int(span["end"])
        if start < 0 or end > len(out) or start >= end:
            raise RedactionError(
                "A redaction span does not fit the document text. Reload the "
                "preview and try again — the text may have been re-extracted.")
        out = out[:start] + label_for(span.get("category", "")) + out[end:]
    return out


def summarise(spans: list[dict]) -> list[dict]:
    counts: dict[str, int] = {}
    for span in spans:
        counts[span.get("category", "custom")] = counts.get(span.get("category", "custom"), 0) + 1
    return [{"category": k, "label": CATEGORIES.get(k, "Mixed content"), "count": v}
            for k, v in sorted(counts.items())]


def manifest(contract, spans: list[dict], *, reason: str, by: str,
             when: datetime | None = None) -> str:
    """The page that makes the copy usable.

    A document with unexplained gaps proves nothing and invites the suspicion
    that something else was changed too. This says what was removed, how much of
    it, who did it and why — which is what a recipient needs in order to rely on
    the rest.
    """
    when = when or datetime.now(timezone.utc)
    lines = [
        "REDACTED COPY",
        "",
        f"Contract: #{contract.sr_no}"
        + (f" — {contract.contract_type}" if contract.contract_type else ""),
        f"Counterparty: {contract.vendor_name_raw or '—'}",
        f"Prepared by: {by}",
        f"Prepared on: {when:%d %B %Y}",
        f"Reason: {reason}",
        "",
        "This copy was generated from the contract's text with the passages below "
        "removed. It is a text rendering, not a facsimile of the executed "
        "document, and it carries no signatures.",
        "",
        "Removed from this copy:",
    ]
    rows = summarise(spans)
    if not rows:
        lines.append("  Nothing — this is the full text.")
    for row in rows:
        lines.append(f"  {row['label']}: {row['count']}")
    lines += [
        "",
        f"Total passages removed: {len(spans)}",
    ]
    return "\n".join(lines)


def build_pdf(contract, text: str, spans: list[dict], *, reason: str, by: str,
              when: datetime | None = None) -> bytes:
    """The redacted copy as a PDF.

    Built from the redacted string, so the original text is not in the file to
    be recovered. The watermark is there because a redacted copy that circulates
    without saying it is one gets quoted as though it were the contract.
    """
    from .pdf import text_to_pdf

    body = apply(text or "", spans)
    front = manifest(contract, spans, reason=reason, by=by, when=when)
    title = f"Contract #{contract.sr_no} — redacted copy"
    return text_to_pdf(title, front + "\n\n" + ("-" * 60) + "\n\n" + body,
                       watermark="REDACTED")


def verify(pdf_bytes: bytes, secrets: list[str]) -> list[str]:
    """Which of these strings can still be read out of the produced file.

    The check that matters, and the reason this module builds a new document
    instead of covering the old one. It is cheap, it runs on every copy that is
    produced, and it is what turns "the rectangle is drawn" into "the words are
    gone".
    """
    if not secrets:
        return []
    try:
        import io

        from pypdf import PdfReader

        reader = PdfReader(io.BytesIO(pdf_bytes))
        text = "\n".join((page.extract_text() or "") for page in reader.pages)
    except Exception:
        log.exception("Could not read back the redacted copy to verify it")
        # Unverifiable is not the same as verified. The caller refuses to hand
        # the file over rather than assume the best.
        raise RedactionError(
            "The redacted copy could not be read back to check it. It has not "
            "been produced — this is deliberate, an unchecked redaction should "
            "not leave the building.")
    lowered = text.lower()
    return [s for s in secrets if s and len(s.strip()) > 2 and s.lower() in lowered]
