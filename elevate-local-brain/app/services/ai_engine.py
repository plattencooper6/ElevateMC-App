"""Local-only Ollama client, silent auto-start, model pull progress and structured outputs.

All inference requests go to config.OLLAMA_HOST (127.0.0.1). The only other network
operation is an explicit, user-triggered Ollama engine download on Windows.
"""
from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
import zipfile
from pathlib import Path
from urllib.parse import urlparse

import httpx
from pydantic import BaseModel, Field, ValidationError

from .. import config
from ..runtime import hidden_process_kwargs

log = logging.getLogger("elevate.ai")


class AIUnavailable(Exception):
    pass


OFFLINE_MESSAGE = "Local AI is not running yet. Open Settings and choose Start Local AI."
MODEL_MESSAGE = "The selected local model is not downloaded yet. Open Settings and choose Download."
INSTALL_MESSAGE = "The Local AI engine is not installed yet. Open Settings and choose Install Local AI Engine."


def _is_windows() -> bool:
    return sys.platform.startswith("win")


def private_engine_exe() -> Path:
    """The portable engine Elevate MC owns: %LOCALAPPDATA%\\Elevate MC\\engine\\ollama.exe."""
    return config.engine_dir() / "ollama.exe"


def ollama_exe() -> str | None:
    """Prefer our private headless engine, then fall back to a system Ollama."""
    private = private_engine_exe()
    if private.is_file():
        return str(private)
    found = shutil.which("ollama")
    if found:
        return found
    if _is_windows():
        local = os.environ.get("LOCALAPPDATA")
        if local:
            exe = Path(local) / "Programs" / "Ollama" / "ollama.exe"
            if exe.exists():
                return str(exe)
    return None


_engine_lock = threading.Lock()
_private_process: subprocess.Popen | None = None


def _is_private_engine(exe: str) -> bool:
    try:
        return Path(exe).resolve() == private_engine_exe().resolve()
    except OSError:
        return False


def stop_private_engine() -> None:
    """Stop only the private engine this app started; never touch system Ollama."""
    global _private_process
    with _engine_lock:
        proc, _private_process = _private_process, None
    if proc is None or proc.poll() is not None:
        return
    try:
        proc.terminate()
        proc.wait(timeout=5)
    except Exception:
        try:
            proc.kill()
            proc.wait(timeout=2)
        except Exception:
            pass


def _assert_local(url: str) -> None:
    host = urlparse(url).hostname
    if host not in ("127.0.0.1", "localhost", "::1"):
        raise RuntimeError("Refusing non-local AI endpoint")


def _probe(timeout: float = 1.2) -> bool:
    _assert_local(config.OLLAMA_HOST)
    try:
        r = httpx.get(f"{config.OLLAMA_HOST}/api/tags", timeout=timeout)
        r.raise_for_status()
        return True
    except Exception:
        return False


def _models() -> list[str]:
    try:
        r = httpx.get(f"{config.OLLAMA_HOST}/api/tags", timeout=2.0)
        r.raise_for_status()
        return [m.get("name") for m in r.json().get("models", [])]
    except Exception:
        return []


def health() -> dict:
    s = config.load_settings()
    online = _probe()
    models = _models() if online else []
    installed = s["model"] in models or f"{s['model']}:latest" in models
    if online:
        message = "Local AI is ready." if installed else "Local AI is running. Download the selected model to ask questions."
    else:
        message = INSTALL_MESSAGE if not ollama_exe() else OFFLINE_MESSAGE
    return {
        "online": online,
        "models": models,
        "model": s["model"],
        "model_installed": installed,
        "engine_installed": bool(ollama_exe()),
        "message": message,
    }


