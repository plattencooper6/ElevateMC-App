"""Core unit tests: parsers, FTS search, snapshots-before-edit, conflict detection & stitching."""
from __future__ import annotations

import base64
import csv
import hashlib
import io
import json
import re
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app import config, database as db  # noqa: E402
from app.parsers import docx_handler, pdf_handler, xlsx_handler  # noqa: E402
from app.services import ai_engine, conflict_stitcher, indexer, seed_demo  # noqa: E402
from app.storage import local_onedrive  # noqa: E402

PROPOSAL = "Clients/Example Water/Example Water - AI Readiness Proposal.docx"
WORKBOOK = f"Firm/{config.APP_NAME} - Project Tracker & AI Readiness Register.xlsx"
POLICY = "Firm/Responsible AI Use Policy.pdf"


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(config, "DEMO_DIR", tmp_path / "demo_workspace")
    monkeypatch.setattr(config, "ONEDRIVE_DIR", tmp_path / "demo_workspace")
    monkeypatch.setattr(config, "RECOVERY_DIR", tmp_path / "_recovery")
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "app.db")
    monkeypatch.setattr(config, "SETTINGS_PATH", tmp_path / "settings.json")
    db.reset_connection()
    local_onedrive.reset_storage()
    config.ensure_dirs()
    assert config.ONEDRIVE_DIR == (tmp_path / "demo_workspace").resolve()
    seed_demo.seed(config.ONEDRIVE_DIR)
    indexer.full_scan()
    yield local_onedrive.get_storage()
    db.reset_connection()
    local_onedrive.reset_storage()


@pytest.fixture()
def client(env, monkeypatch):
    monkeypatch.setenv("WORKSPACE_NO_WATCH", "1")
    monkeypatch.setenv("WORKSPACE_NO_AI_AUTOSTART", "1")
    from fastapi.testclient import TestClient
    from app.main import app
    with TestClient(app) as c:
        yield c


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


# ---------------------------------------------------------------- parsers
def test_pdf_generator_text_extracts_cleanly():
    pages = seed_demo.POLICY_PDF
    data = seed_demo.make_pdf(pages, "Policy")
    extracted = pdf_handler.extract(data)
    assert len(extracted) == len(pages)
    for page, exp_lines in zip(extracted, pages):
        got = [ln.strip() for ln in page["text"].splitlines() if ln.strip()]
        assert got == [ln for ln in exp_lines if ln.strip()], f"page {page['page']} mismatch"


def test_docx_extract_and_targeted_edit_preserves_others(env):
    data = env.read_bytes(PROPOSAL)
    paras = docx_handler.extract(data)
    target = next(p for p in paras if "fixed fee" in p["text"])
    assert target["section"] == "3. Commercials"
    before = docx_handler.paragraph_texts(data)
    new = docx_handler.apply_edits(data, [{"locator": target["locator"], "new_text": "Fee is $199,000 ex GST."}])
    after = docx_handler.paragraph_texts(new)
    assert after[target["index"]] == "Fee is $199,000 ex GST."
    assert [t for i, t in enumerate(after) if i != target["index"]] == \
           [t for i, t in enumerate(before) if i != target["index"]]
    from docx import Document
    styles = [p.style.name for p in Document(io.BytesIO(new)).paragraphs]
    assert styles == [p.style.name for p in Document(io.BytesIO(data)).paragraphs]


def test_docx_set_paragraphs_insert_delete(env):
    data = env.read_bytes(PROPOSAL)
    texts = docx_handler.paragraph_texts(data)
    new_texts = texts[:3] + ["Inserted paragraph A", "Inserted paragraph B"] + texts[3:5] + texts[6:]
    out = docx_handler.set_paragraphs(data, new_texts)
    assert docx_handler.paragraph_texts(out) == new_texts


def test_xlsx_targeted_cell_edit_preserves_formulas(env):
    data = env.read_bytes(WORKBOOK)
    before = xlsx_handler.cell_map(data)
    assert before["Project Tracker!F2"] == "=D2-E2"
    assert before["AI Readiness Scores!D1"].startswith("Sector Readiness")
    new = xlsx_handler.apply_edits(data, [{"locator": "AI Readiness Scores!E3", "new_text": "4"}])
    after = xlsx_handler.cell_map(new)
    assert after["AI Readiness Scores!E3"] == "4"
    diff = xlsx_handler.diff_maps(before, after)
    assert [d["locator"] for d in diff] == ["AI Readiness Scores!E3"]
    assert after["AI Readiness Scores!G3"] == "=ROUND(AVERAGE(D3:F3),2)"


def test_xlsx_bad_ref_rejected(env):
    with pytest.raises(ValueError):
        xlsx_handler.apply_edits(env.read_bytes(WORKBOOK), [{"locator": "Nope!A1", "new_text": "x"}])


