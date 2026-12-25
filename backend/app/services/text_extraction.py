"""Extract text from PDFs (digital + scanned via OCR), DOCX, and images.

OCR also records where each word sat on the page. A scanned contract has no
text layer, so the PDF viewer has nothing to shade and risk highlighting simply
does not work on scans — the one case where the contract is *only* an image and
the reader most needs the flags drawn for them. Capturing per-word boxes at OCR
time gives the overlay real coordinates to draw against.

The text and the boxes are built from a single `image_to_data` call rather than
`image_to_string` for the text and a second pass for the boxes. Two passes can
disagree, and a word present in the stored text but absent from the stored
boxes is a flag that silently fails to place.
"""
import logging
from pathlib import Path

from .table_layout import render_ocr_block, render_table, tables_from_layout

log = logging.getLogger(__name__)

# Under this many characters, a PDF page is assumed to be scanned and OCR is tried
MIN_TEXT_PER_PAGE = 50

# Rendering DPI for scanned pages. Word boxes are in pixels at this DPI, and the
# viewer rescales them to whatever width it draws the page at, so the value only
# has to be recorded, not agreed on.
OCR_DPI = 300

# Words below this Tesseract confidence are noise — stray specks and scan edges
# that would otherwise litter the page with tiny highlight boxes.
_MIN_WORD_CONF = 30

# A hard ceiling on stored boxes per document. A 300-page scan at ~600 words a
# page would otherwise put ~180k objects in one JSON column; past this the
# layout is dropped rather than bloating every read of the row.
_MAX_WORDS = 120_000


class TextExtractionError(Exception):
    pass


def _ocr_page(image) -> tuple[str, dict]:
    """OCR one page image. Returns (text, {"w","h","words"}).

    Each word is {"t","x","y","w","h"} in pixels of this image. Keys are short
    because they repeat once per word and this is stored as JSON.
    """
    try:
        import pytesseract
        from pytesseract import Output, TesseractNotFoundError
    except ImportError as exc:
        raise TextExtractionError(
            "pytesseract is not installed — run `pip install pytesseract` (and install the "
            "'tesseract-ocr' system package) to OCR scanned documents"
        ) from exc
    # Grayscale improves OCR accuracy on scanned pages.
    try:
        image = image.convert("L")
    except Exception:  # pragma: no cover - non-fatal preprocessing
        # OCR still runs, just on the colour image and less accurately. Worth a
        # line in the log when a page's extraction comes out poorly.
        log.warning("Could not convert page to grayscale for OCR; continuing "
                    "with the original image", exc_info=True)
    try:
        data = pytesseract.image_to_data(image, output_type=Output.DICT)
    except TesseractNotFoundError as exc:
        raise TextExtractionError(
            "The Tesseract OCR engine is not installed — install the 'tesseract-ocr' system "
            "package (e.g. `sudo apt install tesseract-ocr`) to read scanned documents"
        ) from exc

    words: list[dict] = []
    # Lines are kept as their words, not as joined strings: the word boxes are
    # what make a scanned table recoverable at all, and joining first throws
    # away the gaps that mark the column boundaries. Grouped by Tesseract's
    # block, which is its own idea of a layout region — usually one per table.
    blocks: list[tuple[int, list[list[dict]]]] = []
    current: list[dict] = []
    key = None

    def _flush_line(block_num: int) -> None:
        if not current:
            return
        if not blocks or blocks[-1][0] != block_num:
            blocks.append((block_num, []))
        blocks[-1][1].append(list(current))
        current.clear()

    for i in range(len(data.get("text") or [])):
        raw = (data["text"][i] or "").strip()
        try:
            conf = float(data["conf"][i])
        except (TypeError, ValueError):
            conf = -1.0
        # Tesseract emits a row per layout element, not just per word; the
        # non-word rows carry empty text. Line grouping still has to advance on
        # them, or two paragraphs run together.
        here = (data.get("block_num", [0] * (i + 1))[i],
                data.get("par_num", [0] * (i + 1))[i],
                data.get("line_num", [0] * (i + 1))[i])
        if key is not None and here != key:
            _flush_line(key[0])
        key = here
        if not raw or conf < _MIN_WORD_CONF:
            continue
        word = {
            "t": raw,
            "x": int(data["left"][i]), "y": int(data["top"][i]),
            "w": int(data["width"][i]), "h": int(data["height"][i]),
        }
        current.append(word)
        words.append(word)
    if key is not None:
        _flush_line(key[0])

    size = getattr(image, "size", None) or (0, 0)
    page_width = int(size[0]) or (max((w["x"] + w["w"]) for w in words) if words else 0)

    parts = [render_ocr_block(lines, page_width) for _block_num, lines in blocks]
    return "\n".join(p for p in parts if p), {"w": int(size[0]), "h": int(size[1]), "words": words}


