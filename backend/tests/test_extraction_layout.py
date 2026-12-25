"""Extraction keeps the document's shape: tables, order, and headings.

A contract's commercial substance is in its tables — the rate card, the service
levels, the payment schedule. Flattened to a run of words, "450,000" stops
being the monthly rate for L2 support and becomes a number somewhere in the
document. Three separate paths had to learn this, because DOCX, digital PDF and
a scan each lose the structure differently:

  * DOCX knew its tables and threw the position away, appending every one of
    them after the last paragraph;
  * a PDF has no tables at all, only glyphs at coordinates;
  * a scan has not even that until OCR puts boxes round the words.

The fixtures are built in-process — no LibreOffice, no poppler, no Tesseract —
so these run wherever the suite runs.
"""
import pathlib
import shutil

import pytest

from app.services import table_layout as TL
from app.services.text_extraction import extract_text


# ---------------------------------------------------------------------------
# Fixtures built in-process
# ---------------------------------------------------------------------------

def _positioned_pdf(cells: list[tuple[int, int, str]], path: pathlib.Path) -> pathlib.Path:
    """A one-page PDF placing each cell with its own text matrix.

    This is what a word processor emits for a table, and it is the thing that
    makes columns recoverable: the app's own `text_to_pdf` writes a whole line
    in one show-text operation, so its runs of spaces collapse and no amount of
    layout analysis can find a column in them.
    """
    ops = []
    for x, y, text in cells:
        esc = text.replace("\\", r"\\").replace("(", r"\(").replace(")", r"\)")
        ops.append(f"BT\n/F1 11 Tf\n1 0 0 1 {x} {y} Tm\n({esc}) Tj\nET")
    stream = "\n".join(ops).encode("latin-1")
    objs = [
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(stream), stream),
        (b"<< /Type /Page /Parent 4 0 R /MediaBox [0 0 612 792] /Resources "
         b"<< /Font << /F1 1 0 R >> >> /Contents 2 0 R >>"),
        b"<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        b"<< /Type /Catalog /Pages 4 0 R >>",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for i, obj in enumerate(objs, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % i + obj + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1)
    for off in offsets:
        out += b"%010d 00000 n \n" % off
    out += (b"trailer\n<< /Size %d /Root 5 0 R >>\nstartxref\n%d\n%%%%EOF"
            % (len(objs) + 1, xref))
    path.write_bytes(bytes(out))
    return path


RATE_CARD = [
    ["Service", "Unit", "Rate (INR)", "Notes"],
    ["L2 support", "per month", "450,000", "Includes 200 tickets"],
    ["Onboarding", "one-off", "1,200,000", "Payable on signature"],
]


@pytest.fixture
def contract_pdf(tmp_path):
    cells, y = [], 700
    cells.append((72, 730, "MASTER SERVICES AGREEMENT"))
    for row in RATE_CARD:
        for x, text in zip([72, 200, 320, 430], row):
            cells.append((x, y, text))
        y -= 20
    cells.append((72, y - 20, "2. Term"))
    cells.append((72, y - 40, "This Agreement commences on 1 April 2026."))
    return _positioned_pdf(cells, tmp_path / "contract.pdf")


@pytest.fixture
def contract_docx(tmp_path):
    import docx
    d = docx.Document()
    d.add_heading("MASTER SERVICES AGREEMENT", level=1)
    d.add_paragraph('This Agreement is made between Acme Ltd ("Vendor").')
    d.add_heading("1. Charges", level=2)
    d.add_paragraph("The Vendor shall invoice monthly per the rate card below.")
    table = d.add_table(rows=len(RATE_CARD), cols=4)
    for row, values in zip(table.rows, RATE_CARD):
        for cell, value in zip(row.cells, values):
            cell.text = value
    d.add_heading("2. Term", level=2)
    d.add_paragraph("This Agreement commences on 1 April 2026.")
    d.add_paragraph("Signed for and on behalf of the parties.")
    path = tmp_path / "contract.docx"
    d.save(str(path))
    return path


