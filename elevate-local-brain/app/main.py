"""FastAPI app & API routes. Binds to 127.0.0.1 only (see run.py)."""
from __future__ import annotations

import base64
import csv
import hashlib
import io
import json
import logging
import os
import re
import subprocess
import sys
import threading
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import config, database as db
from .parsers import docx_handler, pdf_handler, xlsx_handler
from .runtime import hidden_process_kwargs
from .services import ai_engine, conflict_stitcher, indexer, readiness, seed_demo
from .storage.base import FileInUseError
from .storage.local_onedrive import get_storage, reset_storage

log = logging.getLogger("elevate")
_watcher: indexer.DebouncedWatcher | None = None


def _start_watcher() -> None:
    global _watcher
    if os.environ.get("BRAIN_NO_WATCH") == "1":
        return
    _watcher = indexer.DebouncedWatcher()
    _watcher.start()


def _restart_watcher() -> None:
    global _watcher
    if _watcher:
        _watcher.stop()
        _watcher = None
    reset_storage()
    _start_watcher()


@asynccontextmanager
async def lifespan(app: FastAPI):
    global _watcher
    config.ensure_dirs()
    if config.current_provider() == "demo":
        seed_demo.seed(config.ONEDRIVE_DIR)
    n = indexer.full_scan()
    log.info("Indexed %d file(s) in %s", n, config.ONEDRIVE_DIR)
    _start_watcher()
    # Never block the window from appearing while Local AI warms up.
    if os.environ.get("ELEVATE_NO_AI_AUTOSTART") != "1":
        threading.Thread(target=ai_engine.ensure_running, daemon=True).start()
    db.audit("app_start", detail={"indexed": n, "provider": config.current_provider()})
    yield
    if _watcher:
        _watcher.stop()
    ai_engine.stop_private_engine()


app = FastAPI(title="Elevate MC — Workspace", lifespan=lifespan, docs_url=None, redoc_url=None)


@app.exception_handler(FileInUseError)
async def _in_use(_: Request, exc: FileInUseError):
    return JSONResponse(status_code=423, content={"detail": str(exc)})


@app.exception_handler(ai_engine.AIUnavailable)
async def _ai_down(_: Request, exc: ai_engine.AIUnavailable):
    return JSONResponse(status_code=503, content={"detail": str(exc), "ai_offline": True})


# ------------------------------------------------------------------ helpers
def _doc(doc_id: int) -> dict:
    d = db.query_one("SELECT * FROM documents WHERE id=?", (doc_id,))
    if not d:
        raise HTTPException(404, "Document not found")
    return d


def _sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _render(ext: str, data: bytes) -> dict:
    if ext == ".docx":
        return {"kind": "docx", "paragraphs": docx_handler.extract(data)}
    if ext == ".xlsx":
        return {"kind": "xlsx", "sheets": xlsx_handler.extract(data)}
    return {"kind": "pdf", "pages": pdf_handler.extract(data)}


