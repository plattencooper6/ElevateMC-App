"""Word (.docx) handling: paragraph extraction, targeted edits, diffs, and paragraph-level rebuilds.

Locators: ``p:<index>`` refers to ``Document.paragraphs[index]`` (body paragraphs).
Table cells are extracted read-only as ``t:<table>:<row>:<col>`` for search.
"""
from __future__ import annotations

import copy
import difflib
import io

from docx import Document
from docx.oxml.ns import qn
from docx.text.paragraph import Paragraph


def _load(data: bytes):
    return Document(io.BytesIO(data))


def _save(doc) -> bytes:
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def extract(data: bytes) -> list[dict]:
    """Return paragraphs (with heading context) + table cells."""
    doc = _load(data)
    out, heading = [], ""
    for i, p in enumerate(doc.paragraphs):
        style = p.style.name if p.style is not None else ""
        if style.lower().startswith(("heading", "title")) and p.text.strip():
            heading = p.text.strip()
        out.append({"locator": f"p:{i}", "index": i, "text": p.text, "style": style, "section": heading})
    for ti, t in enumerate(doc.tables):
        for ri, row in enumerate(t.rows):
            for ci, cell in enumerate(row.cells):
                if cell.text.strip():
                    out.append({"locator": f"t:{ti}:{ri}:{ci}", "index": None, "text": cell.text,
                                "style": "Table", "section": f"Table {ti + 1}", "readonly": True})
    return out


def paragraph_texts(data: bytes) -> list[str]:
    return [p.text for p in _load(data).paragraphs]


def chunks_for_index(data: bytes, max_chars: int = 900) -> list[dict]:
    """Group paragraphs by section into FTS chunks of manageable size."""
    chunks, buf, start, section = [], [], None, ""
    for item in extract(data):
        if item.get("readonly"):
            chunks.append({"locator": item["locator"], "label": item["section"], "content": item["text"]})
            continue
        if not item["text"].strip():
            continue
        is_heading = item["style"].lower().startswith(("heading", "title"))
        size = sum(len(b) for b in buf)
        if buf and (is_heading or size + len(item["text"]) > max_chars):
            chunks.append({"locator": start, "label": section, "content": "\n".join(buf)})
            buf, start = [], None
        if start is None:
            start = item["locator"]
        section = item["section"] or section
        buf.append(item["text"])
    if buf:
        chunks.append({"locator": start, "label": section, "content": "\n".join(buf)})
    return chunks


def _set_paragraph_text(p, text: str) -> None:
    """Replace a paragraph's text while keeping the first run's formatting + paragraph style."""
    runs = p.runs
    if not runs:
        p.add_run(text)
        return
    runs[0].text = text
    for r in runs[1:]:
        r._element.getparent().remove(r._element)


def apply_edits(data: bytes, edits: list[dict]) -> bytes:
    """edits: [{locator: 'p:12', new_text: '...'}]. Untouched paragraphs are not modified."""
    doc = _load(data)
    paras = doc.paragraphs
    for e in edits:
        loc = e["locator"]
        if not loc.startswith("p:"):
            raise ValueError(f"Only paragraph locators are editable (got {loc})")
        idx = int(loc.split(":")[1])
        if not 0 <= idx < len(paras):
            raise ValueError(f"Paragraph {idx} out of range")
        _set_paragraph_text(paras[idx], e["new_text"])
    return _save(doc)


def preview_edits(data: bytes, edits: list[dict]) -> list[dict]:
    paras = _load(data).paragraphs
    out = []
    for e in edits:
        idx = int(e["locator"].split(":")[1])
        before = paras[idx].text if 0 <= idx < len(paras) else ""
        out.append({"locator": e["locator"], "before": before, "after": e["new_text"],
                    "word_diff": word_diff(before, e["new_text"]), "rationale": e.get("rationale", "")})
    return out


def word_diff(a: str, b: str) -> list[dict]:
    """Token-level diff for UI highlighting: [{op: equal|insert|delete, text}]."""
    ta, tb = a.split(" "), b.split(" ")
    out = []
    for op, i1, i2, j1, j2 in difflib.SequenceMatcher(None, ta, tb, autojunk=False).get_opcodes():
        if op == "equal":
            out.append({"op": "equal", "text": " ".join(ta[i1:i2])})
        else:
            if i2 > i1:
                out.append({"op": "delete", "text": " ".join(ta[i1:i2])})
            if j2 > j1:
                out.append({"op": "insert", "text": " ".join(tb[j1:j2])})
    return out


def set_paragraphs(base: bytes, new_texts: list[str]) -> bytes:
    """Rebuild the body paragraphs of ``base`` to match ``new_texts``.

    Unchanged paragraphs are left untouched (formatting intact); replaced paragraphs keep
    their style; inserted paragraphs clone the style of their neighbour; deleted are removed.
    """
    doc = _load(base)
    paras = list(doc.paragraphs)
    old = [p.text for p in paras]
    sm = difflib.SequenceMatcher(None, old, new_texts, autojunk=False)
    for op, i1, i2, j1, j2 in reversed(sm.get_opcodes()):
        if op == "equal":
            continue
        common = min(i2 - i1, j2 - j1)
        for k in range(common):
            _set_paragraph_text(paras[i1 + k], new_texts[j1 + k])
        if (j2 - j1) > common:  # insert extra paragraphs after the last handled one
            anchor = paras[i1 + common - 1] if common else (paras[i1 - 1] if i1 > 0 else None)
            template = paras[i1] if i1 < len(paras) else (paras[-1] if paras else None)
            extra = new_texts[j1 + common:j2]
            for text in (reversed(extra) if anchor is not None else extra):
                if template is None:
                    doc.add_paragraph(text)
                    continue
                el = copy.deepcopy(template._element)
                for child in list(el):
                    if child.tag != qn("w:pPr"):
                        el.remove(child)
                if anchor is not None:
                    anchor._element.addnext(el)
                else:
                    template._element.addprevious(el)
                Paragraph(el, template._parent).add_run(text)
        elif (i2 - i1) > common:
            for p in paras[i1 + common:i2]:
                p._element.getparent().remove(p._element)
    return _save(doc)