def ensure_running(wait_seconds: float = 10.0) -> dict:
    """Start Ollama silently when it is installed but not running."""
    global _private_process
    if _probe():
        return {"started": False, "online": True, "message": "Local AI is already running."}
    exe = ollama_exe()
    if not exe:
        return {"started": False, "online": False, "engine_installed": False,
                "message": INSTALL_MESSAGE}

    config.models_dir().mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env["OLLAMA_MODELS"] = str(config.models_dir())

    with _engine_lock:
        existing = _private_process
        proc = existing if existing is not None and existing.poll() is None else None
        if proc is None:
            try:
                proc = subprocess.Popen(
                    [exe, "serve"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    stdin=subprocess.DEVNULL,
                    close_fds=True,
                    env=env,
                    **hidden_process_kwargs(detached=True),
                )
                if _is_private_engine(exe):
                    _private_process = proc
            except OSError as e:
                log.warning("could not start Ollama: %s", e)
                return {"started": False, "online": False, "engine_installed": True,
                        "message": "The Local AI engine could not start. Choose Install Local AI Engine to repair it."}
    deadline = time.monotonic() + max(1.0, wait_seconds)
    while time.monotonic() < deadline:
        if _probe(timeout=0.7):
            return {"started": True, "online": True, "engine_installed": True,
                    "message": "Local AI started."}
        time.sleep(0.4)
    return {"started": True, "online": False, "engine_installed": True,
            "message": "Local AI is starting. This can take a few more seconds — choose Check Again."}


# ----------------------------------------------------------- model download
_pull_lock = threading.Lock()
_pull_state = {
    "state": "idle", "model": None, "percent": 0.0, "completed": 0, "total": 0,
    "message": "No download in progress.", "error": None,
}
_pull_thread: threading.Thread | None = None


def pull_status() -> dict:
    with _pull_lock:
        return dict(_pull_state)


def _set_pull(**updates) -> None:
    with _pull_lock:
        _pull_state.update(updates)


def _pull_worker(model: str) -> None:
    try:
        _set_pull(model=model, state="connecting", percent=0.0,
                  message="Connecting to the Local AI engine…", error=None,
                  completed=0, total=0)
        started = ensure_running(wait_seconds=8)
        if not started.get("online"):
            _set_pull(state="error", message=started.get("message", OFFLINE_MESSAGE),
                      error=started.get("message", OFFLINE_MESSAGE))
            return
        _set_pull(state="downloading", message=f"Downloading {model}…")
        with httpx.stream(
            "POST", f"{config.OLLAMA_HOST}/api/pull",
            json={"model": model, "stream": True}, timeout=httpx.Timeout(30.0, read=None),
        ) as response:
            response.raise_for_status()
            for line in response.iter_lines():
                if not line:
                    continue
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                completed = int(event.get("completed") or 0)
                total = int(event.get("total") or 0)
                percent = round(completed / total * 100, 1) if total else 0.0
                status = str(event.get("status") or "Downloading…")
                if event.get("error"):
                    _set_pull(state="error", message="The model download failed. Try again.",
                              error="The model download failed. Try again.")
                    return
                _set_pull(completed=completed, total=total, percent=percent,
                          message=f"{status[:1].upper()}{status[1:]}…" if status else "Downloading…")
        _set_pull(state="ready", percent=100.0, message=f"{model} is ready to use.")
    except Exception as e:
        log.warning("model pull failed: %s", e)
        _set_pull(state="error", message="The model download could not finish. Check your connection and try again.",
                  error="The model download could not finish. Check your connection and try again.")


def start_pull(model: str) -> dict:
    global _pull_thread
    valid = {m["id"] for m in config.AVAILABLE_MODELS}
    if model not in valid:
        raise ValueError("Choose a model from the list.")
    with _pull_lock:
        if _pull_thread and _pull_thread.is_alive() and _pull_state.get("state") in ("connecting", "downloading"):
            return dict(_pull_state)
        _pull_state.update({"state": "connecting", "model": model, "percent": 0.0,
                            "completed": 0, "total": 0, "error": None,
                            "message": "Preparing the download…"})
        _pull_thread = threading.Thread(target=_pull_worker, args=(model,), daemon=True)
        _pull_thread.start()
        return dict(_pull_state)


# ----------------------------------------------------------- engine download
_install_lock = threading.Lock()
_install_state = {
    "state": "idle", "percent": 0.0, "message": "", "error": None, "model": None,
}
_install_thread: threading.Thread | None = None


def install_status() -> dict:
    with _install_lock:
        return dict(_install_state)


def _set_install(**updates) -> None:
    with _install_lock:
        _install_state.update(updates)


def _safe_extract_zip(archive: Path, target: Path) -> None:
    """Extract a zip without letting any entry escape the target folder."""
    target.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive) as zf:
        for info in zf.infolist():
            name = info.filename.replace("\\", "/")
            parts = [part for part in name.split("/") if part not in ("", ".")]
            if not parts or any(part == ".." for part in parts):
                continue
            dest = target.joinpath(*parts)
            if info.is_dir():
                dest.mkdir(parents=True, exist_ok=True)
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info) as src, open(dest, "wb") as out:
                shutil.copyfileobj(src, out)