# ------------------------------------------------------------------ status
@app.get("/api/health")
def health():
    stats = db.query_one("SELECT COUNT(*) AS docs FROM documents") or {}
    chunks = db.query_one("SELECT COUNT(*) AS n FROM fts_index") or {}
    open_c = db.query_one("SELECT COUNT(*) AS n FROM conflicts WHERE status='open'") or {}
    provider = config.current_provider()
    return {"ok": True, "ai": ai_engine.health(), "documents": stats.get("docs", 0),
            "chunks": chunks.get("n", 0), "open_conflicts": open_c.get("n", 0),
            "root": str(config.ONEDRIVE_DIR), "workspace": str(config.ONEDRIVE_DIR),
            "provider": provider, "provider_label": config.provider_label(provider),
            "max_file_mb": config.MAX_FILE_BYTES // (1024 * 1024)}


@app.get("/api/settings")
def get_settings():
    return {"settings": config.load_settings(), "models": config.AVAILABLE_MODELS,
            "provider": config.current_provider(), "provider_label": config.provider_label(),
            "workspace": str(config.ONEDRIVE_DIR)}


@app.get("/api/storage/detect")
def storage_detect():
    return config.detect_workspaces()


class StorageSwitchIn(BaseModel):
    provider: str
    path: str | None = None


@app.post("/api/storage/switch")
def storage_switch(body: StorageSwitchIn):
    try:
        selected = config.switch_workspace(body.provider, body.path)
    except ValueError as e:
        raise HTTPException(400, str(e))
    _restart_watcher()
    if selected["provider"] == "demo":
        # Demo files are ONLY ever written into the local demo workspace, never a cloud drive.
        seed_demo.seed(config.ONEDRIVE_DIR)
    count = indexer.rebuild_index()
    db.audit("workspace_switched", detail={"provider": selected["provider"], "path": selected["path"],
                                           "indexed": count})
    return {"ok": True, "provider": selected["provider"], "label": selected["label"],
            "path": selected["path"], "documents": count}


@app.post("/api/ai/start")
def ai_start():
    result = ai_engine.ensure_running()
    return {"ok": bool(result.get("online")), **result, "health": ai_engine.health()}


class PullIn(BaseModel):
    model: str


@app.post("/api/ai/pull")
def ai_pull(body: PullIn):
    try:
        return ai_engine.start_pull(body.model)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.get("/api/ai/pull/status")
def ai_pull_status():
    return ai_engine.pull_status()


@app.post("/api/ai/install")
def ai_install():
    return ai_engine.start_install()


@app.get("/api/ai/install/status")
def ai_install_status():
    return ai_engine.install_status()


class SettingsIn(BaseModel):
    model: str | None = None
    num_ctx: int | None = None
    keep_alive: str | None = None
    temperature: float | None = None
    theme: str | None = None


@app.post("/api/settings")
def set_settings(body: SettingsIn):
    s = config.save_settings(body.model_dump())
    db.audit("settings_changed", detail=s)
    return {"settings": s}


# ------------------------------------------------------------------ documents
@app.get("/api/documents")
def documents():
    return db.query("SELECT id, rel_path, name, ext, size, mtime, last_opened, edit_count FROM documents "
                    "ORDER BY rel_path")


@app.get("/api/radar")
def radar(limit: int = 8):
    return indexer.radar(limit)


@app.post("/api/reindex")
def reindex():
    for d in db.query("SELECT rel_path FROM documents"):
        indexer.index_file(d["rel_path"], force=True)
    n = indexer.full_scan()
    return {"ok": True, "new": n}


@app.get("/api/docs/{doc_id}")
def view_doc(doc_id: int):
    d = _doc(doc_id)
    data = get_storage().read_bytes(d["rel_path"])
    indexer.mark_opened(doc_id)
    return {"doc": d, "sha": _sha(data), "content": _render(d["ext"], data)}


@app.post("/api/docs/{doc_id}/open")
def open_in_office(doc_id: int):
    """Open the working file in its native desktop app (Word/Excel/PDF reader)."""
    p = get_storage().abs_path(_doc(doc_id)["rel_path"])
    try:
        if sys.platform.startswith("win"):
            os.startfile(str(p))  # type: ignore[attr-defined]
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(p)], **hidden_process_kwargs())
        else:
            subprocess.Popen(["xdg-open", str(p)], **hidden_process_kwargs())
    except Exception as e:
        raise HTTPException(500, f"Could not open file: {e}")
    indexer.mark_opened(doc_id)
    return {"ok": True}


@app.get("/api/docs/{doc_id}/download")
def download_doc(doc_id: int):
    d = _doc(doc_id)
    return FileResponse(get_storage().abs_path(d["rel_path"]), filename=d["name"])


