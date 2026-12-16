"""Workspace desktop entrypoint: FastAPI on loopback + native pywebview window.

Windows uses the Edge WebView2 runtime that ships with Windows 10/11. A browser
fallback is retained only for Linux development via ``--browser``.
"""
from __future__ import annotations

import argparse
import logging
import os
import socket
import sys
import threading
import time
import webbrowser
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from app import config  # noqa: E402
from app.runtime import prepare_webview_window  # noqa: E402
from app.services import ai_engine  # noqa: E402


def _already_running(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        return s.connect_ex((host, port)) == 0


def _wait_for_server(host: str, port: int, timeout: float = 25.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if _already_running(host, port):
            return True
        time.sleep(0.2)
    return False


class NativeApi:
    """The tiny JS bridge exposed as window.pywebview.api."""

    def pick_folder(self) -> str | None:
        try:
            import webview

            window = webview.windows[0] if webview.windows else None
            if window is None:
                return None
            result = window.create_file_dialog(webview.FOLDER_DIALOG)
            if isinstance(result, (list, tuple)):
                result = result[0] if result else None
            return str(result) if result else None
        except Exception:
            return None


def _open_browser(url: str) -> None:
    webbrowser.open(url)


def _open_window(url: str) -> bool:
    try:
        import webview
    except Exception:
        return False
    prepare_webview_window()
    storage_path = config.DATA_DIR / "webview"
    storage_path.mkdir(parents=True, exist_ok=True)
    webview.create_window(
        f"{config.APP_NAME} — {config.APP_SUBTITLE}",
        url,
        width=1440,
        height=900,
        min_size=(1024, 700),
        js_api=NativeApi(),
        text_select=True,
    )
    kwargs = {"private_mode": False, "storage_path": str(storage_path)}
    if config.ICON_PATH.exists():
        kwargs["icon"] = str(config.ICON_PATH)
    if sys.platform.startswith("win"):
        kwargs["gui"] = "edgechromium"
    try:
        webview.start(**kwargs)
    except TypeError:
        # Older pywebview builds may not accept the icon kwarg.
        kwargs.pop("icon", None)
        try:
            webview.start(**kwargs)
        except Exception:
            logging.exception("Native window failed")
            return False
    except Exception:
        logging.exception("Native window failed")
        return False
    return True


def main() -> None:
    parser = argparse.ArgumentParser(description=f"{config.APP_NAME} {config.APP_SUBTITLE}")
    parser.add_argument("--browser", action="store_true",
                        help="Linux development only: open the UI in a browser")
    args = parser.parse_args()

    config.ensure_dirs()
    if sys.stdout is None or sys.stderr is None:
        log = open(config.DATA_DIR / "workspace.log", "a", encoding="utf-8", buffering=1)
        sys.stdout = sys.stderr = log
    logging.basicConfig(level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
                        stream=sys.stderr)
    url = f"http://{config.HOST}:{config.PORT}/"

    if not _already_running(config.HOST, config.PORT):
        import uvicorn

        server = uvicorn.Server(uvicorn.Config(
            "app.main:app", host=config.HOST, port=config.PORT,
            log_level="warning", log_config=None,
        ))
        threading.Thread(target=server.run, daemon=True, name="workspace-server").start()
        if not _wait_for_server(config.HOST, config.PORT):
            logging.error("%s server did not start", config.APP_NAME)
            return

    use_browser = args.browser and not sys.platform.startswith("win")
    try:
        if use_browser:
            _open_browser(url)
            try:
                while True:
                    time.sleep(3600)
            except KeyboardInterrupt:
                return
        if _open_window(url):
            return
        if sys.platform.startswith("win"):
            logging.error("%s could not open its native window", config.APP_NAME)
            return
        # Linux development fallback when no WebKit/GTK backend is installed.
        _open_browser(url)
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            return
    finally:
        ai_engine.stop_private_engine()


if __name__ == "__main__":
    main()