def _install_engine_from_zip(archive: Path) -> Path:
    """Extract the portable Ollama bundle and return engine\\ollama.exe."""
    staging = config.DATA_DIR / "downloads" / "engine-extract"
    if staging.exists():
        shutil.rmtree(staging)
    _safe_extract_zip(archive, staging)
    exe = staging / "ollama.exe"
    if not exe.is_file():
        matches = [p for p in staging.rglob("ollama.exe") if p.is_file()]
        if len(matches) != 1:
            raise RuntimeError("ollama.exe missing from the portable engine archive")
        exe = matches[0]
    root = exe.parent
    target = config.engine_dir()
    if target.exists():
        shutil.rmtree(target)
    target.mkdir(parents=True, exist_ok=True)
    for item in root.iterdir():
        shutil.move(str(item), str(target / item.name))
    shutil.rmtree(staging, ignore_errors=True)
    installed = target / "ollama.exe"
    if not installed.is_file():
        raise RuntimeError("portable engine extraction failed")
    return installed


def _install_model() -> str:
    """The selected model, falling back to the tiny model if the saved value is invalid."""
    valid = {m["id"] for m in config.AVAILABLE_MODELS}
    try:
        saved = json.loads(config.SETTINGS_PATH.read_text("utf-8")).get("model")
    except Exception:
        saved = None
    model = str(saved) if saved else str(config.load_settings().get("model") or "")
    return model if model in valid else "gemma3:1b"


def _install_worker() -> None:
    if not _is_windows():
        _set_install(state="error", message="Automatic installation is available on Windows.",
                     error="Automatic installation is available on Windows.")
        return
    model = _install_model()
    archive = config.DATA_DIR / "downloads" / config.OLLAMA_ENGINE_ARCHIVE
    try:
        archive.parent.mkdir(parents=True, exist_ok=True)
        _set_install(state="downloading", model=model, percent=0.0,
                     message="Downloading the Local AI engine…", error=None)
        with urllib.request.urlopen(config.OLLAMA_DOWNLOAD_URL, timeout=30) as response, \
                open(archive, "wb") as out:
            total = int(response.headers.get("Content-Length") or 0)
            done = 0
            while True:
                chunk = response.read(1024 * 256)
                if not chunk:
                    break
                out.write(chunk)
                done += len(chunk)
                if total:
                    _set_install(percent=round(done / total * 100, 1))
        _set_install(state="extracting", percent=100.0,
                     message="Extracting the Local AI engine…")
        _install_engine_from_zip(archive)
        archive.unlink(missing_ok=True)
        _set_install(state="starting", percent=100.0,
                     message="Starting Local AI (the first launch can take a moment)…")
        started = ensure_running(wait_seconds=30)
        if not started.get("online"):
            _set_install(state="error", message=started.get("message", OFFLINE_MESSAGE),
                         error=started.get("message", OFFLINE_MESSAGE))
            return
        _set_install(state="done", percent=100.0,
                     message=f"Local AI engine installed. Downloading {model}…")
        try:
            start_pull(model)
        except Exception as e:
            log.warning("could not start the first model download: %s", e)
            _set_install(state="done", percent=100.0,
                         message="Local AI engine installed. Choose the model to download it.")
    except Exception as e:
        log.warning("portable Ollama setup failed: %s", e)
        _set_install(state="error", message="The Local AI engine could not be installed. Try again.",
                     error="The Local AI engine could not be installed. Try again.")


def start_install() -> dict:
    global _install_thread
    if private_engine_exe().is_file():
        _set_install(state="done", percent=100.0, message="Local AI engine is already installed.")
        return install_status()
    with _install_lock:
        if _install_thread and _install_thread.is_alive():
            return dict(_install_state)
        _install_state.update({"state": "downloading", "percent": 0.0, "model": None,
                               "message": "Preparing the download…", "error": None})
        _install_thread = threading.Thread(target=_install_worker, daemon=True)
        _install_thread.start()
        return dict(_install_state)


# ----------------------------------------------------------- schemas
class QAAnswer(BaseModel):
    answer: str = Field(description="Concise answer grounded ONLY in the provided sources")
    citations: list[int] = Field(default_factory=list, description="Source numbers used, e.g. [1, 3]")
    confidence: str = Field(default="medium", description="low | medium | high")


