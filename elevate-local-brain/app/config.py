"""Central configuration: PyInstaller-safe paths, workspace providers, Ollama settings."""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

APP_NAME = "Elevate MC"
APP_SUBTITLE = "Workspace"

BASE_DIR = Path(__file__).resolve().parent.parent


def resource_path(relative: str | Path) -> Path:
    """Resolve a bundled resource both in a source checkout and inside PyInstaller.

    PyInstaller unpacks bundled data to ``sys._MEIPASS``. Persistent user data must
    never go there, which is why DATA_DIR uses LOCALAPPDATA instead (see below).
    """
    bundle = getattr(sys, "_MEIPASS", None)
    return Path(bundle) / relative if bundle else BASE_DIR / relative


def _default_data_dir() -> Path:
    override = os.environ.get("ELEVATE_DATA_DIR") or os.environ.get("BRAIN_DATA_DIR")
    if override:
        return Path(override)
    if sys.platform.startswith("win"):
        local = os.environ.get("LOCALAPPDATA")
        if local:
            return Path(local) / "Elevate MC"
    return BASE_DIR / "data"


DATA_DIR = _default_data_dir().resolve()
DEMO_DIR = Path(os.environ.get("ELEVATE_DEMO_DIR", DATA_DIR / "demo_workspace")).resolve()
# ONEDRIVE_DIR is retained as the active workspace root name for compatibility with
# the storage layer. It is refreshed from settings by ensure_dirs()/switch_workspace().
ONEDRIVE_DIR = Path(os.environ.get("ELEVATE_WORKSPACE_DIR", DEMO_DIR)).resolve()
RECOVERY_DIR = DATA_DIR / "_recovery"
DB_PATH = DATA_DIR / "app.db"
SETTINGS_PATH = DATA_DIR / "settings.json"
STATIC_DIR = resource_path("app/static")
ICON_PATH = resource_path("assets/elevate.ico")

HOST = "127.0.0.1"
PORT = int(os.environ.get("BRAIN_PORT", "8765"))

# Ollama is ONLY ever reached on loopback. Never change this to a remote host.
OLLAMA_HOST = "http://127.0.0.1:11434"
# Official portable, headless Windows bundle. No installer UI, no desktop window.
OLLAMA_DOWNLOAD_URL = "https://github.com/ollama/ollama/releases/latest/download/ollama-windows-amd64.zip"
OLLAMA_ENGINE_ARCHIVE = "ollama-windows-amd64.zip"


def engine_dir() -> Path:
    """Private portable Local AI engine managed by Elevate MC."""
    return DATA_DIR / "engine"


def models_dir() -> Path:
    """Ollama model store, kept inside Elevate MC's local data folder."""
    return DATA_DIR / "models"

AVAILABLE_MODELS = [
    {"id": "gemma3:4b", "label": "Gemma 3 4B", "note": "Balanced quality and speed (default)"},
    {"id": "gemma3:1b", "label": "Gemma 3 1B", "note": "Ultra-light for 8 GB laptops"},
    {"id": "qwen3:4b-instruct-2507-q4_K_M", "label": "Qwen 3 4B", "note": "Strong reasoning, compact quantisation"},
]

DEFAULT_SETTINGS = {
    "model": "gemma3:4b",
    "num_ctx": 3072,
    "keep_alive": "2m",
    "temperature": 0.2,
    "theme": "charcoal",
    "workspace_provider": "demo",
    "workspace_path": "",
}

SUPPORTED_EXT = {".docx", ".xlsx", ".pdf"}
MAX_FILE_BYTES = 25 * 1024 * 1024  # keep indexing responsive on 8 GB laptops
PROVIDER_LABELS = {"onedrive": "OneDrive", "google_drive": "Google Drive", "demo": "Demo Workspace"}


def ensure_dirs() -> None:
    global ONEDRIVE_DIR
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    RECOVERY_DIR.mkdir(parents=True, exist_ok=True)
    engine_dir().mkdir(parents=True, exist_ok=True)
    models_dir().mkdir(parents=True, exist_ok=True)
    refresh_workspace()
    if current_provider() == "demo":
        DEMO_DIR.mkdir(parents=True, exist_ok=True)
    elif not ONEDRIVE_DIR.is_dir():
        # A drive that was removed or is offline must never break startup.
        ONEDRIVE_DIR = DEMO_DIR.resolve()
        DEMO_DIR.mkdir(parents=True, exist_ok=True)


def _normalise_theme(value: str | None) -> str:
    return "light" if str(value or "").lower() == "light" else "charcoal"


def load_settings() -> dict:
    s = dict(DEFAULT_SETTINGS)
    if SETTINGS_PATH.exists():
        try:
            s.update(json.loads(SETTINGS_PATH.read_text("utf-8")))
        except Exception:
            pass
    if s["model"] not in {m["id"] for m in AVAILABLE_MODELS}:
        s["model"] = DEFAULT_SETTINGS["model"]
    if s.get("workspace_provider") not in PROVIDER_LABELS:
        s["workspace_provider"] = "demo"
    s["theme"] = _normalise_theme(s.get("theme"))
    return s