def _word(text, x, y, w, h=12):
    return {"t": text, "x": x, "y": y, "w": w, "h": h}


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------

class TestRenderTable:
    def test_the_first_row_is_a_header(self):
        out = TL.render_table([["A", "B"], ["1", "2"]])
        assert out.splitlines() == ["A | B", "--- | ---", "1 | 2"]

    def test_a_single_row_gets_no_separator(self):
        """A separator under a lone row claims it labels rows that are not
        there."""
        assert TL.render_table([["A", "B"]]) == "A | B"

    def test_ragged_rows_are_padded_not_dropped(self):
        """A merged cell should cost alignment, never the row."""
        out = TL.render_table([["A", "B", "C"], ["1"]])
        assert out.splitlines()[-1] == "1 |  | "

    def test_empty_input(self):
        assert TL.render_table([]) == ""
        assert TL.render_table([[], [""]]) == ""


# ---------------------------------------------------------------------------
# Laid-out text (the PDF path)
# ---------------------------------------------------------------------------

class TestLayoutTables:
    def test_columns_become_cells(self):
        text = ("Service        Unit           Rate\n"
                "L2 support     per month      450,000\n"
                "Onboarding     one-off        1,200,000")
        out = TL.tables_from_layout(text)
        assert "Service | Unit | Rate" in out
        assert "L2 support | per month | 450,000" in out

    def test_a_wrapped_cell_rejoins_its_row(self):
        """The reason a row cannot simply be read line by line: a long cell
        wraps and its overflow sits alone under its own column."""
        text = ("Service        Unit           Notes\n"
                "L2 support     per month      Includes 200\n"
                "                              tickets\n"
                "Onboarding     one-off        Payable now")
        out = TL.tables_from_layout(text)
        assert "L2 support | per month | Includes 200 tickets" in out
        assert "tickets" not in out.replace("Includes 200 tickets", "")

    def test_a_heading_above_a_table_stays_a_heading(self):
        """Tables sit directly under their heading with no blank line, so the
        heading is inside the same block and must not become a table row."""
        text = ("1. Charges\n"
                "Severity       Response\n"
                "P1             15 minutes\n"
                "P2             1 hour")
        out = TL.tables_from_layout(text)
        assert out.splitlines()[0] == "1. Charges"
        assert "Severity | Response" in out

    def test_text_after_a_table_is_not_swallowed(self):
        text = ("Severity       Response\n"
                "P1             15 minutes\n"
                "2. Term\n"
                "This Agreement commences on 1 April 2026.")
        out = TL.tables_from_layout(text)
        assert "2. Term" in out.splitlines()
        assert "This Agreement commences on 1 April 2026." in out.splitlines()

    @pytest.mark.parametrize("label,text", [
        ("prose", "This Agreement is made on 1 April 2026.\nIt runs for 24 months."),
        ("numbered clauses", "1.1    The Vendor shall provide the Services.\n"
                             "1.2    The Company shall pay the Charges."),
        ("lettered list", "(a)    confidential information;\n(b)    personal data."),
        ("signature block", "Signed for the Company              Signed for the Vendor"),
        ("page footer", "Master Services Agreement                        Page 3 of 12"),
        ("one wide gap", "Payment terms            Net 30 days from invoice."),
    ])
    def test_prose_is_not_turned_into_a_table(self, label, text):
        """A false table is worse than a missed one: it invents a header row
        and claims the first line labels everything under it."""
        assert "---" not in TL.tables_from_layout(text), label

    def test_a_numbered_table_is_still_a_table(self):
        """The numbered-list guard must not eat a real table that happens to
        number its rows — three columns means the number is one field."""
        text = ("1.1    Support        450,000\n"
                "1.2    Onboarding     900,000")
        assert "---" in TL.tables_from_layout(text)

    def test_alignment_padding_is_removed_from_prose(self):
        """Layout mode pads every line to a grid; left in, it makes the text
        harder to read and adds whitespace that search has to cope with."""
        out = TL.tables_from_layout("The  Vendor   shall    invoice monthly.")
        assert out == "The Vendor shall invoice monthly."

    def test_empty_input(self):
        assert TL.tables_from_layout("") == ""


