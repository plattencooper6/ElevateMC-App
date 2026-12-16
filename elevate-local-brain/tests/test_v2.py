"""Workspace packaging, branding, Local AI controls and workspace switching."""
from __future__ import annotations

import io
import json
import sys
import time
import zipfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app import config, database as db  # noqa: E402
from app.parsers import xlsx_handler  # noqa: E402
from app.services import ai_engine, indexer, seed_demo  # noqa: E402
from app.storage import local_onedrive  # noqa: E402
from tests.test_core import PROPOSAL, WORKBOOK, client, env  # noqa: E402,F401


def test_excel_display_values_hide_raw_formulas(env):
    sheets = xlsx_handler.extract(env.read_bytes(WORKBOOK))
    tracker = next(s for s in sheets if s["name"] == "Project Tracker")
    row2 = {c["ref"]: c for c in tracker["rows"][1]["cells"] if c}
    assert row2["F2"]["value"] == "=D2-E2"
    assert row2["F2"]["display"] == "$144,800"
    assert row2["G2"]["display"] == "22%"

    readiness = next(s for s in sheets if s["name"] == "AI Readiness Scores")
    r2 = {c["ref"]: c for c in readiness["rows"][1]["cells"] if c}
    assert r2["G2"]["value"].startswith("=ROUND(AVERAGE")
    assert r2["G2"]["display"] == "3.3"
    assert not r2["G2"]["display"].startswith("=")


def test_provider_detection_uses_environment_and_never_seeds_real_drive(env, client, tmp_path, monkeypatch):
    # Keep the fake cloud drive outside the temporary application-data directory.
    cloud = tmp_path.parent / f"{tmp_path.name}-OneDrive"
    cloud.mkdir()
    monkeypatch.setenv("OneDrive", str(cloud))

    detected = client.get("/api/storage/detect").json()
    onedrive = next(p for p in detected["providers"] if p["id"] == "onedrive")
    assert str(cloud.resolve()) in onedrive["paths"]
    assert detected["providers"] and detected["max_file_mb"] == 25

    (cloud / "Client Proposal.docx").write_bytes(env.read_bytes(PROPOSAL))
    before = sorted(p.name for p in cloud.rglob("*") if p.is_file())
    r = client.post("/api/storage/switch", json={"provider": "onedrive", "path": str(cloud)})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["provider"] == "onedrive"
    assert body["label"] == "OneDrive"
    assert body["documents"] == 1
    assert config.current_provider() == "onedrive"
    assert config.load_settings()["workspace_path"] == str(cloud.resolve())
    after = sorted(p.name for p in cloud.rglob("*") if p.is_file())
    assert after == before == ["Client Proposal.docx"]
    names = [d["name"] for d in client.get("/api/documents").json()]
    assert names == ["Client Proposal.docx"]


def test_storage_switch_rejects_missing_folder(env, client):
    r = client.post("/api/storage/switch", json={"provider": "google_drive", "path": "/definitely/not/here"})
    assert r.status_code == 400
    assert "does not exist" in r.json()["detail"]
    assert config.current_provider() == "demo"


def test_storage_switch_rejects_app_data_overlap(env, client):
    data = config.DATA_DIR
    nested = data / "nested"
    nested.mkdir()
    for path in (data, data.parent, nested):
        r = client.post("/api/storage/switch", json={"provider": "onedrive", "path": str(path)})
        assert r.status_code == 400, r.text
        assert "application-data" in r.json()["detail"]
    assert config.current_provider() == "demo"


def test_scan_prunes_noise_dirs_and_oversize_files(env, tmp_path, monkeypatch):
    cloud = tmp_path / "cloud"
    cloud.mkdir()
    (cloud / "Keep.docx").write_bytes(b"x")
    for folder in ("node_modules", ".git", "$RECYCLE.BIN", "_recovery"):
        (cloud / folder).mkdir()
        (cloud / folder / "Hidden.docx").write_bytes(b"x")
    (cloud / "Big.docx").write_bytes(b"x" * 20)
    monkeypatch.setattr(config, "MAX_FILE_BYTES", 10)

    provider = local_onedrive.LocalOneDrive(cloud, tmp_path / "vault")
    assert [f.name for f in provider.list_files()] == ["Keep.docx"]


