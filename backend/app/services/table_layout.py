"""Recovering table structure from documents that no longer describe it.

A contract's commercial substance is usually in its tables — the rate card, the
service levels, the payment schedule. Flattening them to a run of words loses
which value belongs to which column, and that is exactly what the extractor,
the clause search and the reader all need.

DOCX still knows its own table structure, so that path only has to preserve it.
A PDF does not: it is glyphs at coordinates, and the columns are an artefact of
where those glyphs sit. OCR is the same problem one step worse. So both of those
go through the reconstruction here — detect the columns, put the cells back
together, and render the result as a pipe table.

Pipe tables (rather than keeping the spatial alignment) because the output is
consumed by more than a reader: whitespace runs do not survive the
normalisation the search and clause code apply, whereas a delimiter does, and
the AI extractor reads a pipe table far more reliably than a column of spaces.
"""
from __future__ import annotations

import re

# A run of at least this many spaces is a column gap rather than a word space.
# Two is too eager — proportional fonts leave two spaces after a full stop when
# rendered to a fixed-width grid. Three is the smallest gap that a laid-out PDF
# does not produce inside a sentence.
MIN_GAP = 3

# Fewer rows than this is not a table, it is a sentence that happens to contain
# a wide gap. A header and one data row is the smallest thing worth calling a
# table.
MIN_TABLE_ROWS = 2

# A single column is not a table either — it is an indented block, a
# right-aligned page number, or a signature line.
MIN_TABLE_COLS = 2


def render_table(rows: list[list[str]]) -> str:
    """Render rows as a pipe table, with a separator under the header.

    Ragged rows are padded rather than rejected: a merged cell or a missed
    column should cost alignment, not the whole table.
    """
    rows = [[(c or "").strip() for c in row] for row in rows if row is not None]
    rows = [row for row in rows if any(row)]
    if not rows:
        return ""
    width = max(len(row) for row in rows)
    rows = [row + [""] * (width - len(row)) for row in rows]

    out = [" | ".join(rows[0])]
    if len(rows) > 1:
        out.append(" | ".join(["---"] * width))
        out.extend(" | ".join(row) for row in rows[1:])
    return "\n".join(out)


def _gap_columns(lines: list[str]) -> list[int]:
    """Character positions where every line in the block has whitespace.

    A column boundary in laid-out text is a column of spaces running the whole
    height of the table. Taking the intersection across lines — rather than
    reading boundaries off the header — is what stops a long cell in one row
    from inventing a column the other rows do not have.
    """
    if not lines:
        return []
    width = max(len(ln) for ln in lines)
    padded = [ln.ljust(width) for ln in lines]
    return [i for i in range(width) if all(ln[i] == " " for ln in padded)]


def _split_points(lines: list[str]) -> list[int]:
    """Where to cut each line into cells: the start of each wide gap run."""
    blanks = _gap_columns(lines)
    if not blanks:
        return []
    runs: list[tuple[int, int]] = []
    start = prev = blanks[0]
    for col in blanks[1:]:
        if col == prev + 1:
            prev = col
            continue
        runs.append((start, prev))
        start = prev = col
    runs.append((start, prev))

    width = max(len(ln) for ln in lines)
    points = []
    for begin, end in runs:
        # A run reaching the end of the block is the right margin, not a column.
        if end >= width - 1:
            continue
        if end - begin + 1 >= MIN_GAP:
            points.append(begin)
    # A block indented as a whole starts with a gap; that is a margin too.
    return [p for p in points if p > 0]


def _cells(line: str, points: list[int]) -> list[str]:
    cells, prev = [], 0
    for point in points:
        cells.append(line[prev:point].strip())
        prev = point
    cells.append(line[prev:].strip())
    return cells


def _is_continuation(cells: list[str]) -> bool:
    """A wrapped cell: the row has content, but not in its first column.

    A long cell that wrapped leaves its overflow on the next line under the same
    column, with every earlier column empty. Merging those back is what turns
    "Includes 200 / tickets" into one cell instead of two rows.
    """
    return bool(cells) and not cells[0] and any(c for c in cells[1:])