# ------------------------------------------------------------------ search & ask
@app.get("/api/search")
def search(q: str, limit: int = 25, ext: str = "all"):
    try:
        ext_filter = indexer.normalize_ext(ext)
    except ValueError as e:
        raise HTTPException(400, str(e))
    res = indexer.search(q, limit, ext=ext_filter)
    for r in res:
        r.pop("content", None)
    db.audit("search", detail={
        "query": q[:500],
        "ext": ext_filter.lstrip(".") if ext_filter else "all",
        "results": len(res),
    })
    return res


class AskIn(BaseModel):
    question: str
    doc_id: int | None = None


def _cited_sources(result: dict, fallback: list[dict]) -> list[dict]:
    """Resolve 1-based citation numbers to the files and passages they point at."""
    sources = result.get("sources") or fallback
    cited = []
    for number in result.get("citations") or []:
        if isinstance(number, int) and 1 <= number <= len(sources):
            s = sources[number - 1]
            cited.append({
                "citation": number,
                "doc_id": s.get("doc_id"),
                "name": s.get("name"),
                "rel_path": s.get("rel_path"),
                "locator": s.get("locator"),
                "label": s.get("label"),
            })
    return cited


@app.post("/api/ask")
def ask(body: AskIn):
    snippets = indexer.search(body.question, limit=6, doc_id=body.doc_id)
    try:
        result = ai_engine.answer_question(body.question, snippets)
    except ai_engine.AIUnavailable as e:
        result = {"answer": None, "ai": False, "error": str(e), "sources": snippets, "citations": []}
    db.audit("ask", detail={
        "question": body.question[:200],
        "sources": len(result.get("sources") or snippets),
        "ai": bool(result.get("ai")),
        "citations": result.get("citations") or [],
        "cited_sources": _cited_sources(result, snippets),
    })
    return result


# ------------------------------------------------------------------ edits
class ProposeIn(BaseModel):
    doc_id: int
    instruction: str


class EditIn(BaseModel):
    locator: str
    new_text: str
    rationale: str = ""


class ApplyIn(BaseModel):
    doc_id: int
    base_sha: str
    edits: list[EditIn]
    instruction: str = ""


def _edit_items(ext: str, data: bytes, instruction: str) -> list[dict]:
    terms = set(re.findall(r"[a-z0-9]{3,}", instruction.lower())) - indexer._STOP
    if ext == ".docx":
        items = [{"locator": p["locator"], "text": p["text"]} for p in docx_handler.extract(data)
                 if not p.get("readonly") and p["text"].strip()]
        if len(items) > 30:
            scored = sorted(items, key=lambda it: -sum(t in it["text"].lower() for t in terms))[:20]
            keep = {it["locator"] for it in scored}
            items = [it for it in items if it["locator"] in keep]
        return items
    if ext == ".xlsx":
        items = []
        for sh in xlsx_handler.extract(data):
            for r in sh["rows"]:
                row_text = " ".join(c["value"] for c in r["cells"] if c).lower()
                if r["row"] == 1 or not terms or any(t in row_text for t in terms) \
                        or any(t in sh["name"].lower() for t in terms):
                    for c in r["cells"]:
                        if c:
                            items.append({"locator": f"{sh['name']}!{c['ref']}", "text": c["value"]})
        return items
    raise HTTPException(400, "PDFs are read-only")


def _preview(ext: str, data: bytes, edits: list[dict]) -> list[dict]:
    try:
        if ext == ".docx":
            return docx_handler.preview_edits(data, edits)
        if ext == ".xlsx":
            return xlsx_handler.preview_edits(data, edits)
    except ValueError as e:
        raise HTTPException(400, str(e))
    raise HTTPException(400, "PDFs are read-only")


@app.post("/api/edit/propose")
def propose(body: ProposeIn):
    d = _doc(body.doc_id)
    data = get_storage().read_bytes(d["rel_path"])
    items = _edit_items(d["ext"], data, body.instruction)
    prop = ai_engine.propose_edit(d["name"], d["ext"].lstrip("."), body.instruction, items)
    edits = [e.model_dump() for e in prop.edits]
    db.audit("edit_proposed", d["rel_path"], {"instruction": body.instruction[:200], "edits": len(edits)})
    return {"summary": prop.summary, "base_sha": _sha(data), "preview": _preview(d["ext"], data, edits)}


