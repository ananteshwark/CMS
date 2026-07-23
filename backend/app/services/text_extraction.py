"""Extract text from PDFs (digital + scanned via OCR), DOCX, and images."""
import logging
from pathlib import Path

log = logging.getLogger(__name__)

# Under this many characters, a PDF page is assumed to be scanned and OCR is tried
MIN_TEXT_PER_PAGE = 50


class TextExtractionError(Exception):
    pass


def _ocr_image(image) -> str:
    try:
        import pytesseract
    except ImportError as exc:
        raise TextExtractionError(
            "pytesseract is not installed — required to OCR scanned documents"
        ) from exc
    return pytesseract.image_to_string(image)


def _extract_pdf(path: Path) -> str:
    from pypdf import PdfReader

    reader = PdfReader(str(path))
    pages = [(page.extract_text() or "") for page in reader.pages]
    text = "\n".join(pages)

    # If the digital text layer is essentially empty, treat as scanned and OCR it
    if len(text.strip()) < MIN_TEXT_PER_PAGE * max(len(pages), 1):
        try:
            from pdf2image import convert_from_path

            images = convert_from_path(str(path), dpi=200)
            ocr_text = "\n".join(_ocr_image(img) for img in images)
            if len(ocr_text.strip()) > len(text.strip()):
                return ocr_text
        except TextExtractionError:
            raise
        except Exception as exc:  # poppler missing, corrupt file, ...
            log.warning("OCR fallback failed for %s: %s", path, exc)
            if not text.strip():
                raise TextExtractionError(f"No text layer and OCR failed: {exc}") from exc
    return text


def _extract_docx(path: Path) -> str:
    import docx

    document = docx.Document(str(path))
    parts = [p.text for p in document.paragraphs]
    for table in document.tables:
        for row in table.rows:
            parts.append(" | ".join(cell.text for cell in row.cells))
    return "\n".join(parts)


def _extract_image(path: Path) -> str:
    from PIL import Image

    with Image.open(str(path)) as img:
        return _ocr_image(img)


def extract_text(path: str | Path) -> str:
    path = Path(path)
    suffix = path.suffix.lower()
    if suffix == ".pdf":
        text = _extract_pdf(path)
    elif suffix == ".docx":
        text = _extract_docx(path)
    elif suffix in (".jpg", ".jpeg", ".png"):
        text = _extract_image(path)
    else:
        raise TextExtractionError(f"Unsupported file type: {suffix}")

    if not text.strip():
        raise TextExtractionError("No text could be extracted from the document")
    return text