def test_ai_start_is_silent_and_friendly_when_uninstalled(env, monkeypatch):
    monkeypatch.setattr(ai_engine, "_probe", lambda *a, **k: False)
    monkeypatch.setattr(ai_engine, "ollama_exe", lambda: None)
    result = ai_engine.ensure_running(wait_seconds=0.1)
    assert result["online"] is False
    assert result["engine_installed"] is False
    assert "Install Local AI Engine" in result["message"]
    assert "ollama" not in result["message"].lower()

    h = ai_engine.health()
    assert h["online"] is False and h["engine_installed"] is False
    assert "Install Local AI Engine" in h["message"]


def test_private_engine_path_is_preferred(env, monkeypatch, tmp_path):
    engine = tmp_path / "engine"
    engine.mkdir(exist_ok=True)
    exe = engine / "ollama.exe"
    exe.write_bytes(b"private")
    monkeypatch.setattr(ai_engine.config, "engine_dir", lambda: engine)
    monkeypatch.setattr(ai_engine.shutil, "which", lambda _: "/usr/bin/ollama")

    assert ai_engine.private_engine_exe() == exe
    assert ai_engine.ollama_exe() == str(exe)

    exe.unlink()
    assert ai_engine.ollama_exe() == "/usr/bin/ollama"


def test_private_engine_stops_cleanly(env, monkeypatch):
    class P:
        terminated = False

        def poll(self):
            return None

        def terminate(self):
            self.terminated = True

        def wait(self, timeout=None):
            pass

        def kill(self):
            raise AssertionError("clean termination should be enough")

    proc = P()
    monkeypatch.setattr(ai_engine, "_private_process", proc)
    ai_engine.stop_private_engine()
    assert proc.terminated is True
    assert ai_engine._private_process is None


def test_ai_start_launches_hidden_process(env, monkeypatch):
    calls = {"probe": 0, "popened": []}

    def probe(*a, **k):
        calls["probe"] += 1
        return calls["probe"] > 1

    class P:
        pass

    def fake_popen(argv, **kwargs):
        calls["popened"].append((argv, kwargs))
        return P()

    monkeypatch.setattr(ai_engine, "_probe", probe)
    monkeypatch.setattr(ai_engine, "ollama_exe", lambda: "/opt/ollama")
    monkeypatch.setattr(ai_engine.subprocess, "Popen", fake_popen)
    result = ai_engine.ensure_running(wait_seconds=1)
    assert result["started"] is True and result["online"] is True
    argv, kwargs = calls["popened"][0]
    assert argv == ["/opt/ollama", "serve"]
    assert kwargs["stdout"] is ai_engine.subprocess.DEVNULL
    assert kwargs["stderr"] is ai_engine.subprocess.DEVNULL
    assert kwargs["env"]["OLLAMA_MODELS"] == str(config.models_dir())
    if sys.platform.startswith("win"):
        assert kwargs["creationflags"] & ai_engine.subprocess.CREATE_NO_WINDOW
        assert kwargs["creationflags"] & ai_engine.subprocess.DETACHED_PROCESS
        assert kwargs["startupinfo"].wShowWindow == ai_engine.subprocess.SW_HIDE
    else:
        assert kwargs["start_new_session"] is True


def test_install_model_falls_back_to_tiny_when_saved_model_is_invalid(env):
    config.SETTINGS_PATH.write_text(json.dumps({"model": "not-a-real-model"}), "utf-8")
    assert ai_engine._install_model() == "gemma3:1b"