# A clause number or list marker: 1, 1.2, 1.2.3, (a), a), (iv), IV.
_LIST_MARKER = re.compile(r"^\(?(?:\d+(?:\.\d+)*|[a-zA-Z]|[ivxlcIVXLC]+)\)?[.)]?$")


def _is_numbered_list(rows: list[list[str]]) -> bool:
    """Is this a numbered clause list rather than a table?

    Contracts number their clauses with a hanging indent:

        1.1    The Vendor shall provide the Services.
        1.2    The Company shall pay the Charges.

    which has the same shape as a two-column table. Rendering it as one puts a
    header separator under clause 1.1, implying it labels the rows below it.
    Only two-column blocks are judged this way — a third column means the
    numbers really are one field among several.
    """
    if not rows or max(len(r) for r in rows) != 2:
        return False
    return all(len(r) == 2 and _LIST_MARKER.match(r[0] or "") for r in rows)


def rows_from_block(lines: list[str]) -> list[list[str]] | None:
    """Parse a block of laid-out lines into table rows, or None if it is prose.

    Returns None rather than a one-column table so the caller can emit the block
    unchanged; a paragraph must not come back as a table with a `---` under its
    first line.
    """
    points = _split_points(lines)
    if not points:
        return None

    rows: list[list[str]] = []
    for line in lines:
        cells = _cells(line, points)
        if not any(cells):
            continue
        if _is_continuation(cells) and rows:
            # Append each fragment to the cell above it, so a wrapped sentence
            # reads as one value rather than two.
            for i, part in enumerate(cells):
                if not part:
                    continue
                while len(rows[-1]) <= i:
                    rows[-1].append("")
                rows[-1][i] = f"{rows[-1][i]} {part}".strip()
            continue
        rows.append(cells)

    if len(rows) < MIN_TABLE_ROWS:
        return None
    if max(len(r) for r in rows) < MIN_TABLE_COLS:
        return None
    # Every row being a single populated cell means the "columns" were an
    # accident of one long line, not a table.
    if all(sum(1 for c in r if c) < 2 for r in rows):
        return None
    if _is_numbered_list(rows):
        return None
    return rows


def _blocks(lines: list[str]):
    """Split lines into runs separated by blank lines, keeping the blanks."""
    block: list[str] = []
    for line in lines:
        if line.strip():
            block.append(line)
            continue
        if block:
            yield block
            block = []
        yield []
    if block:
        yield block


def _table_candidate(block: list[str]) -> tuple[list[str], list[str], list[str]]:
    """Split a block into (before, table, after).

    A rate card usually sits directly under its heading with no blank line
    between them, so the table's own lines have to be found inside the block
    rather than assumed to be all of it. Lines are taken from the first one that
    has a wide gap through to the last.
    """
    gapped = [i for i, ln in enumerate(block) if re.search(r"\S {%d,}\S" % MIN_GAP, ln)]
    if not gapped:
        return block, [], []
    first, last = gapped[0], gapped[-1]
    # The last row's cell may have wrapped, and its overflow line carries no
    # wide gap of its own — only the indent that puts it under its column. Left
    # out, that fragment escapes the table and lands in the following paragraph.
    while last + 1 < len(block):
        nxt = block[last + 1]
        if not nxt.strip() or len(nxt) - len(nxt.lstrip(" ")) < MIN_GAP:
            break
        last += 1
    return block[:first], block[first:last + 1], block[last + 1:]


def tables_from_layout(text: str) -> str:
    """Rewrite laid-out text so its tables become pipe tables.

    Anything that does not parse as a table is returned with its own spacing
    collapsed — the alignment padding is only useful for finding the columns,
    and leaving it in a paragraph makes the text harder to read and to search.
    """
    if not text:
        return ""
    out: list[str] = []
    for block in _blocks(text.splitlines()):
        if not block:
            out.append("")
            continue
        before, candidate, after = _table_candidate(block)
        rows = rows_from_block(candidate) if candidate else None
        if rows is None:
            out.extend(_collapse(ln) for ln in block)
            continue
        out.extend(_collapse(ln) for ln in before)
        out.append(render_table(rows))
        out.extend(_collapse(ln) for ln in after)
    # Collapse the runs of blank lines the block splitter leaves behind.
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out)).strip()


