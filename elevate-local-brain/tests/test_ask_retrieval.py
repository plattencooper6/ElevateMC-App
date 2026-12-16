"""Ask retrieval: whole-document scoped context and forgiving workspace search."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from docx import Document  # noqa: E402

from app import database as db  # noqa: E402
from app.services import ai_engine, indexer  # noqa: E402
from tests.test_core import PROPOSAL, WORKBOOK, client, env  # noqa: E402,F401


def _doc_id(rel_path: str) -> int:
    row = db.query_one("SELECT id FROM documents WHERE rel_path=?", (rel_path,))
    assert row, f"{rel_path} was not indexed"
    return row["id"]


def _capture_answer(captured: dict, answer: str = "Answer from the document [1]."):
    def fake(question, snippets):
        captured["question"] = question
        captured["snippets"] = snippets
        return {"answer": answer, "citations": [1], "confidence": "high",
                "sources": snippets, "ai": True}

    return fake


def test_scoped_ask_broad_typo_uses_whole_document_not_search(env, client, monkeypatch):
    doc_id = _doc_id(PROPOSAL)
    captured = {}

    # A small scoped document must bypass keyword search entirely.
    def no_search(*args, **kwargs):
        raise AssertionError("scoped small-document Ask should not run keyword search")

    monkeypatch.setattr(indexer, "search", no_search)
    monkeypatch.setattr(ai_engine, "answer_question", _capture_answer(captured))

    r = client.post("/api/ask", json={
        "question": "what is this talking about summerised",
        "doc_id": doc_id,
    })
    assert r.status_code == 200
    assert "couldn't find anything relevant" not in (r.json().get("answer") or "").lower()

    snippets = captured["snippets"]
    assert snippets and snippets[0].get("full_document") is True
    text = "\n\n".join(s["content"] for s in snippets)
    assert "AI Readiness Program" in text
    assert "$186,000" in text
    assert "Executive Summary" in text


def test_scoped_ask_passes_entire_small_document_to_ollama_prompt(env, monkeypatch):
    doc_id = _doc_id(PROPOSAL)
    snippets = indexer.scoped_ask_snippets(doc_id, "summerised")
    captured = {}

    class R:
        status_code = 200
        text = ""

        def raise_for_status(self):
            pass

        def json(self):
            return {"message": {"content": json.dumps(
                {"answer": "It is an Example Water proposal.", "citations": [1], "confidence": "high"})}}

    def fake_post(url, json=None, timeout=None):
        captured["payload"] = json
        return R()

    monkeypatch.setattr(ai_engine.httpx, "post", fake_post)
    result = ai_engine.answer_question("what is this talking about summerised", snippets)
    assert result["ai"] is True
    prompt = captured["payload"]["messages"][1]["content"]
    assert "$186,000" in prompt
    assert "Executive Summary" in prompt
    assert "Phase 3" in prompt


def test_scoped_ask_long_document_falls_back_to_representative_chunks(env, client, monkeypatch):
    rel_path = "Large Operations Manual.docx"
    path = env.root / rel_path
    doc = Document()
    doc.add_paragraph("Large Operations Manual")
    doc.add_paragraph("OPENING MARKER: This manual explains field operations and readiness.")
    filler = ("The operations team reviews maintenance scheduling, safety checks and readiness "
              "reporting before each client workshop. ")
    for i in range(220):
        doc.add_paragraph(f"Section {i}. {filler * 3}")
    doc.save(str(path))
    assert indexer.index_file(rel_path, force=True)
    doc_id = _doc_id(rel_path)

    chunks = indexer.document_chunks(doc_id)
    full_text = "\n\n".join(c["content"] for c in chunks)
    assert len(full_text) > indexer.SCOPED_FULL_TEXT_CHARS
    assert indexer.search("quantum zebra", doc_id=doc_id) == []

    captured = {}
    monkeypatch.setattr(ai_engine, "answer_question", _capture_answer(captured))
    r = client.post("/api/ask", json={
        "question": "What does this say about quantum zebras?",
        "doc_id": doc_id,
    })
    assert r.status_code == 200
    assert "couldn't find anything relevant" not in (r.json().get("answer") or "").lower()

    snippets = captured["snippets"]
    assert snippets
    assert snippets[0]["doc_id"] == doc_id
    assert "OPENING MARKER" in snippets[0]["content"]
    assert len(snippets) <= 6


def test_workspace_ask_matches_despite_filler_and_typo(env, client, monkeypatch):
    assert any(r["rel_path"] == PROPOSAL
               for r in indexer.search("what is this talking about fixed fea"))

    captured = {}
    monkeypatch.setattr(ai_engine, "answer_question", _capture_answer(captured))
    r = client.post("/api/ask", json={"question": "can you tell me about the fixed fea"})
    assert r.status_code == 200
    snippets = captured["snippets"]
    assert snippets
    assert any(s["rel_path"] == PROPOSAL for s in snippets)
    assert "couldn't find anything relevant" not in (r.json().get("answer") or "").lower()


def test_workspace_broad_summary_falls_back_to_document_chunks(env, client, monkeypatch):
    assert indexer.search("what is this talking about summerised")
    captured = {}
    monkeypatch.setattr(ai_engine, "answer_question", _capture_answer(captured))
    r = client.post("/api/ask", json={"question": "what is this talking about summerised"})
    assert r.status_code == 200
    assert captured["snippets"]
    assert len(captured["snippets"]) <= 6


def test_search_matches_filename_and_folder_path(env):
    rel_path = str(Path("Special Folder") / "Quarterly Zebra Brief.docx")
    path = env.root / rel_path
    path.parent.mkdir(parents=True, exist_ok=True)
    doc = Document()
    doc.add_paragraph("Unrelated body text about something else entirely.")
    doc.save(str(path))
    assert indexer.index_file(rel_path, force=True)

    for query in ("Quarterly Zebra", "Special Folder"):
        hits = indexer.search(query)
        assert any(h["rel_path"] == rel_path for h in hits), query


def test_scoped_ask_without_extracted_text_says_file_has_no_readable_text(env, client):
    rel_path = "Empty Notes.docx"
    Document().save(str(env.root / rel_path))
    assert indexer.index_file(rel_path, force=True)
    doc_id = _doc_id(rel_path)
    assert indexer.document_chunks(doc_id) == []

    r = client.post("/api/ask", json={"question": "summarise this", "doc_id": doc_id})
    assert r.status_code == 200
    body = r.json()
    assert body["ai"] is False
    assert "no readable text" in body["answer"].lower()


def test_existing_workspace_search_still_ranks_fixed_fee(env):
    assert indexer.search("fixed fee")[0]["rel_path"] == PROPOSAL
    assert indexer.search("the and of") == []
    assert any(r["rel_path"] == WORKBOOK for r in indexer.search("berth scheduling"))
