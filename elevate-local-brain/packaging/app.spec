# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller build for the Drafting Desk native Windows app.

Persistent data lives in %LOCALAPPDATA%\\Drafting Desk (see app/config.py); only the
read-only UI resources and dependencies are bundled into this one-folder build.
"""
import sys
from pathlib import Path

from PyInstaller.utils.hooks import collect_all, collect_submodules

ROOT = Path(SPECPATH).resolve().parent

# Bundle the whole static directory recursively (index.html, client.html,
# client.js, client.css, app.js, styles.css) and the read-only readiness
# schema under "data/" so it resolves next to the frozen resources at runtime.
datas = [
    (str(ROOT / "app" / "static"), "app/static"),
    (str(ROOT / "assets"), "assets"),
    (str(ROOT / "data" / "readiness_schema.json"), "data"),
]
binaries = []
hiddenimports = [
    "app.main",
    "app.database",
    "app.storage.local_onedrive",
    "app.services.conflict_stitcher",
    "app.services.indexer",
    "app.services.readiness",
    "app.services.seed_demo",
    "app.parsers.docx_handler",
    "app.parsers.pdf_handler",
    "app.parsers.xlsx_handler",
    "uvicorn.logging",
    "uvicorn.loops.auto",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.lifespan.on",
    "watchdog.observers",
    "watchdog.observers.read_directory_changes",
]

# pywebview loads its platform backend dynamically, and the Edge backend talks to
# .NET through pythonnet. Collect these packages explicitly so a release build does
# not depend on PyInstaller guessing which platform modules are used.
for package in ("webview", "pythonnet", "clr_loader"):
    try:
        pkg_datas, pkg_binaries, pkg_hidden = collect_all(package)
    except Exception:
        # A Linux development machine may not have pywebview installed; the
        # Windows release build installs it from requirements.txt.
        continue
    datas += pkg_datas
    binaries += pkg_binaries
    hiddenimports += pkg_hidden
try:
    hiddenimports += collect_submodules("webview.platforms")
except Exception:
    pass

# pywebview's Edge backend imports the top-level ``clr`` extension inside a
# function, so keep the import explicit. The pyinstaller-hooks-contrib hooks for
# clr/clr_loader then collect Python.Runtime.dll and the CLR loader DLLs.
if sys.platform == "win32":
    hiddenimports += ["clr", "pythonnet", "clr_loader"]

a = Analysis(
    [str(ROOT / "run.py")],
    pathex=[str(ROOT)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["tkinter", "matplotlib", "numpy", "pandas", "pytest"],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="DraftingDesk",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=str(ROOT / "assets" / "brand.ico"),
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="DraftingDesk",
)