class PreviewIn(BaseModel):
    doc_id: int
    edits: list[EditIn]


@app.post("/api/edit/preview")
def preview(body: PreviewIn):
    d = _doc(body.doc_id)
    data = get_storage().read_bytes(d["rel_path"])
    return {"base_sha": _sha(data), "preview": _preview(d["ext"], data, [e.model_dump() for e in body.edits])}


@app.post("/api/edit/apply")
def apply(body: ApplyIn):
    d = _doc(body.doc_id)
    st = get_storage()
    data = st.read_bytes(d["rel_path"])
    if _sha(data) != body.base_sha:
        raise HTTPException(409, "The file changed since this preview was generated. Re-run the preview.")
    edits = [e.model_dump() for e in body.edits]
    if not edits:
        raise HTTPException(400, "No edits to apply")
    handler = docx_handler if d["ext"] == ".docx" else xlsx_handler if d["ext"] == ".xlsx" else None
    if handler is None:
        raise HTTPException(400, "PDFs are read-only")
    try:
        new = handler.apply_edits(data, edits)
    except ValueError as e:
        raise HTTPException(400, str(e))
    snap = st.write_bytes(d["rel_path"], new, reason=f"AI-assisted edit: {body.instruction[:120]}")
    indexer.index_file(d["rel_path"], force=True)
    indexer.mark_edited(d["rel_path"])
    db.audit("edit_applied", d["rel_path"], {"edits": edits, "snapshot_id": snap.get("id")})
    return {"ok": True, "snapshot": snap}


# ------------------------------------------------------------------ vault
@app.get("/api/versions")
def versions(rel_path: str | None = None):
    return get_storage().list_versions(rel_path)


@app.get("/api/versions/{vid}/preview")
def version_preview(vid: int):
    v, data = get_storage().version_bytes(vid)
    return {"version": v, "content": _render(Path(v["rel_path"]).suffix.lower(), data)}


@app.get("/api/versions/{vid}/download")
def version_download(vid: int):
    v, _ = get_storage().version_bytes(vid)
    return FileResponse(v["snapshot_path"], filename=Path(v["snapshot_path"]).name)


@app.post("/api/versions/{vid}/restore")
def version_restore(vid: int):
    res = get_storage().restore(vid)
    indexer.index_file(res["restored"]["rel_path"], force=True)
    return res


# ------------------------------------------------------------------ conflicts
@app.get("/api/conflicts")
def conflicts():
    return conflict_stitcher.list_conflicts()


class SimIn(BaseModel):
    doc_id: int


@app.post("/api/conflicts/simulate")
def simulate(body: SimIn):
    d = _doc(body.doc_id)
    try:
        return conflict_stitcher.simulate_phone_edit(d["rel_path"])
    except ValueError as e:
        raise HTTPException(400, str(e))


class PhoneSaveIn(BaseModel):
    rel_path: str
    base_sha: str
    content_b64: str


@app.post("/api/phone/save")
def phone_save(body: PhoneSaveIn):
    """Intake endpoint for the future companion Phone Web Portal."""
    try:
        content = base64.b64decode(body.content_b64)
    except Exception:
        raise HTTPException(400, "content_b64 is not valid base64.")
    try:
        return conflict_stitcher.receive_phone_save(body.rel_path, content, body.base_sha)
    except conflict_stitcher.PhoneSaveValidationError as e:
        raise HTTPException(400, str(e))
    except ValueError as e:
        raise HTTPException(409, str(e))


@app.get("/api/conflicts/{cid}")
def conflict_detail(cid: int):
    try:
        return conflict_stitcher.analyze(cid)
    except KeyError:
        raise HTTPException(404, "Conflict not found")
    except ValueError as e:
        raise HTTPException(400, str(e))


class StitchIn(BaseModel):
    change_id: str
    intent: str = ""