# ---------------------------------------------------------------- search & storage
def test_fts_search_across_types(env):
    assert indexer.search("fixed fee")[0]["rel_path"] == PROPOSAL
    assert any(r["rel_path"] == POLICY for r in indexer.search("Privacy Officer leakage"))
    assert any(r["rel_path"] == WORKBOOK for r in indexer.search("berth scheduling"))
    assert indexer.search("the and of") == []


def test_ignores_office_lock_and_tmp_files(env):
    (env.root / "Firm" / "~$Readiness.docx").write_bytes(b"lock")
    (env.root / "Firm" / "scratch.tmp").write_bytes(b"tmp")
    names = [f.name for f in env.list_files()]
    assert "~$Readiness.docx" not in names and "scratch.tmp" not in names
    assert len(names) == 5


def test_write_always_snapshots_first(env):
    original = env.read_bytes(PROPOSAL)
    edited = docx_handler.apply_edits(original, [{"locator": "p:1", "new_text": "changed"}])
    snap = env.write_bytes(PROPOSAL, edited, reason="test")
    assert Path(snap["path"]).read_bytes() == original
    assert env.read_bytes(PROPOSAL) == edited
    v = env.list_versions(PROPOSAL)[0]
    assert v["kind"] == "pre_edit" and v["sha256"] == sha(original)
    env.restore(v["id"])
    assert env.read_bytes(PROPOSAL) == original
    assert env.list_versions(PROPOSAL)[0]["kind"] == "pre_restore"


def test_radar_ranks_recently_edited_first(env):
    data = env.read_bytes(WORKBOOK)
    env.write_bytes(WORKBOOK, xlsx_handler.apply_edits(data, [{"locator": "Resourcing!D2", "new_text": "7"}]),
                    reason="t")
    indexer.index_file(WORKBOOK, force=True)
    indexer.mark_edited(WORKBOOK)
    assert indexer.radar()[0]["rel_path"] == WORKBOOK


# ---------------------------------------------------------------- conflicts
def test_three_way_lines_classification():
    base = ["a", "b", "c", "d", "e"]
    pc = ["a", "B-pc", "c", "D-pc", "e"]
    phone = ["a", "b", "c", "D-phone", "e", "f"]
    ch = conflict_stitcher.three_way_lines(base, pc, phone)
    kinds = [c["kind"] for c in ch]
    assert kinds == ["pc_only", "clash", "phone_only"]


def test_docx_conflict_preserves_both_copies_and_stitches(env, monkeypatch):
    res = conflict_stitcher.simulate_phone_edit(PROPOSAL)
    assert res["conflict"]
    cid = res["conflict_id"]
    a = conflict_stitcher.analyze(cid)
    assert a["counts"]["clash"] == 1 and a["counts"]["pc_only"] == 1 and a["counts"]["phone_only"] == 1
    c = a["conflict"]
    pc_bytes, phone_bytes = Path(c["pc_path"]).read_bytes(), Path(c["phone_path"]).read_bytes()

    clash = next(x for x in a["changes"] if x["kind"] == "clash")
    with pytest.raises(ValueError):
        conflict_stitcher.build_merged(cid, {})  # clash requires a decision

    monkeypatch.setattr(ai_engine, "stitch", lambda *a, **k: ai_engine.StitchResult(
        merged_text="MERGED: Q1 2027 start confirmed; client prefers mid-February kickoff.", explanation="x"))
    s = conflict_stitcher.ai_stitch_change(cid, clash["id"], "keep both")
    out = conflict_stitcher.resolve(cid, {clash["id"]: {"choice": "ai", "text": s["merged_text"]}})
    final = docx_handler.paragraph_texts(env.read_bytes(PROPOSAL))
    assert "MERGED: Q1 2027 start confirmed; client prefers mid-February kickoff." in final
    assert any("(Reviewed and tightened on PC.)" in t for t in final)
    assert any("board sponsor is Sarah Nguyen" in t for t in final)
    # untouched originals remain in vault
    assert Path(c["pc_path"]).read_bytes() == pc_bytes
    assert Path(c["phone_path"]).read_bytes() == phone_bytes
    kinds = {v["kind"] for v in env.list_versions(PROPOSAL)}
    assert {"pc_copy", "phone_copy", "base", "pre_merge"} <= kinds
    assert Path(out["pre_merge_snapshot"]["path"]).read_bytes() == pc_bytes
    assert db.query_one("SELECT status FROM conflicts WHERE id=?", (cid,))["status"] == "resolved"