def _wait_for_install(state: str, timeout: float = 5.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        current = ai_engine.install_status()
        if current["state"] == state:
            return current
        time.sleep(0.05)
    return ai_engine.install_status()


def test_engine_install_downloads_and_extracts_silently(env, monkeypatch, tmp_path):
    engine = tmp_path / "engine"
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(ai_engine.config, "engine_dir", lambda: engine)
    monkeypatch.setattr(ai_engine.config, "models_dir", lambda: tmp_path / "models")
    monkeypatch.setattr(ai_engine, "_is_windows", lambda: True)
    monkeypatch.setattr(ai_engine, "private_engine_exe", lambda: engine / "ollama.exe")
    monkeypatch.setattr(ai_engine.shutil, "which", lambda _: None)

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("ollama.exe", b"fake-engine")
        zf.writestr("lib/runtime.txt", b"runtime")
    payload = buf.getvalue()

    class FakeResponse:
        headers = {"Content-Length": str(len(payload))}

        def __init__(self):
            self._stream = io.BytesIO(payload)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self, size=-1):
            return self._stream.read(size)

    pulled = []
    monkeypatch.setattr(ai_engine.urllib.request, "urlopen", lambda *a, **k: FakeResponse())
    monkeypatch.setattr(ai_engine, "ensure_running", lambda **k: {"online": True, "started": True})
    monkeypatch.setattr(ai_engine, "start_pull", lambda model: pulled.append(model))
    monkeypatch.setattr(ai_engine, "_install_thread", None)
    ai_engine._install_state.update({"state": "idle", "percent": 0.0, "message": "",
                                     "error": None, "model": None})

    first = ai_engine.start_install()
    assert first["state"] in ("downloading", "extracting", "starting", "done")
    finished = _wait_for_install("done")
    assert finished["state"] == "done"
    assert (engine / "ollama.exe").read_bytes() == b"fake-engine"
    assert (engine / "lib" / "runtime.txt").read_bytes() == b"runtime"
    assert not (tmp_path / "downloads" / config.OLLAMA_ENGINE_ARCHIVE).exists()
    assert pulled == [config.load_settings()["model"]]
    assert "download" in finished["message"].lower()


