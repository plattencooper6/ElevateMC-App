"""Local-only Ollama client, silent auto-start, model pull progress and structured outputs.

All inference requests go to config.OLLAMA_HOST (127.0.0.1). The only other network
operation is an explicit, user-triggered Ollama engine download on Windows.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
import zipfile
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import urlparse

import httpx
from pydantic import BaseModel, Field, ValidationError

from .. import config
from .. import database as db
from ..runtime import hidden_process_kwargs

log = logging.getLogger("workspace.ai")


class AIUnavailable(Exception):
    pass


OFFLINE_MESSAGE = "Local AI is not running yet. Open Settings and choose Start Local AI."
MODEL_MESSAGE = "The selected local model is not downloaded yet. Open Settings and choose Download."
INSTALL_MESSAGE = "The Local AI engine is not installed yet. Open Settings and choose Install Local AI Engine."

# Speed / warmth defaults: keep the chosen model resident in RAM for the whole
# session and never let Ollama reload it just because the context size moved.
# These constants stay as defaults/backwards-compatible aliases; the actual
# values sent to Ollama come from the saved settings (see helpers below).
KEEP_ALIVE = "30m"
OLLAMA_KEEP_ALIVE = KEEP_ALIVE
FAST_MODEL = config.FAST_MODEL
BALANCED_MODEL = config.BALANCED_MODEL
DEFAULT_NUM_CTX = config.DEFAULT_NUM_CTX
LARGE_NUM_CTX = config.LARGE_NUM_CTX


def _saved_num_ctx(settings: dict | None = None) -> int:
    """Saved context window (4096 default / 8192 long documents)."""
    s = settings if settings is not None else config.load_settings()
    return config.normalise_num_ctx((s or {}).get("num_ctx"))


def _saved_keep_alive(settings: dict | None = None) -> str | int:
    """Saved keep-alive in Ollama wire form (``"-1"`` becomes integer -1)."""
    s = settings if settings is not None else config.load_settings()
    return config.keep_alive_for_ollama((s or {}).get("keep_alive"))

# Tight output caps (tokens) so a slow CPU never spends longer than needed.
NUM_PREDICT_EXPLAIN = 140
NUM_PREDICT_ASK = 280
NUM_PREDICT_CLIENT_ASK = 280
NUM_PREDICT_ACTION_PLAN = 400
EXPLAIN_NUM_PREDICT = NUM_PREDICT_EXPLAIN
ASK_NUM_PREDICT = NUM_PREDICT_ASK
CLIENT_ASK_NUM_PREDICT = NUM_PREDICT_CLIENT_ASK
ACTION_PLAN_NUM_PREDICT = NUM_PREDICT_ACTION_PLAN


def _is_windows() -> bool:
    return sys.platform.startswith("win")


def private_engine_exe() -> Path:
    """The portable engine this app owns: <data>/engine/ollama.exe."""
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
        return [m.get("name") for m in r.json().get("models", []) if m.get("name")]
    except Exception:
        return []


def resolve_active_model(installed_models: list[str] | tuple[str, ...] | None = None,
                         settings: dict | None = None) -> str:
    """Active model, falling back cleanly when the preferred one is absent.

    Fast (`gemma3:1b`) is the default. If it is not installed we fall back to
    `gemma3:4b`, then to the first model Ollama reports. When installed models
    are not supplied they are queried from Ollama (fast, local).
    """
    if installed_models is None:
        installed_models = _models()
    return config.resolve_model(installed_models, settings=settings)


# Natural aliases so callers/tests can use whichever name they expect.
resolve_model = resolve_active_model
get_active_model = resolve_active_model
active_model = resolve_active_model


def _preferred_model(settings: dict | None = None) -> str:
    s = settings or config.load_settings()
    return config.resolve_model([], settings=s)


def health() -> dict:
    s = config.load_settings()
    online = _probe()
    models = _models() if online else []
    active = config.resolve_model(models, settings=s)
    installed = config.model_is_installed(active, models)
    if online:
        message = "Local AI is ready." if installed else "Local AI is running. Download the selected model to ask questions."
    else:
        message = INSTALL_MESSAGE if not ollama_exe() else OFFLINE_MESSAGE
    speed = str(s.get("ai_speed") or s.get("speed")
                or config.speed_for_model(active) or "fast")
    return {
        "online": online,
        "models": models,
        "model": active,
        "requested_model": _preferred_model(s),
        "preferred_model": _preferred_model(s),
        "ai_speed": speed,
        "speed": speed,
        "aiSpeed": speed,
        "num_ctx": _saved_num_ctx(s),
        "keep_alive": config.normalise_keep_alive(s.get("keep_alive")),
        "temperature": config.normalise_temperature(s.get("temperature", 0.2)),
        "model_installed": installed,
        "engine_installed": bool(ollama_exe()),
        "message": message,
    }


def prewarm_active_model(model: str | None = None, timeout: float = 120.0) -> bool:
    """Load the active model into RAM now, failing silently if Ollama is offline.

    Sends an empty generate request with the saved ``keep_alive`` (30m by
    default) so the first real question in a session does not pay the
    cold-start cost.
    """
    try:
        _assert_local(config.OLLAMA_HOST)
        active = str(model or "").strip() or resolve_active_model()
        r = httpx.post(
            f"{config.OLLAMA_HOST}/api/generate",
            json={"model": active, "prompt": "", "keep_alive": _saved_keep_alive()},
            timeout=timeout,
        )
        status = getattr(r, "status_code", 200)
        if status is not None and int(status) >= 400:
            return False
        raise_for_status = getattr(r, "raise_for_status", None)
        if callable(raise_for_status):
            raise_for_status()
        return True
    except Exception as e:
        log.debug("AI pre-warm skipped: %s", e)
        return False


# Aliases.
prewarm_model = prewarm_active_model
warm_active_model = prewarm_active_model
prewarm = prewarm_active_model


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
            json={"model": model, "stream": True, "keep_alive": _saved_keep_alive()},
            timeout=httpx.Timeout(30.0, read=None),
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
    """The selected model, falling back to the fast model if the saved value is invalid."""
    valid = {m["id"] for m in config.AVAILABLE_MODELS}
    try:
        saved = json.loads(config.SETTINGS_PATH.read_text("utf-8")).get("model")
    except Exception:
        saved = None
    model = str(saved) if saved else str(config.load_settings().get("model") or "")
    if model in valid:
        return model
    return config.model_for_speed(config.load_settings().get("ai_speed")) \
        if isinstance(saved, str) and saved else FAST_MODEL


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


def _num_predict_for_schema(schema: type[BaseModel] | None, explicit: int | None = None) -> int | None:
    if explicit is not None:
        return int(explicit)
    caps = {
        "QAAnswer": NUM_PREDICT_ASK,
        "ClientReportAnswer": NUM_PREDICT_CLIENT_ASK,
        "ReadinessExplanation": NUM_PREDICT_EXPLAIN,
        "ReadinessActionPlan": NUM_PREDICT_ACTION_PLAN,
    }
    return caps.get(getattr(schema, "__name__", ""))


def _temperature(settings: dict, explicit: float | None = None) -> float:
    if explicit is not None:
        try:
            return max(0.0, min(1.0, float(explicit)))
        except (TypeError, ValueError):
            return 0.2
    return config.normalise_temperature((settings or {}).get("temperature", 0.2))


def chat_structured(system: str, user: str, schema: type[BaseModel], timeout: float = 180.0,
                    num_ctx: int | None = None, num_predict: int | None = None,
                    model: str | None = None) -> BaseModel:
    s = config.load_settings()
    _assert_local(config.OLLAMA_HOST)
    if num_ctx is None:  # saved window; bumped to 8192 only for an oversized prompt
        ctx = _context_size(f"{system}\n{user}", _saved_num_ctx(s))
    else:
        ctx = int(num_ctx)
    options = {"num_ctx": ctx, "temperature": _temperature(s)}
    cap = _num_predict_for_schema(schema, num_predict)
    if cap is not None:
        options["num_predict"] = cap
    payload = {
        "model": str(model or "").strip() or resolve_active_model(settings=s),
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "format": schema.model_json_schema(),
        "stream": False,
        "think": False,
        "keep_alive": _saved_keep_alive(s),
        "options": options,
    }
    url = f"{config.OLLAMA_HOST}/api/chat"
    try:
        r = httpx.post(url, json=payload, timeout=timeout)
        status = getattr(r, "status_code", 200)
        if status == 400 and "think" in str(getattr(r, "text", "") or "").lower():
            payload.pop("think")  # model doesn't support the think flag (e.g. gemma3)
            r = httpx.post(url, json=payload, timeout=timeout)
            status = getattr(r, "status_code", 200)
        if status == 404:
            raise AIUnavailable(MODEL_MESSAGE)
        raise_for_status = getattr(r, "raise_for_status", None)
        if callable(raise_for_status):
            raise_for_status()
    except httpx.HTTPError:
        raise AIUnavailable(OFFLINE_MESSAGE)
    body = r.json() if callable(getattr(r, "json", None)) else {}
    if not isinstance(body, dict):
        body = {}
    message = body.get("message") if isinstance(body.get("message"), dict) else {}
    content = str(message.get("content") or body.get("response") or body.get("content") or "")
    try:
        return schema.model_validate_json(content)
    except ValidationError:
        try:  # salvage JSON embedded in text
            start, end = content.index("{"), content.rindex("}") + 1
            return schema.model_validate(json.loads(content[start:end]))
        except Exception:
            raise AIUnavailable("The local model returned an unexpected answer. Try again.")


def _budget(num_ctx: int | None = None) -> int:
    """Characters of source context we can afford inside num_ctx (≈3.5 chars/token, leave room)."""
    if num_ctx is not None:
        ctx = int(num_ctx)
    else:
        try:
            ctx = _saved_num_ctx()
        except Exception:
            ctx = DEFAULT_NUM_CTX
    return int(ctx * 3.5 * 0.6)


def _context_size(prompt: str, base_ctx: int = DEFAULT_NUM_CTX) -> int:
    """Saved window for standard prompts; bump straight to 8192 only when needed.

    Keeping num_ctx constant between ordinary requests avoids Ollama
    unloading and reloading the model when the value wobbles. With the saved
    4096 default a single oversized (e.g. scoped full-document) prompt still
    bumps to 8192; a saved 8192 stays at 8192.
    """
    try:
        base = int(base_ctx or DEFAULT_NUM_CTX)
    except (TypeError, ValueError):
        base = DEFAULT_NUM_CTX
    standard = DEFAULT_NUM_CTX if base <= DEFAULT_NUM_CTX else min(LARGE_NUM_CTX, base)
    needed = int(len(prompt or "") / 3.2) + 256
    if needed <= standard:
        return standard
    return LARGE_NUM_CTX


def _stream_chunk_text(line) -> str:
    """Extract answer text from one Ollama streaming line (chat or generate shape)."""
    if line is None:
        return ""
    if isinstance(line, dict):
        obj = line
    else:
        if isinstance(line, (bytes, bytearray)):
            line = bytes(line).decode("utf-8", errors="ignore")
        text = str(line).strip()
        if text.startswith("data:"):
            text = text[5:].strip()
        if not text:
            return ""
        try:
            obj = json.loads(text)
        except Exception:
            return str(line)
    if isinstance(obj, str):
        return obj
    if isinstance(obj, dict):
        message = obj.get("message")
        if isinstance(message, dict) and message.get("content"):
            return str(message["content"])
        if isinstance(message, str) and message:
            return message
        for key in ("response", "content", "text", "token"):
            if obj.get(key):
                return str(obj[key])
    return ""


def stream_chat(system: str = "", user: str = "", *, messages=None, prompt: str | None = None,
                num_predict: int | None = None,
                num_ctx: int | None = None, timeout: float = 180.0,
                model: str | None = None, temperature: float | None = None) -> Iterator[str]:
    """Stream a chat completion token-by-token from Ollama (``stream: true``).

    Sends the saved ``keep_alive`` (30m by default) and saved context window
    (4096 by default; bumped to 8192 when the prompt itself exceeds it).
    Raises AIUnavailable when Ollama is offline or the model is missing so
    callers can show the usual fallback.
    Accepts (system, user), a messages list, or a single prompt.
    """
    s = config.load_settings()
    _assert_local(config.OLLAMA_HOST)
    if messages is None and isinstance(system, (list, tuple)):
        messages = list(system)
        system, user = "", ""
    if messages is None and prompt is not None:
        messages = [{"role": "user", "content": prompt}]
    if messages is None:
        messages = [{"role": "system", "content": system}, {"role": "user", "content": user}]
    prompt_text = "\n".join(str(m.get("content") or "") for m in messages if isinstance(m, dict))
    ctx = _context_size(prompt_text, _saved_num_ctx(s)) if num_ctx is None else int(num_ctx)
    options = {"num_ctx": ctx, "temperature": _temperature(s, temperature)}
    if num_predict is not None:
        options["num_predict"] = int(num_predict)
    payload = {
        "model": str(model or "").strip() or resolve_active_model(settings=s),
        "messages": messages,
        "stream": True,
        "think": False,
        "keep_alive": _saved_keep_alive(s),
        "options": options,
    }
    url = f"{config.OLLAMA_HOST}/api/chat"
    retried_think = False
    while True:
        retry_without_think = False
        try:
            with httpx.stream("POST", url, json=payload, timeout=timeout) as response:
                status = getattr(response, "status_code", 200)
                try:
                    status_int = int(status) if status is not None else 200
                except (TypeError, ValueError):
                    status_int = 200
                if status_int == 404:
                    raise AIUnavailable(MODEL_MESSAGE)
                if status_int >= 400:
                    body = ""
                    try:
                        raw = response.read()
                        body = raw.decode("utf-8", errors="ignore") if isinstance(raw, (bytes, bytearray)) else str(raw or "")
                    except Exception:
                        body = ""
                    if status_int == 400 and "think" in body.lower() and not retried_think:
                        payload.pop("think", None)
                        retried_think = True
                        retry_without_think = True
                    else:
                        raise AIUnavailable(body.strip() or OFFLINE_MESSAGE)
                else:
                    raise_for_status = getattr(response, "raise_for_status", None)
                    if callable(raise_for_status):
                        raise_for_status()
                    for line in response.iter_lines():
                        text = _stream_chunk_text(line)
                        if text:
                            yield text
                    return
        except AIUnavailable:
            raise
        except httpx.HTTPError:
            raise AIUnavailable(OFFLINE_MESSAGE)
        except Exception:
            raise AIUnavailable(OFFLINE_MESSAGE)
        if retry_without_think:
            continue
        return


# Aliases for the streaming primitive.
chat_stream = stream_chat
stream_chat_completion = stream_chat


def _build_ask_prompt(question: str, snippets: list[dict]) -> tuple[str, str, list[dict]]:
    budget, parts, used, total = _budget(), [], [], 0
    for i, sn in enumerate(snippets, start=1):
        content = str(sn.get("content") or "")
        if not content.strip():
            continue
        # Whole-document context is sent in full; ordinary search chunks stay compact.
        body = content if sn.get("full_document") else content[:1200]
        block = f"[{i}] {sn['name']} — {sn['label'] or sn['locator']}\n{body}"
        if parts and total + len(block) > budget:
            break
        parts.append(block)
        used.append(sn)
        total += len(block)
    system = (f"You are {config.APP_NAME}, a private on-device assistant for {config.APP_NAME} consultants. "
              "Answer ONLY from the numbered sources. If the sources don't contain the answer, say so. "
              "Be concise and cite source numbers.")
    prompt = "Sources:\n\n" + "\n\n".join(parts) + f"\n\nQuestion: {question}" if parts else ""
    return system, prompt, used


def answer_question(question: str, snippets: list[dict]) -> dict:
    system, prompt, used = _build_ask_prompt(question, snippets)
    if not used:
        return {"answer": "I couldn't find anything relevant in the indexed documents.", "citations": [],
                "sources": [], "ai": False}
    res = chat_structured(system, prompt, QAAnswer)
    return {"answer": res.answer, "citations": [c for c in res.citations if 1 <= c <= len(used)],
            "confidence": res.confidence, "sources": used, "ai": True}


def stream_answer_question(question: str, snippets: list[dict]) -> Iterator[str]:
    """Stream a Document Ask answer as plain text (citations are inline [n])."""
    system, prompt, used = _build_ask_prompt(question, snippets)
    if not used:
        yield "I couldn't find anything relevant in the indexed documents."
        return
    yield from stream_chat(system, prompt, num_predict=NUM_PREDICT_ASK)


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


class ClientReportAnswer(BaseModel):
    answer: str = Field(
        description="A friendly, plain-English answer for a non-technical client, under 150 words")


CLIENT_AI_OFFLINE_MESSAGE = (
    "Local AI is taking a short break right now, but your report is still available. "
    "You can keep reading and leaving comments, or try this question again in a moment."
)


def _client_prompts(context: str, question: str, item: dict | None = None) -> tuple[str, str]:
    system = (
        f"You are the friendly, plain-English guide inside a {config.APP_NAME} client review page. "
        "You help a non-technical client understand their own AI readiness report. Answer ONLY "
        "from the report details provided below. Never mention other clients, other assessments, "
        "internal documents, workspace files, consultants' private notes or any system you cannot "
        "see. Use warm Australian English, avoid jargon and acronyms, and keep the answer under "
        "150 words. If the report does not contain the answer, say so simply and suggest the "
        f"client asks their {config.APP_NAME} consultant. Never invent scores, facts or recommendations."
    )
    focus = ""
    if item:
        focus = (f"\nThe client has opened the question from item {item.get('item_id')} "
                 f"({item.get('title')}). Focus your answer on that item where relevant.\n")
    user = (
        "Here are the ONLY report details you may use:\n\n"
        f"{context}\n"
        f"{focus}\n"
        f"Client question: {question}"
    )
    return system, user


def answer_client_report_question(context: str, question: str,
                                  item: dict | None = None) -> dict:
    """Answer a client's question using ONLY their single readiness assessment context."""
    system, user = _client_prompts(context, question, item)
    result = chat_structured(system, user, ClientReportAnswer)
    answer = result.answer.strip() or (
        f"I could not find that in your report. Your {config.APP_NAME} consultant can help with this one.")
    return {"answer": answer, "ai": True}