@app.post("/api/conflicts/{cid}/ai_stitch")
def conflict_ai(cid: int, body: StitchIn):
    try:
        return conflict_stitcher.ai_stitch_change(cid, body.change_id, body.intent)
    except KeyError:
        raise HTTPException(404, "Conflict or change not found")
    except ValueError as e:
        raise HTTPException(400, str(e))


class ResolveIn(BaseModel):
    mode: str = "stitch"   # stitch | keep_pc | keep_phone
    choices: dict[str, dict] = {}


@app.post("/api/conflicts/{cid}/preview")
def conflict_preview(cid: int, body: ResolveIn):
    try:
        return conflict_stitcher.preview_merged(cid, body.choices)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.post("/api/conflicts/{cid}/resolve")
def conflict_resolve(cid: int, body: ResolveIn):
    try:
        return conflict_stitcher.resolve(cid, body.choices, body.mode)
    except ValueError as e:
        raise HTTPException(400, str(e))


# ------------------------------------------------------------------ AI readiness
class ReadinessCreateIn(BaseModel):
    client_name: str = ""
    project_name: str = ""
    target_stage: str = "pilot"
    consultant_name: str = ""


class ReadinessUpdateIn(BaseModel):
    client_name: str | None = None
    project_name: str | None = None
    target_stage: str | None = None
    consultant_name: str | None = None
    status: str | None = None


class ReadinessResponseIn(BaseModel):
    score: int | None = None
    notes: str | None = None


class DevelopmentResponseIn(BaseModel):
    status: str | None = None
    response_text: str | None = None
    owner: str | None = None


class ReadinessExplainIn(BaseModel):
    question_id: str


@app.get("/api/readiness/schema")
def readiness_schema():
    return readiness.load_schema()


@app.get("/api/readiness")
def readiness_assessments():
    return readiness.list_assessments()


@app.post("/api/readiness", status_code=201)
def readiness_create(body: ReadinessCreateIn):
    try:
        created = readiness.create_assessment(body.model_dump())
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.audit("readiness_created", detail={
        "assessment_id": created["assessment"]["id"],
        "client": created["assessment"]["client_name"],
        "project": created["assessment"]["project_name"],
        "stage": created["assessment"]["target_stage"],
    })
    return created


@app.get("/api/readiness/{assessment_id}")
def readiness_detail(assessment_id: int):
    try:
        return readiness.get_assessment(assessment_id)
    except KeyError:
        raise HTTPException(404, "Assessment not found")


@app.patch("/api/readiness/{assessment_id}")
def readiness_update(assessment_id: int, body: ReadinessUpdateIn):
    try:
        return readiness.update_assessment(assessment_id, body.model_dump(exclude_unset=True))
    except KeyError:
        raise HTTPException(404, "Assessment not found")
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.delete("/api/readiness/{assessment_id}")
def readiness_delete(assessment_id: int):
    try:
        readiness.delete_assessment(assessment_id)
    except KeyError:
        raise HTTPException(404, "Assessment not found")
    db.audit("readiness_deleted", detail={"assessment_id": assessment_id})
    return {"ok": True}


@app.post("/api/readiness/{assessment_id}/duplicate", status_code=201)
def readiness_duplicate(assessment_id: int):
    try:
        copy = readiness.duplicate_assessment(assessment_id)
    except KeyError:
        raise HTTPException(404, "Assessment not found")
    db.audit("readiness_duplicated", detail={
        "source_id": assessment_id,
        "assessment_id": copy["assessment"]["id"],
    })
    return copy


@app.put("/api/readiness/{assessment_id}/responses/{question_id}")
def readiness_save_response(assessment_id: int, question_id: str, body: ReadinessResponseIn):
    try:
        return readiness.save_readiness_response(
            assessment_id, question_id, body.model_dump(exclude_unset=True))
    except KeyError:
        raise HTTPException(404, "Assessment not found")
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.put("/api/readiness/{assessment_id}/development/{question_id}")
def readiness_save_development(assessment_id: int, question_id: str,
                               body: DevelopmentResponseIn):
    try:
        return readiness.save_development_response(
            assessment_id, question_id, body.model_dump(exclude_unset=True))
    except KeyError:
        raise HTTPException(404, "Assessment not found")
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.get("/api/readiness/{assessment_id}/summary")
def readiness_summary(assessment_id: int):
    try:
        return readiness.get_summary(assessment_id)
    except KeyError:
        raise HTTPException(404, "Assessment not found")