# ---------------------------------------------------------------------------
# OCR word boxes (the scanned path)
# ---------------------------------------------------------------------------

class TestOcrBlocks:
    def test_columns_come_from_the_gaps_between_words(self):
        lines = [
            [_word("Service", 100, 10, 60), _word("Rate", 400, 10, 40)],
            [_word("Support", 100, 30, 60), _word("450,000", 400, 30, 60)],
        ]
        out = TL.render_ocr_block(lines, page_width=1000)
        assert "Service | Rate" in out
        assert "Support | 450,000" in out

    def test_a_wrapped_cell_rejoins_its_row(self):
        lines = [
            [_word("Service", 100, 10, 60), _word("Notes", 400, 10, 50)],
            [_word("Support", 100, 30, 60), _word("Includes", 400, 30, 60)],
            [_word("200", 400, 50, 30)],
            [_word("Onboarding", 100, 70, 80), _word("Payable", 400, 70, 60)],
        ]
        out = TL.render_ocr_block(lines, page_width=1000)
        assert "Support | Includes 200" in out

    def test_prose_in_the_same_block_stays_prose(self):
        """Tesseract routinely puts a heading, its paragraph and the table in
        one block, so the table has to be found inside it."""
        lines = [
            [_word("1.", 100, 0, 15), _word("Charges", 120, 0, 60)],
            [_word("Service", 100, 30, 60), _word("Rate", 400, 30, 40)],
            [_word("Support", 100, 50, 60), _word("450,000", 400, 50, 60)],
        ]
        out = TL.render_ocr_block(lines, page_width=1000).splitlines()
        assert out[0] == "1. Charges"
        assert "Service | Rate" in out

    def test_ordinary_lines_are_left_alone(self):
        lines = [
            [_word("This", 100, 0, 30), _word("Agreement", 135, 0, 70)],
            [_word("runs", 100, 20, 30), _word("for", 135, 20, 25)],
        ]
        out = TL.render_ocr_block(lines, page_width=1000)
        assert out == "This Agreement\nruns for"

    def test_a_single_wide_line_is_not_a_table(self):
        lines = [[_word("Signed", 100, 0, 50), _word("Vendor", 800, 0, 50)]]
        assert "---" not in TL.render_ocr_block(lines, page_width=1000)

    def test_numbered_clauses_are_not_a_table(self):
        lines = [
            [_word("1.1", 100, 0, 25), _word("The", 300, 0, 25), _word("Vendor", 330, 0, 45)],
            [_word("1.2", 100, 20, 25), _word("The", 300, 20, 25), _word("Company", 330, 20, 55)],
        ]
        assert "---" not in TL.render_ocr_block(lines, page_width=1000)

    def test_empty_input(self):
        assert TL.render_ocr_block([], page_width=1000) == ""


# ---------------------------------------------------------------------------
# End to end
# ---------------------------------------------------------------------------