def stream_client_report_question(context: str, question: str,
                                  item: dict | None = None) -> Iterator[str]:
    system, user = _client_prompts(context, question, item)
    yield from stream_chat(system, user, num_predict=NUM_PREDICT_CLIENT_ASK)


stream_answer_client_report_question = stream_client_report_question


# ----------------------------------------------------------- explanation cache
def _question_id_of(question: dict) -> str:
    return str((question or {}).get("id") or (question or {}).get("question_id") or "")


def get_cached_explanation(question_id: str, model: str | None = None) -> dict | None:
    """Cached explanation for this question on the active (or given) model."""
    try:
        active = str(model or "").strip() or resolve_active_model()
        row = db.get_explanation_cache(str(question_id), active)
    except Exception:
        return None
    if not row:
        return None
    return {"explanation": row.get("explanation") or "", "example": row.get("example") or ""}


def cache_explanation(question_id: str, model: str, explanation: str,
                      example: str = "") -> dict | None:
    """Cache an explanation under (question_id, model); model may be '' to resolve it."""
    try:
        active = str(model or "").strip() or resolve_active_model()
        return db.save_explanation_cache(str(question_id), active, explanation, example)
    except Exception:
        return None


set_cached_explanation = cache_explanation


def parse_explanation_text(text: str) -> dict:
    """Parse streamed plain text (or a streamed JSON object) into explanation/example."""
    raw = str(text or "").strip()
    if raw.startswith("{"):
        try:
            obj = json.loads(raw)
            if isinstance(obj, dict) and ("explanation" in obj or "example" in obj):
                return {"explanation": str(obj.get("explanation") or "").strip(),
                        "example": str(obj.get("example") or "").strip()}
        except Exception:
            start, end = raw.find("{"), raw.rfind("}") + 1
            if 0 <= start < end:
                try:
                    obj = json.loads(raw[start:end])
                    if isinstance(obj, dict):
                        return {"explanation": str(obj.get("explanation") or "").strip(),
                                "example": str(obj.get("example") or "").strip()}
                except Exception:
                    pass
    match = re.search(r"\n\s*Example\s*:\s*", raw, flags=re.I)
    if match:
        return {"explanation": raw[:match.start()].strip(),
                "example": raw[match.end():].strip()}
    match = re.search(r"\bExample\s*:\s*", raw, flags=re.I)
    if match:
        return {"explanation": raw[:match.start()].strip(),
                "example": raw[match.end():].strip()}
    return {"explanation": raw, "example": ""}