def test_xlsx_conflict_keep_phone_per_clash(env):
    res = conflict_stitcher.simulate_phone_edit(WORKBOOK)
    cid = res["conflict_id"]
    a = conflict_stitcher.analyze(cid)
    clash = next(x for x in a["changes"] if x["kind"] == "clash")
    pc_only = next(x for x in a["changes"] if x["kind"] == "pc_only")
    ph_only = next(x for x in a["changes"] if x["kind"] == "phone_only")
    conflict_stitcher.resolve(cid, {clash["id"]: {"choice": "phone"}})
    cm = xlsx_handler.cell_map(env.read_bytes(WORKBOOK))
    assert cm[clash["locator"]] == clash["phone"][0]
    assert cm[pc_only["locator"]] == pc_only["pc"][0]
    assert cm[ph_only["locator"]] == ph_only["phone"][0]
    assert cm["Project Tracker!F2"] == "=D2-E2"


def test_phone_fast_forward_when_no_conflict(env):
    cur = env.read_bytes(WORKBOOK)
    phone = xlsx_handler.apply_edits(cur, [{"locator": "Resourcing!D3", "new_text": "20"}])
    res = conflict_stitcher.receive_phone_save(WORKBOOK, phone, sha(cur))
    assert res == {"conflict": False}
    assert env.read_bytes(WORKBOOK) == phone


# ---------------------------------------------------------------- AI client safety
def test_ai_payload_is_local_and_compact(env, monkeypatch):
    captured = {}

    class R:
        status_code = 200
        text = ""

        def raise_for_status(self):
            pass

        def json(self):
            return {"message": {"content": json.dumps({"answer": "ok", "citations": [1], "confidence": "high"})}}

    def fake_post(url, json=None, timeout=None):
        captured["url"], captured["json"] = url, json
        return R()

    monkeypatch.setattr(ai_engine.httpx, "post", fake_post)
    monkeypatch.setattr(ai_engine, "_models", lambda: ["gemma3:1b", "gemma3:4b"])
    res = ai_engine.answer_question("fee?", indexer.search("fixed fee", limit=3))
    assert res["answer"] == "ok"
    assert captured["url"].startswith("http://127.0.0.1:11434/")
    p = captured["json"]
    assert p["model"] == "gemma3:1b" and p["options"]["num_ctx"] == 4096
    assert p["options"]["num_predict"] == 280
    assert p["keep_alive"] == "30m" and p["think"] is False and p["stream"] is False
    assert p["format"]["type"] == "object"


def test_ai_offline_raises_clean_error(env, monkeypatch):
    def boom(*a, **k):
        raise ai_engine.httpx.ConnectError("refused")
    monkeypatch.setattr(ai_engine.httpx, "post", boom)
    with pytest.raises(ai_engine.AIUnavailable):
        ai_engine.stitch("a", "b", "c", "")


# ---------------------------------------------------------------- hardened phone intake
def _phone_payload(rel_path: str, content: bytes, base_sha: str) -> dict:
    return {"rel_path": rel_path, "base_sha": base_sha,
            "content_b64": base64.b64encode(content).decode("ascii")}


def test_phone_save_rejects_pdf_and_malformed_files(env, client):
    pdf = env.read_bytes(POLICY)
    r = client.post("/api/phone/save", json=_phone_payload(POLICY, b"NOT A PDF", sha(pdf)))
    assert r.status_code == 400
    assert "Only .docx and .xlsx" in r.json()["detail"]
    assert env.read_bytes(POLICY) == pdf

    for rel_path, bad in ((PROPOSAL, b"not a docx"), (WORKBOOK, b"not an xlsx")):
        original = env.read_bytes(rel_path)
        r = client.post("/api/phone/save", json=_phone_payload(rel_path, bad, sha(original)))
        assert r.status_code == 400
        assert "not a valid" in r.json()["detail"].lower()
        assert env.read_bytes(rel_path) == original
    assert db.query_one("SELECT COUNT(*) AS n FROM conflicts")["n"] == 0


def test_phone_save_validates_before_creating_conflict(env, client):
    for rel_path, bad in ((POLICY, b"NOT A PDF"), (PROPOSAL, b"not a docx"), (WORKBOOK, b"not an xlsx")):
        original = env.read_bytes(rel_path)
        r = client.post("/api/phone/save", json=_phone_payload(rel_path, bad, "0" * 64))
        assert r.status_code == 400
        assert env.read_bytes(rel_path) == original
    assert db.query_one("SELECT COUNT(*) AS n FROM conflicts")["n"] == 0


def test_phone_save_still_accepts_valid_fast_forward(env, client):
    current = env.read_bytes(PROPOSAL)
    phone = docx_handler.apply_edits(current, [{"locator": "p:1", "new_text": "Phone fast-forward edit."}])
    r = client.post("/api/phone/save", json=_phone_payload(PROPOSAL, phone, sha(current)))
    assert r.status_code == 200
    assert r.json() == {"conflict": False}
    assert env.read_bytes(PROPOSAL) == phone


