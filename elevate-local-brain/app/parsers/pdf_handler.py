"""PDF handling — strictly read-only page-indexed text extraction."""
from __future__ import annotations

import io

from pypdf import PdfReader


def extract(data: bytes) -> list[dict]:
    reader = PdfReader(io.BytesIO(data))
    out = []
    for i, page in enumerate(reader.pages, start=1):
        try:
            text = page.extract_text() or ""
        except Exception:
            text = ""
        out.append({"locator": f"page:{i}", "page": i, "text": text.strip()})
    return out


def chunks_for_index(data: bytes) -> list[dict]:
    return [{"locator": p["locator"], "label": f"Page {p['page']}", "content": p["text"]}
            for p in extract(data) if p["text"]]
