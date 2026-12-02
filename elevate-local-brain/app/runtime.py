"""Small cross-platform runtime helpers for a zero-terminal Windows app."""
from __future__ import annotations

import subprocess
import sys


def hidden_process_kwargs() -> dict:
    """Every Windows subprocess must be created without a console window."""
    if sys.platform.startswith("win"):
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
    return {}


def prepare_webview_window() -> None:
    """Enable per-monitor DPI awareness for the native desktop window when available."""
    if not sys.platform.startswith("win"):
        return
    try:
        import ctypes

        ctypes.windll.shcore.SetProcessDpiAwareness(1)
    except Exception:
        pass
