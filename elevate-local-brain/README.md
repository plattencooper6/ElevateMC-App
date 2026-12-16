# Drafting Desk — Workspace

A private, on-device desktop workspace for Word, Excel and PDF files. Drafting Desk runs as a native Windows app, searches your real OneDrive or Google Drive folder, and uses local AI on your own laptop.

- **Native desktop app** — a fast pywebview window using the built-in Windows WebView2 runtime. No browser tab and no terminal.
- **Readiness** — run the Client AI Readiness decision register (19 readiness questions across sector, organisation and team levels plus 27 development questions), then share a plain-English client review page on this PC. Clients can comment on each item, ask scoped Local AI questions and submit their review; submitted reviews move to **Completed** with the reviewer, timestamp and comment count. Active jobs keep their Resume, Open Client Page, Copy Link, Duplicate and Delete actions.
- **OneDrive, Google Drive or Demo Workspace** — auto-detects common folders, remembers your choice, and never writes app data or demo files into a real cloud drive.
- **Active Work Radar** — ranks the files you are most likely working on from recent saves, opens, edits and Office lock files.
- **Search** — instant full-text search across every Word paragraph, Excel row and PDF page. Works fully offline without AI.
- **Ask** — answers only from your indexed files, with citations. Questions and matching passages go to Local AI on `127.0.0.1`; nothing leaves the PC.
- **AI Edit with Before/After review** — the AI proposes paragraph or cell edits, you adjust and approve them, and an untouched snapshot is saved first.
- **Sync Conflicts** — a three-way merge separates non-overlapping PC and phone edits. For each clash choose **Keep PC**, **Keep Phone**, **Use AI Stitch** or **Manual Edit**. Both originals stay in Version Recovery.
- **Version Recovery and Activity Log** — pre-edit, pre-merge and pre-restore copies plus a plain-English activity trail, exportable as CSV or JSON.
- **DESIGN.md editorial system** — calm `#F6F5F0` shell, navy `#1B3B5A` accent, hairline dividers and one quiet 8px status dot per readiness signal. See `DESIGN.md`. An optional dark theme is included.

## Install on Windows