def _ocr_image(image) -> str:
    return _ocr_page(image)[0]


def _pdf_page_text(page) -> str:
    """One page's text, with its tables put back together.

    A PDF has no tables — only glyphs at coordinates — so the columns have to be
    recovered from where the text sits. `extraction_mode="layout"` reproduces
    that spacing on a fixed-width grid, which is what makes the column
    boundaries findable; `table_layout` then turns them into rows. Without this
    a rate card arrives as an unpunctuated run of words and nothing can tell
    which figure belongs to which service.

    Falls back to the default mode: layout mode is more work and can fail on an
    unusual page, and plain text is much better than no text.
    """
    try:
        laid_out = page.extract_text(extraction_mode="layout") or ""
    except Exception:  # unusual content stream, pypdf version without the mode
        log.debug("Layout extraction failed for a page; using plain text", exc_info=True)
        return page.extract_text() or ""
    if not laid_out.strip():
        return page.extract_text() or ""
    return tables_from_layout(laid_out)


def _extract_pdf(path: Path) -> tuple[str, dict | None]:
    from pypdf import PdfReader

    reader = PdfReader(str(path))
    pages = [_pdf_page_text(page) for page in reader.pages]
    text = "\n".join(pages)

    # Enough of a digital text layer -> use it directly. No layout is recorded:
    # the viewer reads coordinates straight off the page in that case, and a
    # second set from OCR would only be a chance to disagree with it.
    if len(text.strip()) >= MIN_TEXT_PER_PAGE * max(len(pages), 1):
        return text, None

    # Otherwise treat as scanned and OCR every page. Surface a clear, actionable
    # error when an OCR dependency is missing (the usual cause of "can't extract
    # from scanned documents") instead of silently passing empty text to the AI.
    try:
        from pdf2image import convert_from_path
    except ImportError as exc:
        raise TextExtractionError(
            "pdf2image is not installed — required to OCR scanned PDFs "
            "(`pip install pdf2image`, plus the 'poppler-utils' system package)"
        ) from exc

    try:
        images = convert_from_path(str(path), dpi=OCR_DPI)
    except TextExtractionError:
        raise
    except Exception as exc:  # poppler missing, corrupt file, ...
        detail = str(exc).lower()
        if any(k in detail for k in ("poppler", "pdfinfo", "pdftoppm", "pdftocairo")):
            raise TextExtractionError(
                "poppler-utils is not installed — required to render scanned PDFs for OCR "
                "(e.g. `sudo apt install poppler-utils`)"
            ) from exc
        if not text.strip():
            raise TextExtractionError(f"Could not render the scanned PDF for OCR: {exc}") from exc
        return text, None  # keep whatever little text we did have

    ocr_pages, page_texts = [], []
    for img in images:
        page_text, layout = _ocr_page(img)
        page_texts.append(page_text)
        ocr_pages.append(layout)
    ocr_text = "\n".join(page_texts)

    # Keep the digital text if OCR read less than it did — and drop the layout
    # with it, since boxes that describe text nobody is searching are worse than
    # none: they would place highlights against words the reader never sees.
    if len(ocr_text.strip()) <= len(text.strip()):
        return text, None

    total = sum(len(p["words"]) for p in ocr_pages)
    if total > _MAX_WORDS:
        log.warning("OCR layout for %s has %d words (limit %d) — storing text only; "
                    "risk highlighting will fall back to the flag list on this document",
                    path.name, total, _MAX_WORDS)
        return ocr_text, None
    return ocr_text, {"dpi": OCR_DPI, "pages": ocr_pages}


