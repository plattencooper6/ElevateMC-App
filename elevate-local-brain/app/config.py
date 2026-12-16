"""Central configuration: PyInstaller-safe paths, workspace providers, Ollama settings."""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent


def resource_path(relative: str | Path) -> Path:
    """Resolve a bundled resource both in a source checkout and inside PyInstaller.

    PyInstaller unpacks bundled data to ``sys._MEIPASS``. Persistent user data must
    never go there, which is why DATA_DIR uses LOCALAPPDATA instead (see below).
    """
    bundle = getattr(sys, "_MEIPASS", None)
    return Path(bundle) / relative if bundle else BASE_DIR / relative


BRAND_PATH = BASE_DIR / "app" / "static" / "brand.json"


def load_brand() -> dict:
    """Load the single generic white-label brand config (app/static/brand.json)."""
    try:
        data = json.loads(resource_path("app/static/brand.json").read_text("utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


BRAND_CONFIG = load_brand()
APP_NAME = str(BRAND_CONFIG.get("name") or "Workspace")
APP_SUBTITLE = str(BRAND_CONFIG.get("subtitle") or "Workspace")


def _default_data_dir() -> Path:
    override = os.environ.get("WORKSPACE_DATA_DIR") or os.environ.get("APP_DATA_DIR")
    if override:
        return Path(override)
    if sys.platform.startswith("win"):
        local = os.environ.get("LOCALAPPDATA")
        if local:
            return Path(local) / APP_NAME
    return BASE_DIR / "data"


DATA_DIR = _default_data_dir().resolve()
DEMO_DIR = Path(os.environ.get("WORKSPACE_DEMO_DIR", DATA_DIR / "demo_workspace")).resolve()
# ONEDRIVE_DIR is retained as the active workspace root name for compatibility with
# the storage layer. It is refreshed from settings by ensure_dirs()/switch_workspace().
ONEDRIVE_DIR = Path(os.environ.get("WORKSPACE_DIR", DEMO_DIR)).resolve()
RECOVERY_DIR = DATA_DIR / "_recovery"
DB_PATH = DATA_DIR / "app.db"
SETTINGS_PATH = DATA_DIR / "settings.json"
STATIC_DIR = resource_path("app/static")
ICON_PATH = resource_path("assets/brand.ico")

HOST = "127.0.0.1"
PORT = int(os.environ.get("WORKSPACE_PORT", "8765"))

# Ollama is ONLY ever reached on loopback. Never change this to a remote host.
OLLAMA_HOST = "http://127.0.0.1:11434"
# Official portable, headless Windows bundle. No installer UI, no desktop window.
OLLAMA_DOWNLOAD_URL = "https://github.com/ollama/ollama/releases/latest/download/ollama-windows-amd64.zip"
OLLAMA_ENGINE_ARCHIVE = "ollama-windows-amd64.zip"


def engine_dir() -> Path:
    """Private portable Local AI engine managed by this app."""
    return DATA_DIR / "engine"


def models_dir() -> Path:
    """Ollama model store, kept inside the app's local data folder."""
    return DATA_DIR / "models"

FAST_MODEL = "gemma3:1b"
BALANCED_MODEL = "gemma3:4b"
DEFAULT_MODEL = FAST_MODEL
KEEP_ALIVE = "30m"
DEFAULT_KEEP_ALIVE = KEEP_ALIVE
DEFAULT_NUM_CTX = 4096
LARGE_NUM_CTX = 8192
# Real, selectable advanced options. Defaults stay at the fast values above so
# existing speed behaviour is unchanged; unsupported values fall back to them.
NUM_CTX_OPTIONS = [
    {"value": DEFAULT_NUM_CTX, "label": "4096 — Fast default"},
    {"value": LARGE_NUM_CTX, "label": "8192 — Long documents"},
]
VALID_NUM_CTX = {opt["value"] for opt in NUM_CTX_OPTIONS}
KEEP_ALIVE_OPTIONS = [
    {"value": "5m", "label": "5 minutes"},
    {"value": "15m", "label": "15 minutes"},
    {"value": "30m", "label": "30 minutes (Recommended)"},
    {"value": "1h", "label": "1 hour"},
    {"value": "-1", "label": "Always while app is open"},
]
VALID_KEEP_ALIVE = {opt["value"] for opt in KEEP_ALIVE_OPTIONS}
TEMPERATURE_OPTIONS = [
    {"value": round(i / 10, 1), "label": f"{i / 10:.1f}"} for i in range(11)
]
AI_SPEED_MODELS = {"fast": FAST_MODEL, "balanced": BALANCED_MODEL}
AI_SPEED_LABELS = {
    "fast": "Fast — gemma3:1b",
    "balanced": "Balanced — gemma3:4b",
}
AI_SPEED_OPTIONS = [
    {"id": "fast", "label": AI_SPEED_LABELS["fast"], "model": FAST_MODEL},
    {"id": "balanced", "label": AI_SPEED_LABELS["balanced"], "model": BALANCED_MODEL},
]

AVAILABLE_MODELS = [
    {"id": "gemma3:1b", "label": "Gemma 3 1B", "note": "Fast — recommended for 8 GB laptops"},
    {"id": "gemma3:4b", "label": "Gemma 3 4B", "note": "Balanced"},
    {"id": "qwen3:4b-instruct-2507-q4_K_M", "label": "Qwen 3 4B", "note": "Strong reasoning, compact quantisation"},
]

DEFAULT_SETTINGS = {
    "model": FAST_MODEL,
    "ai_speed": "fast",
    "num_ctx": DEFAULT_NUM_CTX,
    "keep_alive": KEEP_ALIVE,
    "temperature": 0.2,
    "theme": "light",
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
    return "dark" if str(value or "").strip().lower() == "dark" else "light"


def normalise_ai_speed(value: object) -> str:
    """Canonical AI-speed id. Unknown values fall back to the fast default."""
    text = str(value or "").strip().lower().replace("_", "-")
    if text in ("fast", "1b", FAST_MODEL, f"{FAST_MODEL}:latest", "quick", "speedy"):
        return "fast"
    if text in ("balanced", "balance", "4b", BALANCED_MODEL, f"{BALANCED_MODEL}:latest",
                "medium", "default", "quality"):
        return "balanced"
    if "balanced" in text or "4b" in text:
        return "balanced"
    if "fast" in text or "1b" in text:
        return "fast"
    return "fast"


# US spelling alias used by some callers.
normalize_ai_speed = normalise_ai_speed


def model_for_speed(speed: object) -> str:
    return AI_SPEED_MODELS[normalise_ai_speed(speed)]


model_for_ai_speed = model_for_speed


def speed_for_model(model: object) -> str | None:
    text = str(model or "").strip().lower()
    if text in (FAST_MODEL, f"{FAST_MODEL}:latest"):
        return "fast"
    if text in (BALANCED_MODEL, f"{BALANCED_MODEL}:latest"):
        return "balanced"
    return None


def normalise_num_ctx(value: object) -> int:
    """Canonical context size. Only the offered sizes are honoured; anything
    else (e.g. a stale 2048 from an older build) falls back to the 4096 default."""
    try:
        n = int(value)  # accepts 8192, 8192.0 and "8192"
    except (TypeError, ValueError):
        return DEFAULT_NUM_CTX
    return n if n in VALID_NUM_CTX else DEFAULT_NUM_CTX


normalize_num_ctx = normalise_num_ctx


def normalise_keep_alive(value: object) -> str:
    """Canonical keep-alive duration. Unsupported values fall back to 30m."""
    if isinstance(value, bool):
        return KEEP_ALIVE
    if value == -1:
        return "-1"
    text = str(value or "").strip().lower()
    return text if text in VALID_KEEP_ALIVE else KEEP_ALIVE


normalize_keep_alive = normalise_keep_alive


def keep_alive_for_ollama(value: object = None) -> str | int:
    """Value to send to Ollama: durations stay strings, ``-1`` becomes the
    integer Ollama expects for 'keep loaded indefinitely'."""
    normalised = normalise_keep_alive(KEEP_ALIVE if value is None else value)
    return -1 if normalised == "-1" else normalised


def normalise_temperature(value: object) -> float:
    """Creativity clamped to 0.0–1.0 and rounded to the 0.1 UI steps."""
    try:
        return round(max(0.0, min(1.0, float(value))), 1)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0.2


normalize_temperature = normalise_temperature


def _valid_model(value: object) -> str | None:
    text = str(value or "").strip()
    return text if text in {m["id"] for m in AVAILABLE_MODELS} else None


def model_is_installed(model: object, installed: list[str] | tuple[str, ...] | None) -> bool:
    text = str(model or "").strip()
    if not text:
        return False
    for name in installed or []:
        candidate = str(name or "").strip()
        if candidate == text or candidate == f"{text}:latest" or candidate.startswith(f"{text}:"):
            return True
    return False


def resolve_model(installed_models: list[str] | tuple[str, ...] | None = None,
                  settings: dict | None = None) -> str:
    """Pick the Ollama model to actually run.

    Preference order: the configured model, then gemma3:1b / gemma3:4b when
    installed, then the first installed model. When the installed list is
    unknown or empty (Ollama offline) the configured preference is returned.
    """
    s = settings if settings is not None else load_settings()
    preferred = _valid_model(s.get("model")) or model_for_speed(
        s.get("ai_speed") or s.get("speed") or s.get("aiSpeed") or "fast")
    installed = [str(m).strip() for m in (installed_models or []) if str(m or "").strip()]
    if not installed:
        return preferred
    if model_is_installed(preferred, installed):
        return preferred
    for candidate in (FAST_MODEL, BALANCED_MODEL):
        if candidate != preferred and model_is_installed(candidate, installed):
            return candidate
    return installed[0]


resolve_active_model = resolve_model
active_model = resolve_model
preferred_model = resolve_model


def load_settings() -> dict:
    raw: dict = {}
    s = dict(DEFAULT_SETTINGS)
    if SETTINGS_PATH.exists():
        try:
            raw = json.loads(SETTINGS_PATH.read_text("utf-8"))
            if isinstance(raw, dict):
                s.update(raw)
            else:
                raw = {}
        except Exception:
            raw = {}
    explicit_model = _valid_model(raw.get("model"))
    explicit_speed = raw.get("ai_speed", raw.get("speed", raw.get("aiSpeed")))
    if explicit_speed is not None:
        speed = normalise_ai_speed(explicit_speed)
        s["ai_speed"] = speed
        derived = speed_for_model(explicit_model) if explicit_model else None
        if explicit_model and derived is None:
            s["model"] = explicit_model  # a custom model choice stays custom
        elif explicit_model and derived == speed:
            s["model"] = explicit_model
        else:
            s["model"] = model_for_speed(speed)
    elif explicit_model:
        s["model"] = explicit_model
        s["ai_speed"] = speed_for_model(explicit_model) or normalise_ai_speed(s.get("ai_speed"))
    else:
        s["ai_speed"] = normalise_ai_speed(s.get("ai_speed") or s.get("speed"))
        s["model"] = model_for_speed(s["ai_speed"])
    if s.get("workspace_provider") not in PROVIDER_LABELS:
        s["workspace_provider"] = "demo"
    s["theme"] = _normalise_theme(s.get("theme"))
    # Saved advanced choices are honoured (4096/8192, offered keep-alive
    # durations); unsupported values fall back to the fast defaults. The
    # engine alone bumps 4096 -> 8192 for a single oversized prompt.
    s["num_ctx"] = normalise_num_ctx(s.get("num_ctx"))
    s["keep_alive"] = normalise_keep_alive(s.get("keep_alive"))
    s["temperature"] = normalise_temperature(s.get("temperature", 0.2))
    s["speed"] = s["ai_speed"]  # aliases for API/UI callers; stripped when persisting
    s["aiSpeed"] = s["ai_speed"]
    return s


def save_settings(updates: dict) -> dict:
    s = load_settings()
    updates = updates or {}
    # ``speed`` is accepted as an alias for the canonical ``ai_speed`` key.
    merged = dict(updates)
    if merged.get("ai_speed") is None and merged.get("speed") is not None:
        merged["ai_speed"] = merged["speed"]
    if merged.get("ai_speed") is None and merged.get("aiSpeed") is not None:
        merged["ai_speed"] = merged["aiSpeed"]
    for k in DEFAULT_SETTINGS:
        if k in merged and merged[k] is not None:
            s[k] = merged[k]
    speed_update = merged.get("ai_speed", merged.get("speed"))
    model_update = merged.get("model")
    if speed_update is not None:
        speed = normalise_ai_speed(speed_update)
        valid_model = _valid_model(model_update)
        if valid_model and speed_for_model(valid_model) is not None:
            # Both were sent (the Settings UI does this): the concrete model
            # wins and the speed label is re-derived from it.
            s["model"] = valid_model
            s["ai_speed"] = speed_for_model(valid_model) or speed
        elif valid_model:
            s["model"] = valid_model
            s["ai_speed"] = speed
        elif model_update is not None:
            s["model"] = model_for_speed(speed)
            s["ai_speed"] = speed
        else:
            s["model"] = model_for_speed(speed)
            s["ai_speed"] = speed
    elif model_update is not None:
        valid_model = _valid_model(model_update)
        if valid_model:
            s["model"] = valid_model
            derived = speed_for_model(valid_model)
            if derived:
                s["ai_speed"] = derived
        else:
            s["model"] = model_for_speed(s.get("ai_speed"))
    if not _valid_model(s.get("model")):
        s["model"] = model_for_speed(s.get("ai_speed"))
    s["ai_speed"] = normalise_ai_speed(s.get("ai_speed"))
    if s.get("workspace_provider") not in PROVIDER_LABELS:
        s["workspace_provider"] = "demo"
    s["theme"] = _normalise_theme(s.get("theme"))
    s["num_ctx"] = normalise_num_ctx(s.get("num_ctx"))
    s["keep_alive"] = normalise_keep_alive(s.get("keep_alive"))
    s["temperature"] = normalise_temperature(s.get("temperature", 0.2))
    s["speed"] = s["ai_speed"]
    s["aiSpeed"] = s["ai_speed"]
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    RECOVERY_DIR.mkdir(parents=True, exist_ok=True)
    if s.get("workspace_provider") == "demo":
        DEMO_DIR.mkdir(parents=True, exist_ok=True)
    # Write first, then point the active workspace at the new settings so a
    # provider switch never indexes the previous drive. Persist only the
    # canonical keys; the ``speed`` alias lives in the returned dict only.
    persisted = {k: s[k] for k in DEFAULT_SETTINGS}
    SETTINGS_PATH.write_text(json.dumps(persisted, indent=2), "utf-8")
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
            raise ValueError(f"Choose a folder that does not contain the {APP_NAME} application-data folder.")
    save_settings({
        "workspace_provider": provider,
        "workspace_path": "" if provider == "demo" else str(root),
    })
    # The storage singleton is recreated by the API after this returns.
    return {"provider": provider, "path": str(ONEDRIVE_DIR), "label": provider_label(provider)}