def _collapse(line: str) -> str:
    """Alignment padding out of a non-table line."""
    return re.sub(r" {2,}", " ", line).strip()


# ---------------------------------------------------------------------------
# OCR
# ---------------------------------------------------------------------------

def _split_words(words: list[dict], gap_px: int) -> list[tuple[int, str]]:
    """One OCR'd line as (x, text) cells, cut wherever the gap is column-wide."""
    ordered = sorted(words, key=lambda w: w["x"])
    cells: list[tuple[int, str]] = []
    current = [ordered[0]]
    for prev, word in zip(ordered, ordered[1:]):
        if word["x"] - (prev["x"] + prev["w"]) >= gap_px:
            cells.append((current[0]["x"], " ".join(w["t"] for w in current)))
            current = [word]
        else:
            current.append(word)
    cells.append((current[0]["x"], " ".join(w["t"] for w in current)))
    return cells


def render_ocr_block(lines: list[list[dict]], page_width: int) -> str:
    """A block of OCR'd lines as text, with any table inside it reconstructed.

    OCR records where every word sat, which is a better signal than a PDF's
    rendered spacing: a column gap is measured in pixels rather than inferred
    from a monospace grid.

    Tesseract's idea of a "block" is a layout region, and it routinely puts a
    heading, its paragraph and the table beneath them in one — so the table's
    own lines have to be found within the block. Lines outside it come back
    unchanged, because a paragraph rendered as a one-column table row is worse
    than no table at all.
    """
    lines = [ln for ln in lines if ln]
    if not lines:
        return ""
    gap_px = max(20, int(page_width * 0.02)) if page_width else 20
    split = [_split_words(words, gap_px) for words in lines]

    multi = [i for i, cells in enumerate(split) if len(cells) >= MIN_TABLE_COLS]
    if len(multi) < MIN_TABLE_ROWS:
        return "\n".join(" ".join(w["t"] for w in words) for words in lines)

    first, last = multi[0], multi[-1]
    # A wrapped cell leaves its overflow alone on the next line, indented under
    # its own column. Without this the fragment is dropped out of the table and
    # reads as a stray word in the following paragraph.
    left_margin = min(cells[0][0] for cells in split)
    while last + 1 < len(split):
        cells = split[last + 1]
        if len(cells) != 1 or cells[0][0] - left_margin < gap_px:
            break
        last += 1

    body = split[first:last + 1]
    # Snap cells onto shared columns so a row whose first cell is empty still
    # lines its values up under the right headings.
    starts = sorted({x for cells in body for x, _ in cells})
    columns: list[int] = []
    for x in starts:
        if not columns or x - columns[-1] >= gap_px:
            columns.append(x)

    rows: list[list[str]] = []
    for cells in body:
        row = [""] * len(columns)
        for x, text in cells:
            index = min(range(len(columns)), key=lambda i: abs(columns[i] - x))
            row[index] = f"{row[index]} {text}".strip()
        if rows and _is_continuation(row):
            for i, part in enumerate(row):
                if part:
                    rows[-1][i] = f"{rows[-1][i]} {part}".strip()
            continue
        rows.append(row)

    if len(rows) < MIN_TABLE_ROWS or _is_numbered_list(rows):
        return "\n".join(" ".join(w["t"] for w in words) for words in lines)

    def _plain(indices) -> list[str]:
        return [" ".join(w["t"] for w in lines[i]) for i in indices]

    parts = _plain(range(first))
    parts.append(render_table(rows))
    parts.extend(_plain(range(last + 1, len(lines))))
    return "\n".join(p for p in parts if p)