def _wait_for_pull(state: str, timeout: float = 4.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        current = ai_engine.pull_status()
        if current["state"] == state:
            return current
        time.sleep(0.05)
    return ai_engine.pull_status()


def test_model_pull_reports_live_percentage(env, monkeypatch):
    class FakeStream:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def raise_for_status(self):
            pass

        def iter_lines(self):
            yield json.dumps({"status": "pulling manifest"})
            yield json.dumps({"status": "downloading", "completed": 25, "total": 100})
            yield json.dumps({"status": "downloading", "completed": 100, "total": 100})

    monkeypatch.setattr(ai_engine, "ensure_running", lambda **k: {"online": True})
    monkeypatch.setattr(ai_engine.httpx, "stream", lambda *a, **k: FakeStream())
    monkeypatch.setattr(ai_engine, "_pull_thread", None)
    started = ai_engine.start_pull("gemma3:1b")
    assert started["state"] in ("connecting", "downloading")
    finished = _wait_for_pull("ready")
    assert finished["percent"] == 100.0
    assert "ready" in finished["message"].lower()
    assert finished["model"] == "gemma3:1b"


def test_model_pull_failure_uses_friendly_message(env, monkeypatch):
    def broken(*a, **k):
        raise ai_engine.httpx.ConnectError("connection refused")

    monkeypatch.setattr(ai_engine, "ensure_running", lambda **k: {"online": True})
    monkeypatch.setattr(ai_engine.httpx, "stream", broken)
    monkeypatch.setattr(ai_engine, "_pull_thread", None)
    ai_engine.start_pull("gemma3:1b")
    failed = _wait_for_pull("error")
    assert failed["state"] == "error"
    assert "could not finish" in failed["message"].lower()
    assert "refused" not in failed["message"].lower()
    assert "connection" in failed["message"].lower()


def test_resource_path_uses_pyinstaller_bundle(monkeypatch, tmp_path):
    monkeypatch.setattr(sys, "_MEIPASS", str(tmp_path), raising=False)
    assert config.resource_path("app/static") == tmp_path / "app/static"
    assert config.resource_path(Path("assets/brand.ico")) == tmp_path / "assets/brand.ico"


def test_packaging_artifacts_are_configured():
    root = config.BASE_DIR
    spec = (root / "packaging" / "app.spec").read_text("utf-8")
    web = (root / "packaging" / "installer_web.iss").read_text("utf-8")
    offline = (root / "packaging" / "installer_offline.iss").read_text("utf-8")
    workflow = (root.parent / ".github" / "workflows" / "build-windows.yml").read_text("utf-8")
    build = (root / "packaging" / "build_windows.ps1").read_text("utf-8")

    assert "console=False" in spec and "brand.ico" in spec and "app/static" in spec
    assert "sys._MEIPASS" not in spec  # user data must never live in the bundle
    assert "CreateDownloadPage" in web and "DraftingDesk-Windows.zip" in web
    assert "example/workspace-app" in web
    assert "/releases/download/v{#ReleaseTag}/" in web
    assert "ArchiveExtraction=full" in web and "PrivilegesRequired=lowest" in web
    assert "external extractarchive recursesubdirs" in web
    assert "CreateExtractionPage" not in web and "ssPostInstall" not in web
    assert "OllamaSetup" not in web + offline + build
    assert "ollama-windows-amd64.zip" in web and "ollama-windows-amd64.zip" in build
    assert 'Name: "installai"; Description: "Set up Local AI Engine"' in web
    assert 'DestDir: "{localappdata}\\Drafting Desk\\engine"' in web
    assert "download extractarchive" in web and "Tasks: installai" in web
    assert "ExternalSize:" in web
    assert "CreateDownloadPage" not in offline  # offline installs from bundled files
    assert "Source: \"..\\dist\\DraftingDesk\\*\"" in offline
    assert 'Source: "vendor\\ollama-engine\\*"' in offline
    assert "BundledAI" in offline and "BundledAI" in build
    for name, script in (("web", web), ("offline", offline)):
        depth = 0
        for line in script.splitlines():
            token = line.strip().split()[0] if line.strip() else ""
            if token in ("#ifdef", "#ifndef"):
                depth += 1
            elif token == "#endif":
                depth -= 1
                assert depth >= 0, name
        assert depth == 0, name
    assert "windows-latest" in workflow and "v*" in workflow
    assert "permissions:" in workflow and "contents: write" in workflow
    assert "working-directory:" in workflow
    assert "RELEASE_REPO" in workflow and "-ReleaseRepo" in workflow
    assert "ReleaseRepo" in build and "/DReleaseTag=" in build
    assert "Python.Runtime.dll" in build and "WebView2Loader.dll" in build
    assert '"clr"' in spec and "pythonnet" in spec and "clr_loader" in spec


def test_branding_has_no_legacy_labels_or_cdn(client):
    html = client.get("/").text
    js = client.get("/static/app.js").text
    css = client.get("/static/styles.css").text
    visible = html + js

    assert config.APP_NAME in html and config.APP_SUBTITLE in html
    for forbidden in ("The Brain", "Ask the Brain", "Open in Brain", "GOVERNANCE",
                      "Recovery Vault", "SQLite FTS5", "data/_recovery"):
        assert forbidden not in visible, forbidden
    assert "Activity Log" in js and "Version Recovery" in js
    assert "Workspace & Drive" in js and "Local AI" in js and "Sync Conflicts" in js
    # DESIGN.md §4 exact tokens replace the legacy orange identity.
    assert "--accent-primary:#1B3B5A" in css and "--bg-shell:#F6F5F0" in css
    assert "--accent-primary-hover:#142D45" in css and "--bg-surface:#FFFFFF" in css
    assert "--status-ready:#1D6B49" in css and "--status-conflict:#9A4712" in css
    assert "#f28522" not in css.lower() and "#ea580c" not in css.lower()
    assert "linear-gradient" not in css
    assert "cdn.jsdelivr.net" not in visible
    assert (config.BASE_DIR / "assets" / "brand.ico").read_bytes().startswith(b"\x00\x00\x01\x00")