class TestDocx:
    def test_a_table_stays_where_it_appears(self, contract_docx):
        """The reported defect: every table was appended after the last
        paragraph, so a rate card in section 1 came out below the signature
        block with nothing left to say which section it belonged to."""
        text = extract_text(contract_docx)
        rate_row = text.index("L2 support")
        assert rate_row < text.index("2. Term")
        assert rate_row < text.index("Signed for and on behalf")

    def test_the_table_is_under_its_own_heading(self, contract_docx):
        text = extract_text(contract_docx)
        assert text.index("1. Charges") < text.index("Service | Unit")

    def test_cells_are_delimited(self, contract_docx):
        text = extract_text(contract_docx)
        assert "L2 support | per month | 450,000 | Includes 200 tickets" in text

    def test_headings_are_marked(self, contract_docx):
        text = extract_text(contract_docx)
        assert "# MASTER SERVICES AGREEMENT" in text
        assert "## 1. Charges" in text

    def test_a_horizontally_merged_cell_is_not_repeated(self, tmp_path):
        """python-docx hands back the same cell object for every column a merge
        spans, so reading row.cells straight out smears the heading across the
        row and invents columns."""
        import docx
        d = docx.Document()
        table = d.add_table(rows=2, cols=3)
        merged = table.rows[0].cells[0].merge(table.rows[0].cells[2])
        merged.text = "Commercial terms"
        for cell, value in zip(table.rows[1].cells, ["A", "B", "C"]):
            cell.text = value
        path = tmp_path / "merged.docx"
        d.save(str(path))
        text = extract_text(path)
        header = text.splitlines()[0]
        # Padded to the table's width — a pipe table has to stay rectangular —
        # but the heading itself appears once, not once per column it spans.
        assert header.count("Commercial terms") == 1, header
        assert header.startswith("Commercial terms")
        assert "A | B | C" in text

    def test_a_document_with_no_tables_is_plain_text(self, tmp_path):
        import docx
        d = docx.Document()
        d.add_paragraph("This Agreement is made on 1 April 2026.")
        d.add_paragraph("It runs for 24 months.")
        path = tmp_path / "plain.docx"
        d.save(str(path))
        assert extract_text(path).splitlines() == [
            "This Agreement is made on 1 April 2026.", "It runs for 24 months."]


class TestPdf:
    def test_a_positioned_table_is_recovered(self, contract_pdf):
        text = extract_text(contract_pdf)
        assert "Service | Unit | Rate (INR) | Notes" in text
        assert "L2 support | per month | 450,000 | Includes 200 tickets" in text

    def test_the_text_after_it_survives(self, contract_pdf):
        text = extract_text(contract_pdf)
        assert "This Agreement commences on 1 April 2026." in text

    def test_a_text_only_pdf_still_extracts(self, tmp_path):
        """Most contracts have no table on most pages; the common path must be
        untouched."""
        from app.services.pdf import text_to_pdf
        path = tmp_path / "plain.pdf"
        path.write_bytes(text_to_pdf("AGREEMENT", "The Vendor shall provide the Services. " * 20))
        assert "The Vendor shall provide the Services." in extract_text(path)


class TestClauseSegmentation:
    """Marking headings changes the text every clause boundary is found in, so
    the boundaries have to be re-checked against the marked form."""

    def test_a_marked_heading_starts_a_clause(self):
        from app.services.clauses import segment_text
        blocks = segment_text(
            "## 1. Charges\nThe Vendor shall invoice monthly for the services.\n"
            "## 2. Term\nThis Agreement runs for twenty-four months from the start.")
        assert len(blocks) == 2
        assert blocks[0].startswith("## 1. Charges")
        assert blocks[1].startswith("## 2. Term")

    def test_an_unnumbered_marked_heading_is_still_a_boundary(self):
        """"Charges" on its own reads as a short line; the mark is what makes
        it a heading."""
        from app.services.clauses import segment_text
        blocks = segment_text(
            "## Charges\nThe Vendor shall invoice monthly for the services rendered.\n"
            "## Term\nThis Agreement runs for twenty-four months from commencement.")
        assert len(blocks) == 2

    def test_a_table_stays_with_the_clause_it_belongs_to(self, contract_docx):
        from app.services.clauses import segment_text
        blocks = segment_text(extract_text(contract_docx))
        charges = [b for b in blocks if "1. Charges" in b]
        assert charges, blocks
        assert "L2 support | per month" in charges[0]


@pytest.mark.skipif(shutil.which("tesseract") is None,
                    reason="the Tesseract binary is not installed")
class TestScanned:
    def test_a_scanned_table_is_recovered(self, tmp_path, contract_pdf):
        """The whole OCR path against a real render, when the environment can
        run it. The unit tests above cover the logic everywhere else."""
        pytest.importorskip("pdf2image")
        if shutil.which("pdftoppm") is None:
            pytest.skip("poppler-utils is not installed")
        from pdf2image import convert_from_path
        image = convert_from_path(str(contract_pdf), dpi=150)[0]
        scan = tmp_path / "scan.png"
        image.save(str(scan))
        text = extract_text(scan)
        assert "Service | Unit" in text, text
        assert "450,000" in text