def save_settings(updates: dict) -> dict:
    s = load_settings()
    for k in DEFAULT_SETTINGS:
        if k in updates and updates[k] is not None:
            s[k] = updates[k]
    if s["model"] not in {m["id"] for m in AVAILABLE_MODELS}:
        s["model"] = DEFAULT_SETTINGS["model"]
    if s.get("workspace_provider") not in PROVIDER_LABELS:
        s["workspace_provider"] = "demo"
    s["theme"] = _normalise_theme(s.get("theme"))
    s["num_ctx"] = max(1024, min(int(s["num_ctx"]), 8192))
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    RECOVERY_DIR.mkdir(parents=True, exist_ok=True)
    if s.get("workspace_provider") == "demo":
        DEMO_DIR.mkdir(parents=True, exist_ok=True)
    # Write first, then point the active workspace at the new settings so a
    # provider switch never indexes the previous drive.
    SETTINGS_PATH.write_text(json.dumps(s, indent=2), "utf-8")
    refresh_workspace(s)
    return s


def current_provider() -> str:
    provider = str(load_settings().get("workspace_provider") or "demo")
    return provider if provider in PROVIDER_LABELS else "demo"


def refresh_workspace(settings: dict | None = None) -> Path:
    """Point the active storage root at the configured provider, safely falling back."""
    global ONEDRIVE_DIR
    s = settings or load_settings()
    provider = s.get("workspace_provider")
    path = str(s.get("workspace_path") or "")
    root: Path | None = None
    if provider in ("onedrive", "google_drive") and path:
        candidate = Path(path).expanduser()
        if candidate.is_dir():
            root = candidate.resolve()
    if root is None:
        root = DEMO_DIR.resolve()
    ONEDRIVE_DIR = root
    return root


def provider_label(provider: str | None = None) -> str:
    return PROVIDER_LABELS.get(provider or current_provider(), "Demo Workspace")


def _candidate(path: str | Path | None) -> Path | None:
    if not path:
        return None
    try:
        p = Path(path).expanduser().resolve()
    except (OSError, RuntimeError):
        return None
    return p if p.is_dir() else None


def _unique_paths(paths: list[Path | None]) -> list[str]:
    seen: list[str] = []
    for p in paths:
        if p is not None:
            value = str(p)
            if value not in seen:
                seen.append(value)
    return seen


def detect_workspaces() -> dict:
    """Return provider metadata and existing folders ready for a native/UI picker."""
    home = Path.home()
    onedrive: list[Path | None] = [
        _candidate(os.environ.get("OneDriveCommercial")),
        _candidate(os.environ.get("OneDriveConsumer")),
        _candidate(os.environ.get("OneDrive")),
        _candidate(home / "OneDrive"),
    ]
    google: list[Path | None] = [
        _candidate(os.environ.get("GoogleDrive")),
        _candidate("G:/My Drive" if sys.platform.startswith("win") else None),
        _candidate(home / "Google Drive"),
        _candidate(home / "My Drive"),
        _candidate(home / "Google Drive" / "My Drive"),
    ]
    providers = [
        {"id": "onedrive", "label": "Microsoft OneDrive", "paths": _unique_paths(onedrive)},
        {"id": "google_drive", "label": "Google Drive", "paths": _unique_paths(google)},
        {"id": "demo", "label": "Demo Workspace", "paths": [str(DEMO_DIR)]},
    ]
    return {
        "current": {
            "provider": current_provider(),
            "label": provider_label(),
            "path": str(ONEDRIVE_DIR),
        },
        "providers": providers,
        "max_file_mb": MAX_FILE_BYTES // (1024 * 1024),
        "data_dir": str(DATA_DIR),
    }


def switch_workspace(provider: str, path: str | None = None) -> dict:
    """Validate and persist a workspace source. Demo is local-only by design."""
    provider = str(provider or "").strip().lower()
    if provider not in PROVIDER_LABELS:
        raise ValueError("Choose OneDrive, Google Drive or the Demo Workspace.")
    if provider == "demo":
        root = DEMO_DIR.resolve()
        DEMO_DIR.mkdir(parents=True, exist_ok=True)
    else:
        if not path:
            raise ValueError("Choose the folder that contains your documents.")
        root = _candidate(path)
        if root is None:
            raise ValueError("That folder does not exist or cannot be opened.")
        if root == Path(root.anchor):
            raise ValueError("Choose a folder rather than an entire drive.")
        data_dir = DATA_DIR.resolve()
        if root == data_dir or data_dir in root.parents or root in data_dir.parents:
            raise ValueError("Choose a folder that does not contain the Elevate MC application-data folder.")
    save_settings({
        "workspace_provider": provider,
        "workspace_path": "" if provider == "demo" else str(root),
    })
    # The storage singleton is recreated by the API after this returns.
    return {"provider": provider, "path": str(ONEDRIVE_DIR), "label": provider_label(provider)}
