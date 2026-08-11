"""Minimal, dependency-free DOCX (OOXML) writer for the authoring module.

Builds a valid .docx from the structured document model (headings, paragraphs,
merge values) and a redline variant that shows tracked changes as underlined
insertions / struck-through deletions. Pure-Python (zipfile + string XML) so it
works on the air-gapped server without python-docx.
"""
from __future__ import annotations

import io
import zipfile
from xml.sax.saxutils import escape

CONTENT_TYPES = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Override PartName="/word/document.xml" '
    'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    '<Override PartName="/word/styles.xml" '
    'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
    '</Types>'
)
RELS = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" '
    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
    'Target="word/document.xml"/></Relationships>'
)
_W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'

# Document defaults: a serif contract font (Times New Roman, 12pt) so exported
# files retain the look of a typical source contract rather than the Office
# default sans-serif. Referenced from document.xml via DOC_RELS below.
STYLES = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    f'<w:styles {_W}><w:docDefaults><w:rPrDefault><w:rPr>'
    '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>'
    '<w:sz w:val="24"/><w:szCs w:val="24"/>'
    '</w:rPr></w:rPrDefault></w:docDefaults></w:styles>'
)
DOC_RELS = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" '
    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" '
    'Target="styles.xml"/></Relationships>'
)


def _run(text: str, *, bold=False, italic=False, size=None, underline=False, strike=False, color=None) -> str:
    props = []
    if bold:
        props.append("<w:b/>")
    if italic:
        props.append("<w:i/>")
    if underline:
        props.append('<w:u w:val="single"/>')
    if strike:
        props.append("<w:strike/>")
    if color:
        props.append(f'<w:color w:val="{color}"/>')
    if size:
        props.append(f'<w:sz w:val="{size}"/><w:szCs w:val="{size}"/>')
    rpr = f"<w:rPr>{''.join(props)}</w:rPr>" if props else ""
    return f'<w:r>{rpr}<w:t xml:space="preserve">{escape(text)}</w:t></w:r>'


def _para(runs: str, *, heading=False, indent=0) -> str:
    spacing = '<w:spacing w:before="160" w:after="80"/>' if heading else '<w:spacing w:after="120"/>'
    ind = f'<w:ind w:left="{indent * 360}"/>' if indent else ""
    # Body text is justified to match the on-screen editor; headings stay left.
    jc = "" if heading else '<w:jc w:val="both"/>'
    return f"<w:p><w:pPr>{spacing}{ind}{jc}</w:pPr>{runs}</w:p>"


def _resolve(field: str, fields: dict) -> str:
    from .authoring import _display
    return _display(field, fields or {})


_MARKS = {"bold", "italic", "underline", "strike"}


def _inline_runs(block: dict, fields: dict, *, heading=False, size=None) -> str:
    """Render a block's inline nodes as runs, honoring bold/italic/underline/strike."""
    parts = []
    for inline in block.get("content", []) or []:
        marks = {m.get("type") for m in (inline.get("marks") or [])}
        style = dict(bold=heading or "bold" in marks, italic="italic" in marks,
                     underline="underline" in marks, strike="strike" in marks, size=size)
        if inline.get("type") == "text":
            parts.append(_run(inline.get("text", ""), **style))
        elif inline.get("type") == "mergeField":
            val = _resolve((inline.get("attrs") or {}).get("field", ""), fields)
            parts.append(_run(val, **style))
    return "".join(parts)


def _walk_blocks(blocks, fields, paras, *, list_kind=None, depth=0):
    counter = 0
    for block in blocks or []:
        btype = block.get("type")
        if btype in ("bulletList", "orderedList"):
            _walk_blocks(block.get("content"), fields, paras, list_kind=btype, depth=depth + 1)
        elif btype == "listItem":
            counter += 1
            children = block.get("content") or []
            if children:
                marker = f"{counter}. " if list_kind == "orderedList" else "• "
                runs = _run(marker) + _inline_runs(children[0], fields)
                paras.append(_para(runs, indent=depth))
                _walk_blocks(children[1:], fields, paras, depth=depth)
        elif btype == "heading":
            level = (block.get("attrs") or {}).get("level", 2)
            size = 32 if level == 1 else 26
            runs = _inline_runs(block, fields, heading=True, size=size)
            if runs:
                paras.append(_para(runs, heading=True))
        else:
            runs = _inline_runs(block, fields)
            if runs:
                paras.append(_para(runs, indent=depth))


def _body_from_doc(doc: dict, fields: dict) -> str:
    paras: list[str] = []
    _walk_blocks((doc or {}).get("content", []) or [], fields, paras)
    return "".join(paras)


def _package(body_xml: str) -> bytes:
    document = (f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                f'<w:document {_W}><w:body>{body_xml}'
                f'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>'
                f'<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>'
                f'</w:body></w:document>')
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", CONTENT_TYPES)
        z.writestr("_rels/.rels", RELS)
        z.writestr("word/document.xml", document)
        z.writestr("word/_rels/document.xml.rels", DOC_RELS)
        z.writestr("word/styles.xml", STYLES)
    return buf.getvalue()


def document_to_docx(title: str, doc: dict, fields: dict) -> bytes:
    body = _para(_run(title.upper(), bold=True, size=36), heading=True)
    body += _body_from_doc(doc, fields)
    return _package(body)


def redline_to_docx(title: str, doc: dict, fields: dict, changes: list[dict]) -> bytes:
    """Clean document followed by a redline section: each proposed change with
    its deletion (struck-through) and insertion (underlined) and disposition."""
    body = _para(_run(title.upper(), bold=True, size=36), heading=True)
    body += _body_from_doc(doc, fields)
    body += _para(_run("PROPOSED CHANGES (REDLINE)", bold=True, size=28), heading=True)
    if not changes:
        body += _para(_run("No vendor changes recorded."))
    for c in changes:
        header = f"{c.get('clause_type') or 'General'} — {c.get('change_type')} " \
                 f"[{c.get('disposition', 'PENDING')}] by {c.get('author_email') or 'vendor'}"
        body += _para(_run(header, bold=True))
        if c.get("original_text"):
            body += _para(_run("− ", bold=True, color="C00000") +
                          _run(c["original_text"], strike=True, color="C00000"))
        if c.get("proposed_text"):
            body += _para(_run("+ ", bold=True, color="008000") +
                          _run(c["proposed_text"], underline=True, color="008000"))
        if c.get("rationale"):
            body += _para(_run(f"Vendor rationale: {c['rationale']}", size=20))
        if c.get("disposition_reason"):
            body += _para(_run(f"Decision: {c['disposition_reason']}", size=20))
        if c.get("countered_text"):
            body += _para(_run(f"Counter: {c['countered_text']}", size=20))
    return _package(body)