class EditItem(BaseModel):
    locator: str = Field(description="Exact locator from the context, e.g. p:12 or Sheet!B4")
    new_text: str = Field(description="Full replacement text / cell value")
    rationale: str = Field(default="", description="One short sentence on why")


class EditProposal(BaseModel):
    summary: str
    edits: list[EditItem]


class StitchResult(BaseModel):
    merged_text: str = Field(description="Final merged text combining both edits per the user's intent")
    explanation: str = Field(default="", description="One or two sentences explaining the merge")


def chat_structured(system: str, user: str, schema: type[BaseModel], timeout: float = 180.0) -> BaseModel:
    s = config.load_settings()
    _assert_local(config.OLLAMA_HOST)
    payload = {
        "model": s["model"],
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "format": schema.model_json_schema(),
        "stream": False,
        "think": False,
        "keep_alive": s["keep_alive"],
        "options": {"num_ctx": int(s["num_ctx"]), "temperature": float(s["temperature"])},
    }
    url = f"{config.OLLAMA_HOST}/api/chat"
    try:
        r = httpx.post(url, json=payload, timeout=timeout)
        if r.status_code == 400 and "think" in r.text.lower():
            payload.pop("think")  # model doesn't support the think flag (e.g. gemma3)
            r = httpx.post(url, json=payload, timeout=timeout)
        if r.status_code == 404:
            raise AIUnavailable(MODEL_MESSAGE)
        r.raise_for_status()
    except httpx.HTTPError:
        raise AIUnavailable(OFFLINE_MESSAGE)
    content = r.json().get("message", {}).get("content", "")
    try:
        return schema.model_validate_json(content)
    except ValidationError:
        try:  # salvage JSON embedded in text
            start, end = content.index("{"), content.rindex("}") + 1
            return schema.model_validate(json.loads(content[start:end]))
        except Exception:
            raise AIUnavailable("The local model returned an unexpected answer. Try again.")


def _budget() -> int:
    """Characters of source context we can afford inside num_ctx (≈3.5 chars/token, leave room)."""
    return int(config.load_settings()["num_ctx"] * 3.5 * 0.6)


def answer_question(question: str, snippets: list[dict]) -> dict:
    budget, parts, used = _budget(), [], []
    for i, sn in enumerate(snippets, start=1):
        block = f"[{i}] {sn['name']} — {sn['label'] or sn['locator']}\n{sn['content'][:1200]}"
        if sum(len(p) for p in parts) + len(block) > budget:
            break
        parts.append(block)
        used.append(sn)
    if not parts:
        return {"answer": "I couldn't find anything relevant in the indexed documents.", "citations": [],
                "sources": [], "ai": False}
    system = ("You are Elevate MC, a private on-device assistant for Elevate MC consultants. Answer ONLY from "
              "the numbered sources. If the sources don't contain the answer, say so. Be concise and "
              "cite source numbers.")
    res = chat_structured(system, "Sources:\n\n" + "\n\n".join(parts) + f"\n\nQuestion: {question}", QAAnswer)
    return {"answer": res.answer, "citations": [c for c in res.citations if 1 <= c <= len(used)],
            "confidence": res.confidence, "sources": used, "ai": True}


def propose_edit(doc_name: str, kind: str, instruction: str, context_items: list[dict]) -> EditProposal:
    budget, lines = _budget(), []
    for it in context_items:
        line = f"{it['locator']} :: {it['text']}"
        if sum(len(x) for x in lines) + len(line) > budget:
            break
        lines.append(line)
    if kind == "xlsx":
        rules = ("Each line is a spreadsheet cell as 'Sheet!REF :: value'. Propose the minimal set of cell "
                 "changes. Use locators exactly as shown (Sheet!B4). Keep formulas (starting with '=') unless "
                 "the instruction explicitly changes them. Numbers must be plain numbers.")
    else:
        rules = ("Each line is a Word paragraph as 'p:INDEX :: text'. Propose the minimal set of paragraph "
                 "rewrites. Use the exact locator (p:INDEX). new_text is the FULL new paragraph text. Do not "
                 "touch paragraphs the instruction doesn't concern. Keep Australian English.")
    system = "You are a careful document editor. You only propose edits; a human reviews them. " + rules
    user = f"Document: {doc_name}\n\nContent:\n" + "\n".join(lines) + f"\n\nInstruction: {instruction}"
    prop = chat_structured(system, user, EditProposal)
    valid = {it["locator"] for it in context_items}
    prop.edits = [e for e in prop.edits if e.locator in valid or kind == "xlsx"]
    return prop