def test_conflict_detail_returns_400_for_unsupported_file(env, client):
    pdf = env.read_bytes(POLICY)
    folder = env.vault / "legacy-conflict"
    folder.mkdir(parents=True, exist_ok=True)
    paths = []
    for name in ("base.pdf", "pc.pdf", "phone.pdf"):
        p = folder / name
        p.write_bytes(pdf)
        paths.append(str(p))
    cid = db.execute(
        "INSERT INTO conflicts(rel_path, base_path, pc_path, phone_path, status, detail, created_at) "
        "VALUES (?,?,?,?, 'open', ?, ?)",
        (POLICY, *paths, "{}", db.now_iso())).lastrowid
    r = client.get(f"/api/conflicts/{cid}")
    assert r.status_code == 400
    assert "Only .docx and .xlsx" in r.json()["detail"]


# ---------------------------------------------------------------- search filters & audit export
@pytest.mark.parametrize("ext, expected", [("docx", ".docx"), (".xlsx", ".xlsx"), ("pdf", ".pdf")])
def test_search_filters_by_file_type(env, client, ext, expected):
    r = client.get("/api/search", params={"q": "readiness", "ext": ext})
    assert r.status_code == 200
    rows = r.json()
    assert rows
    assert {row["ext"] for row in rows} == {expected}


def test_search_all_types_and_rejects_unknown_filter(env, client):
    r = client.get("/api/search", params={"q": "readiness", "ext": "all"})
    assert r.status_code == 200
    assert {row["ext"] for row in r.json()} >= {".docx", ".xlsx", ".pdf"}
    assert client.get("/api/search", params={"q": "readiness", "ext": "pptx"}).status_code == 400


def test_audit_logs_search_and_cited_ask_sources(env, client, monkeypatch):
    search = client.get("/api/search", params={"q": "fixed fee", "ext": "docx"})
    assert search.status_code == 200 and search.json()
    rows = client.get("/api/audit", params={"limit": 100}).json()
    search_row = next(r for r in rows if r["action"] == "search")
    detail = json.loads(search_row["detail"])
    assert detail == {"query": "fixed fee", "ext": "docx", "results": len(search.json())}

    def fake_answer(question, snippets):
        assert snippets
        return {"answer": "The fixed fee is $186,000 [1].", "citations": [1],
                "confidence": "high", "sources": snippets, "ai": True}

    monkeypatch.setattr(ai_engine, "answer_question", fake_answer)
    answer = client.post("/api/ask", json={"question": "What is the fixed fee?"})
    assert answer.status_code == 200
    assert answer.json()["citations"] == [1]

    rows = client.get("/api/audit", params={"limit": 100}).json()
    ask_row = next(r for r in rows if r["action"] == "ask")
    detail = json.loads(ask_row["detail"])
    assert detail["citations"] == [1]
    assert detail["sources"] >= 1
    cited = detail["cited_sources"][0]
    assert cited["citation"] == 1
    assert cited["name"] == "Example Water - AI Readiness Proposal.docx"
    assert cited["rel_path"] == PROPOSAL
    assert cited["doc_id"] and cited["locator"]


def test_audit_export_csv_and_json(env, client):
    client.get("/api/search", params={"q": "fixed fee", "ext": "docx"})

    j = client.get("/api/audit/export", params={"format": "json"})
    assert j.status_code == 200
    assert j.headers["content-type"].startswith("application/json")
    assert "attachment" in j.headers["content-disposition"]
    assert ".json" in j.headers["content-disposition"]
    assert any(row["action"] == "search" for row in j.json())

    c = client.get("/api/audit/export", params={"format": "csv"})
    assert c.status_code == 200
    assert c.headers["content-type"].startswith("text/csv")
    assert "attachment" in c.headers["content-disposition"]
    assert ".csv" in c.headers["content-disposition"]
    rows = list(csv.DictReader(io.StringIO(c.text)))
    assert rows and rows[0]["action"] == "app_start"
    assert {"id", "ts", "action", "rel_path", "detail"} <= set(rows[0])
    assert any(row["action"] == "search" for row in rows)
    assert client.get("/api/audit/export", params={"format": "xml"}).status_code == 400


def test_docs_ui_disabled_and_ui_has_no_external_assets(env, client):
    assert client.get("/api/docs-ui").status_code == 404

    html = client.get("/").text
    assert "cdn.jsdelivr.net" not in html
    assert "http://" not in html and "https://" not in html
    assert not re.search(r'(?:src|href)\s*=\s*["\'](?:https?:)?//', html, re.IGNORECASE)

    for path in ("/static/app.js", "/static/styles.css"):
        text = client.get(path).text
        assert "cdn.jsdelivr.net" not in text
        external = [url for url in re.findall(r'https?://[^\s"\'<>)]+', text)
                    if not re.match(r'https?://(?:127\.0\.0\.1|localhost|www\.w3\.org)(?::|/|$)', url)]
        assert external == []