Download one of the installers from the Releases page at [github.com/example/workspace-app/releases](https://github.com/example/workspace-app/releases):

- **`DraftingDesk-WebSetup.exe`** — small installer that downloads the app bundle from the matching GitHub release. The checked-by-default **Set up Local AI Engine** task downloads and extracts the portable, headless engine silently.
- **`DraftingDesk-Setup.exe`** — offline installer with the app bundled, plus the portable Local AI engine when included by the build. The same checked-by-default task copies it silently. No separate Ollama installer or desktop window is used.

Both install per user in `%LOCALAPPDATA%\Programs\Drafting Desk`, create Start menu shortcuts, and require no administrator rights and no terminal. App data lives separately in `%LOCALAPPDATA%\Drafting Desk`.

On first launch, choose your workspace in **Sync & Conflicts → Drive & Workspace**. Drafting Desk detects OneDrive and Google Drive folders automatically, or use **Choose folder…** for any folder. The Demo Workspace is the only provider pre-filled with sample documents.

## White-label branding

The single source of truth is `app/static/brand.json`: generic app name, subtitle, client-review label, description, neutral geometric SVG mark/favicon and the exact light/dark palettes from `DESIGN.md`. `app/main.py` renders those values into the served HTML pages (including the client-link 404 page), and `app/static/brand.js` loads the same config at runtime so changing `brand.json` updates the UI copy, title, mark, favicon and CSS custom properties. Bundled `.woff2` fonts for Source Serif 4, IBM Plex Sans and IBM Plex Mono live in `app/static/fonts/` with their SIL OFL licenses; all asset URLs are same-origin with no CDN or external network requests.

## Local AI

Drafting Desk uses [Ollama](https://ollama.com) entirely on this PC:

1. Open **Local AI**.
2. Choose **Start Local AI**. Drafting Desk starts its private headless engine silently in the background; if the engine is missing, **Install Local AI Engine** downloads it first.
3. Choose a model and click **Download**. Live progress appears under the model.
4. Ask questions or request edits. The model unloads after the configured idle time to free memory.

Models offered:

- **Gemma 3 4B** — balanced default for 8 GB laptops.
- **Gemma 3 1B** — ultra-light for slower machines.
- **Qwen 3 4B** — compact reasoning model.

If the engine is missing, **Install Local AI Engine** downloads the official portable Windows bundle (`ollama-windows-amd64.zip`) inside Drafting Desk, shows download and extraction progress, extracts it into `%LOCALAPPDATA%\Drafting Desk\engine`, starts it without a console or desktop window, and begins downloading the selected model. Models are stored in `%LOCALAPPDATA%\Drafting Desk\models`, so the AI stays entirely inside Drafting Desk's local data folder. Friendly status messages replace command-line instructions. Search, manual edits, Version Recovery and conflict review continue to work without AI.

## Privacy

Network calls go only to:

- `127.0.0.1` for the local UI server and Ollama on port `11434`.
- GitHub, only when you explicitly choose to install the portable Local AI engine.
- Ollama's model registry, only when you explicitly choose to download a model.

There is no telemetry, no cloud AI, no CDN font or script, and no upload of document content. The UI uses only local static assets.

## Storage safety

- The SQLite database, settings, logs and `_recovery/` snapshots stay in `%LOCALAPPDATA%\Drafting Desk`, never inside OneDrive or Google Drive.
- Demo documents are seeded only when the **Demo Workspace** provider is active.
- System/noise folders (`.git`, `node_modules`, `$RECYCLE.BIN`, `System Volume Information`, and similar) and Office lock files are ignored.
- Files larger than 25 MB are skipped to keep indexing responsive on 8 GB laptops.
- Switching providers validates the folder, swaps the storage root, restarts the file watcher, rebuilds the search index and reports the new file count.

## Developer

Requirements: Python 3.11+ (Windows 10/11 for the native window).

```bash
python -m venv .venv
.venv/Scripts/pip install -r requirements.txt
.venv/Scripts/python -m pytest -q tests      # unit/API tests; AI mocked where needed
bash tests/smoke.sh                          # end-to-end API smoke test (Git Bash/WSL/Linux)
.venv/Scripts/python -m app.services.seed_demo
```

On Linux, run `python run.py --browser` for development. The packaged Windows app always uses the native window.

Environment overrides:

| Variable | Purpose |
| --- | --- |
| `WORKSPACE_DATA_DIR` / `APP_DATA_DIR` | Application data folder |
| `WORKSPACE_DIR` | Initial workspace folder (for development) |
| `WORKSPACE_PORT` | Local server port, default `8765` |
| `WORKSPACE_NO_WATCH=1` | Disable the file watcher (tests) |
| `WORKSPACE_NO_AI_AUTOSTART=1` | Do not auto-start Ollama (tests) |

### Build the Windows app

```powershell
powershell -ExecutionPolicy Bypass -File packaging\build_windows.ps1 -Version 2.0.0 -ReleaseRepo example/workspace-app
```

This runs the tests, builds `dist\DraftingDesk\`, creates `dist\DraftingDesk-Windows.zip`, and compiles both Inno Setup installers. Install Inno Setup 6.5+ first (`choco install innosetup -y`). The web installer downloads `DraftingDesk-Windows.zip` and, when the optional Local AI task is selected, the official portable `ollama-windows-amd64.zip` inside Setup; the offline installer embeds the extracted portable engine files. No `OllamaSetup.exe` is downloaded or run. `-ReleaseRepo` sets the GitHub repository used by the thin web installer; it defaults to `example/workspace-app`. The GitHub Actions workflow `.github/workflows/build-windows.yml` passes the repository automatically and builds the same artifacts on `windows-latest` for manual runs and `v*` tags. Pushing a tag such as `v2.0.0` publishes a GitHub release containing the zip and both installers, so the web installer can download the matching bundle.

### Layout

- `run.py` — native desktop entrypoint and JS folder-picker bridge.
- `app/config.py` — PyInstaller-safe paths, settings, provider detection and switching.
- `app/main.py` — FastAPI routes, including storage and Local AI controls.
- `app/services/indexer.py` — search index, file watcher and Active Work Radar.
- `app/services/readiness.py` — AI Readiness schema, jobs, stage thresholds, client review links, comments and `.xlsx` export.
- `app/services/ai_engine.py` — local Ollama client, silent start, install and model-download progress.
- `app/services/conflict_stitcher.py` — three-way PC/phone merge.
- `app/storage/` — folder storage provider and Version Recovery snapshots.
- `app/parsers/` — Word, Excel and PDF extraction and editing.
- `app/static/` — vanilla HTML/CSS/JS UI with no build step and no CDN assets; `client.*` is the standalone token-scoped client review page, `brand.json`/`brand.js` hold and apply white-label branding, and `fonts/` contains the bundled `.woff2` files.
- `packaging/` — PyInstaller spec, Inno Setup scripts and Windows build script.
- `tests/` — pytest regression suite and API smoke test.

Phone portal contract: `POST /api/phone/save` accepts `{rel_path, base_sha, content_b64}`. Only valid `.docx` and `.xlsx` payloads are accepted; PDFs are read-only. If the file is unchanged since `base_sha`, the save applies directly, otherwise a sync conflict is created.
