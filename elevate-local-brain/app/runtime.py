"""Small cross-platform runtime helpers for a zero-terminal Windows app."""
from __future__ import annotations

import subprocess
import sys


def hidden_process_kwargs(detached: bool = False) -> dict:
    """Every Windows subprocess must be created without a console window.

    ``detached`` additionally asks Windows for a separate, windowless process
    group; used for the private Ollama server so closing Elevate MC can stop it
    deliberately instead of leaking a console.
    """
    if not sys.platform.startswith("win"):
        return {"start_new_session": True} if detached else {}
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    if detached:
        flags |= getattr(subprocess, "DETACHED_PROCESS", 0)
    startupinfo = subprocess.STARTUPINFO()
    startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startupinfo.wShowWindow = subprocess.SW_HIDE
    return {"creationflags": flags, "startupinfo": startupinfo}


def prepare_webview_window() -> None:
    """Enable per-monitor DPI awareness for the native desktop window when available."""
    if not sys.platform.startswith("win"):
        return
    try:
        import ctypes

        ctypes.windll.shcore.SetProcessDpiAwareness(1)
    except Exception:
        pass