def stitch(base: str, pc: str, phone: str, intent: str, unit: str = "paragraph(s)") -> StitchResult:
    system = ("You merge two concurrent edits of the same document section made by the same employee on a PC "
              "and on a phone. Combine BOTH sets of changes faithfully, following the employee's intent. Do "
              "not invent facts. Return only the merged text for this section. For multiple paragraphs, "
              "separate them with a single newline.")
    user = (f"Unit: {unit}\n\nORIGINAL (before either edit):\n{base or '(empty)'}\n\nPC VERSION:\n{pc or '(deleted)'}"
            f"\n\nPHONE VERSION:\n{phone or '(deleted)'}\n\nEmployee intent: {intent or 'Keep both changes.'}")
    return chat_structured(system, user, StitchResult)


# ----------------------------------------------------------- AI readiness assist
class ReadinessExplanation(BaseModel):
    explanation: str = Field(
        description="Plain-English explanation of what this maturity question is really asking, "
                    "in 2-3 short sentences")
    example: str = Field(
        description="One practical, concrete example a consultant could use in a client workshop")


class ReadinessActionPlan(BaseModel):
    summary: str = Field(description="One or two sentences summarising the remediation focus")
    days_30: list[str] = Field(
        default_factory=list,
        description="Concise checklist actions for the first 30 days, highest priority first")
    days_60: list[str] = Field(
        default_factory=list, description="Concise checklist actions for days 31-60")
    days_90: list[str] = Field(
        default_factory=list, description="Concise checklist actions for days 61-90")


def explain_readiness_question(question: dict, level_name: str, stage_label: str,
                               minimum: int | None, priority: str | None) -> dict:
    """Explain one readiness question in plain English for a non-technical client workshop."""
    options = "\n".join(question.get("options") or [])
    minimum_text = (f"The {stage_label} stage requires a score of at least {minimum}."
                    if minimum is not None else
                    f"There is no minimum score for the {stage_label} stage on this question.")
    system = (
        "You are a senior Elevate MC AI-readiness consultant helping a non-technical client "
        "understand the AI Readiness Decision Register. Use plain Australian English, avoid jargon "
        "and acronyms, and never invent facts about the client. Explain the underlying maturity "
        "question, not just the scoring scale. Return a 2-3 sentence explanation and exactly one "
        "practical example that a consultant could discuss in a workshop."
    )
    user = (
        f"Readiness level: {level_name}\n"
        f"Pre-pilot priority: {priority or 'Low'}\n"
        f"Target stage: {stage_label}. {minimum_text}\n\n"
        f"Question: {question.get('question')}\n\n"
        f"Scoring statements:\n{options}"
    )
    result = chat_structured(system, user, ReadinessExplanation)
    return {"explanation": result.explanation.strip(), "example": result.example.strip()}


def draft_readiness_action_plan(assessment: dict, summary: dict) -> dict:
    """Draft a concise 30-60-90 day remediation checklist from failed/incomplete items only."""
    actions = summary.get("actions") or []
    lines = []
    for item in actions[:40]:
        kind = "Readiness" if item.get("type") == "readiness" else "Development"
        bucket = {1: "High-priority readiness", 2: "Readiness", 3: "Required before pilot"}.get(
            item.get("category"), "Gap")
        detail = item.get("detail") or ""
        lines.append(f"- [{bucket}] {item.get('question_id')} {kind}: {item.get('title')} ({detail})")
    if not lines:
        lines.append("- No failed readiness thresholds or required development items.")
    system = (
        "You are a senior Elevate MC AI-readiness consultant. Create a concise, practical "
        "30-60-90 day remediation checklist for the client using ONLY the listed failed or "
        "incomplete register items. Do not add new facts, vendors or technologies. Put the "
        "highest-priority and pre-pilot must-haves in the first 30 days. Use short action "
        "statements, Australian English, and no more than 8 items across the whole plan."
    )
    user = (
        f"Client: {assessment.get('client_name') or '—'}\n"
        f"Project: {assessment.get('project_name') or '—'}\n"
        f"Target stage: {summary.get('stage_label') or 'Pilot'}\n"
        f"Overall verdict: {summary.get('verdict_label') or 'Not Ready'}\n\n"
        "Failed or incomplete items:\n" + "\n".join(lines)
    )
    plan = chat_structured(system, user, ReadinessActionPlan)
    return plan.model_dump()