def _docx_table_rows(table) -> list[list[str]]:
    """A table's cells, with horizontally merged cells written once.

    python-docx returns the same cell object for every column a merge spans, so
    reading `row.cells` straight out repeats a merged heading across the row and
    invents columns that are not there.
    """
    rows: list[list[str]] = []
    for row in table.rows:
        cells, seen = [], None
        for cell in row.cells:
            if cell._tc is seen:
                continue
            seen = cell._tc
            # A cell can hold its own paragraphs (and tables); join its text on
            # spaces so one cell stays one cell.
            cells.append(" ".join(p.text.strip() for p in cell.paragraphs if p.text.strip()))
        rows.append(cells)
    return rows


def _docx_heading_prefix(paragraph) -> str:
    """Markdown heading marks for a Word heading, or "" for body text.

    Heading level is the structure a contract actually carries — "3. Service
    levels" owns everything under it until the next heading — and keeping it
    marked is what lets a reader (and the extractor) tell a section title from
    the sentence before it.
    """
    style = getattr(getattr(paragraph, "style", None), "name", "") or ""
    if not style.lower().startswith("heading"):
        return ""
    try:
        level = int(style.split()[-1])
    except (ValueError, IndexError):
        level = 1
    return "#" * max(1, min(level, 6)) + " "


def _extract_docx(path: Path) -> str:
    """DOCX text in document order, with tables kept where they appear.

    Previously this read every paragraph and then appended every table, so a
    rate card in section 1 came out below the signature block with nothing to
    say which section it belonged to. Word stores paragraphs and tables as
    siblings in one body, so walking that body in order is what puts each table
    back under its own heading.
    """
    import docx
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    document = docx.Document(str(path))
    parts: list[str] = []
    for child in document.element.body.iterchildren():
        tag = child.tag.split("}")[-1]
        if tag == "p":
            paragraph = Paragraph(child, document)
            text = paragraph.text.strip()
            if text:
                parts.append(_docx_heading_prefix(paragraph) + text)
        elif tag == "tbl":
            rendered = render_table(_docx_table_rows(Table(child, document)))
            if rendered:
                parts.append(rendered)
    return "\n".join(parts)


def _extract_image(path: Path) -> tuple[str, dict | None]:
    from PIL import Image

    with Image.open(str(path)) as img:
        text, layout = _ocr_page(img)
    if not layout["words"]:
        return text, None
    return text, {"dpi": OCR_DPI, "pages": [layout]}


#: Formats this module can read. Exported because callers need to answer "can
#: this document be read at all" *before* trying — the document preview words
#: its empty state differently for a format that has no text yet and one that
#: can never have any. Kept beside the dispatcher below so the two cannot drift.
#:
#: Note the absence of .doc, the legacy binary Word format: nothing here parses
#: it, and nothing available offline does. It is accepted as an attachment and
#: as a manually uploaded document, so it can reach the register — and when it
#: does, there is no text and the reader needs to be told that rather than shown
#: an empty box.
EXTRACTABLE_EXTS = frozenset({".pdf", ".docx", ".jpg", ".jpeg", ".png"})

#: Of those, the ones a browser renders itself, so the viewer shows the real
#: document rather than its text.
BROWSER_RENDERABLE_EXTS = frozenset({".pdf", ".jpg", ".jpeg", ".png"})


def extract_text_with_layout(path: str | Path) -> tuple[str, dict | None]:
    """Extract text and, for OCR'd documents, where each word sits on the page.

    The layout is None for anything with a real text layer (digital PDFs, DOCX)
    — the viewer gets coordinates from the document itself in those cases.
    """
    path = Path(path)
    suffix = path.suffix.lower()
    if suffix == ".pdf":
        text, layout = _extract_pdf(path)
    elif suffix == ".docx":
        text, layout = _extract_docx(path), None
    elif suffix in (".jpg", ".jpeg", ".png"):
        text, layout = _extract_image(path)
    else:
        raise TextExtractionError(f"Unsupported file type: {suffix}")

    if not text.strip():
        raise TextExtractionError("No text could be extracted from the document")
    return text, layout


def extract_text(path: str | Path) -> str:
    """Text only. Callers that have no use for coordinates keep this signature."""
    return extract_text_with_layout(path)[0]