def _explain_prompts(question: dict, level_name: str, stage_label: str,
                     minimum: int | None, priority: str | None) -> tuple[str, str]:
    """Compact prompt: only this one question, never the wider schema."""
    options = "\n".join(question.get("options") or [])
    minimum_text = (f"The {stage_label} stage requires a score of at least {minimum}."
                    if minimum is not None else
                    f"There is no minimum score for the {stage_label} stage on this question.")
    system = (
        f"You are a senior {config.APP_NAME} AI-readiness consultant helping a non-technical client "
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
    return system, user


def explain_readiness_question(question: dict, level_name: str, stage_label: str,
                               minimum: int | None, priority: str | None) -> dict:
    """Explain one readiness question in plain English for a non-technical client workshop.

    Results are cached in SQLite by (question_id, model), so a repeat click
    returns instantly without another Ollama call.
    """
    qid = _question_id_of(question)
    cached = get_cached_explanation(qid) if qid else None
    if cached:
        return cached
    system, user = _explain_prompts(question, level_name, stage_label, minimum, priority)
    result = chat_structured(system, user, ReadinessExplanation)
    explained = {"explanation": result.explanation.strip(), "example": result.example.strip()}
    if qid and explained["explanation"]:
        cache_explanation(qid, "", explained["explanation"], explained["example"])
    return explained


def stream_explain_readiness_question(question: dict, level_name: str, stage_label: str,
                                      minimum: int | None, priority: str | None) -> Iterator[str]:
    """Stream a plain-English explanation; a cached copy is yielded instantly."""
    qid = _question_id_of(question)
    cached = get_cached_explanation(qid) if qid else None
    if cached:
        text = cached["explanation"]
        if cached.get("example"):
            text += f"\nExample: {cached['example']}"
        yield text
        return
    system, user = _explain_prompts(question, level_name, stage_label, minimum, priority)
    plain_system = (
        system + " Answer in plain text (not JSON): first the 2-3 sentence explanation, "
        "then a new line starting with 'Example:' followed by the one practical example."
    )
    full = ""
    for chunk in stream_chat(plain_system, user, num_predict=NUM_PREDICT_EXPLAIN):
        full += chunk
        yield chunk
    if qid and full.strip():
        parsed = parse_explanation_text(full)
        if parsed["explanation"]:
            cache_explanation(qid, "", parsed["explanation"], parsed["example"])


def _action_plan_prompts(assessment: dict, summary: dict) -> tuple[str, str]:
    """Compact prompt built only from failed/incomplete items."""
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
        f"You are a senior {config.APP_NAME} AI-readiness consultant. Create a concise, practical "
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
    return system, user


def draft_readiness_action_plan(assessment: dict, summary: dict) -> dict:
    """Draft a concise 30-60-90 day remediation checklist from failed/incomplete items only."""
    system, user = _action_plan_prompts(assessment, summary)
    plan = chat_structured(system, user, ReadinessActionPlan)
    return plan.model_dump()


def parse_action_plan_text(text: str) -> dict | None:
    """Parse streamed plan text (or streamed JSON) into the structured plan shape."""
    raw = str(text or "").strip()
    if not raw:
        return None
    if raw.startswith("{"):
        try:
            obj = json.loads(raw)
            if isinstance(obj, dict) and any(k in obj for k in ("summary", "days_30", "days_60", "days_90")):
                return {
                    "summary": str(obj.get("summary") or ""),
                    "days_30": [str(x) for x in (obj.get("days_30") or [])],
                    "days_60": [str(x) for x in (obj.get("days_60") or [])],
                    "days_90": [str(x) for x in (obj.get("days_90") or [])],
                }
        except Exception:
            pass
    sections = {"summary": "", "days_30": [], "days_60": [], "days_90": []}
    current: str | None = None
    seen_heading = False
    for line in raw.splitlines():
        stripped = line.strip()
        lowered = stripped.lower()
        heading = None
        if re.match(r"summary\s*:", lowered):
            heading = "summary"
            rest = stripped.split(":", 1)[1].strip()
            sections["summary"] = rest
        elif re.match(r"(first\s*)?30\s*(days)?\s*:", lowered) or lowered in ("30 days", "first 30 days"):
            heading = "days_30"
        elif re.match(r"(days?\s*)?31\s*[–—-]\s*60\s*(days)?\s*:", lowered) or lowered.startswith("60 days"):
            heading = "days_60"
        elif re.match(r"(days?\s*)?61\s*[–—-]\s*90\s*(days)?\s*:", lowered) or lowered.startswith("90 days"):
            heading = "days_90"
        if heading is not None:
            seen_heading = True
            current = heading
            # Text after a list heading on the same line is the first bullet.
            rest = stripped.split(":", 1)[1].strip() if ":" in stripped else ""
            if heading != "summary" and rest:
                sections[heading].append(rest.lstrip("-• ").strip())
            continue
        if current == "summary":
            if stripped:
                sections["summary"] = f"{sections['summary']} {stripped}".strip()
        elif current in ("days_30", "days_60", "days_90") and stripped:
            sections[current].append(stripped.lstrip("-• ").strip())
    if not seen_heading:
        return None
    return sections


def stream_readiness_action_plan(assessment: dict, summary: dict) -> Iterator[str]:
    system, user = _action_plan_prompts(assessment, summary)
    plain_system = (
        system + " Answer in plain text (not JSON) using exactly these headings, one per line: "
        "'Summary:', '30 days:', '60 days:', '90 days:'. Put short dash-prefixed actions under "
        "each days heading."
    )
    yield from stream_chat(plain_system, user, num_predict=NUM_PREDICT_ACTION_PLAN)