@app.get("/api/readiness/{assessment_id}/export/xlsx")
def readiness_export(assessment_id: int):
    try:
        payload = readiness.build_workbook(assessment_id)
        filename = readiness.export_filename(assessment_id)
    except KeyError:
        raise HTTPException(404, "Assessment not found")
    db.audit("readiness_exported", detail={"assessment_id": assessment_id})
    return Response(
        content=payload,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.post("/api/readiness/{assessment_id}/explain")
def readiness_explain(assessment_id: int, body: ReadinessExplainIn):
    try:
        assessment = readiness.get_assessment(assessment_id)["assessment"]
        question = readiness.readiness_question(body.question_id)
    except KeyError:
        raise HTTPException(404, "Assessment not found")
    if question is None:
        raise HTTPException(404, "Readiness question not found")
    minimum = readiness.minimum_score(question, assessment["target_stage"])
    result = ai_engine.explain_readiness_question(
        question,
        question.get("level_name") or "Readiness",
        assessment["stage_label"],
        minimum,
        question.get("pre_pilot_priority"),
    )
    db.audit("readiness_explained", detail={
        "assessment_id": assessment_id, "question_id": body.question_id})
    return {"ok": True, "ai": True, "question_id": body.question_id, **result}


@app.post("/api/readiness/{assessment_id}/action-plan")
def readiness_action_plan(assessment_id: int):
    try:
        data = readiness.get_assessment(assessment_id)
    except KeyError:
        raise HTTPException(404, "Assessment not found")
    summary = data["summary"]
    if not summary.get("actions"):
        return {"ok": True, "ai": False, "plan": None,
                "message": "No gaps or incomplete items to plan."}
    plan = ai_engine.draft_readiness_action_plan(data["assessment"], summary)
    db.audit("readiness_action_plan", detail={
        "assessment_id": assessment_id, "actions": len(summary.get("actions") or [])})
    return {"ok": True, "ai": True, "plan": plan,
            "actions": len(summary.get("actions") or [])}


# ------------------------------------------------------------------ audit
AUDIT_COLUMNS = ("id", "ts", "action", "rel_path", "detail")


@app.get("/api/audit")
def audit(limit: int = 200):
    return db.query("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?", (limit,))


@app.get("/api/audit/export")
def audit_export(format: str = "csv"):
    fmt = format.strip().lower()
    if fmt not in ("csv", "json"):
        raise HTTPException(400, "format must be 'csv' or 'json'")
    rows = db.query("SELECT id, ts, action, rel_path, detail FROM audit_log ORDER BY id ASC")
    if fmt == "json":
        payload = json.dumps(rows, indent=2, ensure_ascii=False, default=str)
        media_type, filename = "application/json", "elevate-activity-log.json"
    else:
        buf = io.StringIO(newline="")
        writer = csv.DictWriter(buf, fieldnames=AUDIT_COLUMNS, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)
        payload, media_type, filename = buf.getvalue(), "text/csv", "elevate-activity-log.csv"
    return Response(
        content=payload,
        media_type=media_type,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ------------------------------------------------------------------ static UI
@app.get("/")
def index():
    return FileResponse(config.STATIC_DIR / "index.html")


@app.middleware("http")
async def no_cache_static(request: Request, call_next):
    resp: Response = await call_next(request)
    if request.url.path.startswith("/static") or request.url.path == "/":
        resp.headers["Cache-Control"] = "no-cache"
    return resp


app.mount("/static", StaticFiles(directory=str(config.STATIC_DIR)), name="static")
