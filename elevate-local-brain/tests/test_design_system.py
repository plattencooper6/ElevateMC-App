"""DESIGN.md conformance checks: exact tokens and the hard never-do rules."""
from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CSS = (ROOT / "app/static/styles.css").read_text("utf-8")
CLIENT_CSS = (ROOT / "app/static/client.css").read_text("utf-8")
APP_JS = (ROOT / "app/static/app.js").read_text("utf-8")
CLIENT_JS = (ROOT / "app/static/client.js").read_text("utf-8")
INDEX_HTML = (ROOT / "app/static/index.html").read_text("utf-8")
CLIENT_HTML = (ROOT / "app/static/client.html").read_text("utf-8")
BRAND = json.loads((ROOT / "app/static/brand.json").read_text("utf-8"))

TOKENS = [
    "--bg-shell:#F6F5F0", "--bg-surface:#FFFFFF", "--bg-subtle:#EFEDE6",
    "--border-hairline:#E2E0D8", "--border-strong:#C8C4B8",
    "--text-primary:#171B21", "--text-secondary:#4A535E", "--text-muted:#5A6470",
    "--accent-primary:#1B3B5A", "--accent-primary-hover:#142D45",
    "--accent-tint:#EDF2F7",
    "--status-ready:#1D6B49", "--status-ready-bg:#EAF5EF",
    "--status-conflict:#9A4712", "--status-conflict-bg:#FDF1E8",
    "--status-error:#B42318", "--status-error-bg:#FCECEB",
]


def test_exact_design_tokens_present():
    for token in TOKENS:
        assert token in CSS, token
        assert token in CLIENT_CSS, token


def test_no_gradients_purple_cyan_or_legacy_orange():
    for css in (CSS, CLIENT_CSS):
        assert "linear-gradient" not in css
        assert "radial-gradient" not in css
        for forbidden in ("#f28522", "#ea580c", "#4338ca", "#2e2e2e"):
            assert forbidden not in css.lower(), forbidden


def test_only_the_allowed_floating_shadow_is_used():
    allowed = "0 1px 2px rgba(23,27,33,.06)"
    assert f"--shadow-float:{allowed}" in CSS
    assert f"--shadow-float:{allowed}" in CLIENT_CSS
    for css in (CSS, CLIENT_CSS):
        for value in re.findall(r"box-shadow:\s*([^;}]+)", css):
            value = value.strip()
            if value in ("none", "var(--shadow-float)", "var(--shadow-md)", "var(--shadow-lg)"):
                continue
            if value.endswith("!important"):
                continue
            # Focus rings / inset accents are not drop shadows; drop shadows
            # must resolve to the single allowed floating value.
            if "inset" in value or "0 0 0" in value:
                continue
            raise AssertionError(f"unexpected box-shadow: {value}")


def test_no_sparkle_icons_or_chat_bubbles():
    for js in (APP_JS, CLIENT_JS):
        assert "icons.spark" not in js and "SPARK" not in js
        assert "✨" not in js
        assert "bubble" not in js
    assert ".bubble" not in CSS


def test_five_plain_english_primary_views():
    for label in ("Documents", "Ask", "Sync &amp; Conflicts", "Readiness", "Local AI"):
        assert label in INDEX_HTML, label
    assert ">Jobs<" not in INDEX_HTML and ">Settings<" not in INDEX_HTML
    for label in ("Documents", "Ask", "Sync & Conflicts", "Readiness", "Local AI"):
        assert label in APP_JS, label


def test_ask_and_documents_flows_match_design():
    assert "Searching indexed documents..." in APP_JS
    assert "Nothing relevant found." in APP_JS
    assert "Check indexed documents" in APP_JS
    assert "source-name" in APP_JS  # clickable filename citations
    # Documents: 150ms debounce + in-place preview pane beside the list.
    assert "setTimeout(applyLive, 150)" in APP_JS
    assert "Open full document" in APP_JS
    assert "doc-preview-pane" in APP_JS


def test_conflict_and_switch_flows_match_design():
    assert "Saved and synced." in APP_JS
    assert "Apply &amp; Save" in APP_JS
    assert "counts-line" in APP_JS and "count-chip" not in APP_JS
    assert '<span class="status-pill ready">Active</span>' in APP_JS
    assert "Installed</div>" in APP_JS and "Available</div>" in APP_JS


# --- follow-up: local fonts, 8px rhythm, width caps, dark contrast ----------

FONT_FILES = {
    "ibm-plex-sans-400.woff2": ("IBM Plex Sans", 400),
    "ibm-plex-sans-500.woff2": ("IBM Plex Sans", 500),
    "ibm-plex-sans-600.woff2": ("IBM Plex Sans", 600),
    "ibm-plex-mono-400.woff2": ("IBM Plex Mono", 400),
    "ibm-plex-mono-500.woff2": ("IBM Plex Mono", 500),
    "source-serif-4-500.woff2": ("Source Serif 4", 500),
}


def test_local_fonts_bundled_and_wired_offline():
    fonts_dir = ROOT / "app/static/fonts"
    for fname, (family, weight) in FONT_FILES.items():
        path = fonts_dir / fname
        assert path.is_file(), fname
        assert path.read_bytes()[:4] == b"wOF2", fname  # real woff2, not a placeholder
        for css in (CSS, CLIENT_CSS):
            assert f"url('/static/fonts/{fname}') format('woff2')" in css, (fname, "css")
            assert f"font-family:'{family}'" in css
            assert f"font-weight:{weight}" in css
    # font stacks use the bundled faces first
    assert '--font:"IBM Plex Sans"' in CSS
    assert '--font-display:"Source Serif 4"' in CSS
    assert '"IBM Plex Mono"' in CSS
    assert '"IBM Plex Sans"' in CLIENT_CSS and '"Source Serif 4"' in CLIENT_CSS
    # zero network fonts: no remote font URLs anywhere in the stylesheets
    for css in (CSS, CLIENT_CSS):
        assert "fonts.gstatic.com" not in css and "fonts.googleapis.com" not in css
        assert not re.search(r"url\(\s*['\"]?https?://", css)


def _strip_comments(css: str) -> str:
    return re.sub(r"/\*.*?\*/", "", css, flags=re.S)


def test_spacing_is_on_the_8px_rhythm():
    for css in (CSS, CLIENT_CSS):
        body = _strip_comments(css)
        for decl in re.finditer(r"(?:margin|padding|gap|row-gap|column-gap)[\w-]*\s*:\s*([^;}]+)", body):
            for tok in re.findall(r"(-?\d+(?:\.\d+)?)px", decl.group(1)):
                value = float(tok)
                assert value == 0 or value % 8 == 0, f"non-8px spacing {decl.group(0)}"


def test_button_and_control_heights_are_unified():
    def height(css, selector_pattern):
        m = re.search(selector_pattern + r"[^}]*?(?:min-height|height):\s*(\d+)px", css)
        assert m, selector_pattern
        return int(m.group(1))

    # 40px default / 32px small in both stylesheets (search inputs match .btn)
    assert height(CSS, r"\.btn\{[^}]*") == 40
    assert height(CSS, r"\.btn\.sm\{") == 32
    assert height(CSS, r"\.input\{") == 40
    assert height(CSS, r"\.nav-item\{") == 40
    assert height(CLIENT_CSS, r"\.cp-btn\{[^}]*") == 40
    assert height(CLIENT_CSS, r"\.cp-btn\.sm\{") == 32
    assert height(CLIENT_CSS, r"\.cp-input\{") == 40


def test_width_caps_reading_760_and_wide_1160():
    # 760px reading / Ask / Readiness measures
    assert ".ask-view{max-width:760px}" in CSS
    assert ".rw-new-view{max-width:760px}" in CSS
    assert ".focus-shell" in CSS and "max-width: 760px" in CSS
    assert ".cp-main{max-width:760px;" in CLIENT_CSS
    # 1160px cap for wide views, tables and diffs
    assert ".view{width:100%;max-width:1160px" in CSS
    assert ".jobs-view,.docs-view,.settings-view{max-width:1160px}" in CSS
    assert "max-width:1160px" in APP_JS  # full-document view / wide preview modal


def _luminance(hex_color: str) -> float:
    h = hex_color.lstrip("#")
    rgb = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    rgb = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in rgb]
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]


def _contrast(a: str, b: str) -> float:
    la, lb = _luminance(a), _luminance(b)
    return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)


def _dark_tokens() -> dict:
    m = re.search(r'html\[data-theme="dark"\]\{(.*?)\n\}', CSS, flags=re.S)
    assert m, "dark token block not found"
    return dict(re.findall(r"(--[\w-]+):\s*(#[0-9A-Fa-f]{6})", m.group(1)))


def test_dark_mode_contrast_aa():
    t = _dark_tokens()
    surfaces = [t["--bg-shell"], t["--bg-surface"], t["--bg-subtle"]]
    # muted text and both border tones clear 4.5:1 on every dark surface
    for token in ("--text-muted", "--border-hairline", "--border-strong", "--accent-primary"):
        for surface in surfaces:
            assert _contrast(t[token], surface) >= 4.5, (token, surface, _contrast(t[token], surface))
    # status pill foregrounds on their tinted backgrounds
    for fg, bg in (("--status-ready", "--status-ready-bg"),
                   ("--status-conflict", "--status-conflict-bg"),
                   ("--status-error", "--status-error-bg")):
        assert _contrast(t[fg], t[bg]) >= 4.5, (fg, bg)
    # visible focus ring in the accent colour (same token the contrast check covers)
    assert ":focus-visible{outline:2px solid var(--accent-primary);outline-offset:2px}" in CSS
    assert ":focus-visible{outline:2px solid var(--accent-primary);outline-offset:2px}" in CLIENT_CSS


def test_documents_preview_esc_and_keyboard_activation():
    assert "bindFilesPreviewEsc" in APP_JS
    assert 'params.delete("doc")' in APP_JS
    assert 'tabindex="0" role="button"' in APP_JS  # doc rows + source rows are focusable
    assert ".doc-row" not in CSS or ":focus-visible" in CSS


# --- white-label config, legacy scan and bundled fonts ---------------------

LEGACY_COMPANY_STRINGS = (
    "elevate mc", "elevatemc", "elevate-local-brain", "plattencooper",
    "sa water", "city of adelaide", "flinders health", "flinders ports",
    "dept for education sa", "adelaide", "grenfell", "abn 12 345 678 901",
    "emc-2026-041", "priya", "james o'connell", "mei lin chen",
    "tom fraser", "anjali mehta", "elevatemc.com.au", "08 8123 4567",
    "#f28522", "#ea580c", "#2e2e2e", "charcoal",
)


def _static_text_files():
    """All git-tracked (plus not-yet-staged) text files under app/static."""
    result = subprocess.run(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "app/static"],
        cwd=ROOT, capture_output=True, check=False,
    )
    if result.returncode == 0 and result.stdout:
        paths = [ROOT / name for name in result.stdout.decode("utf-8").split("\0") if name]
    else:
        paths = [p for p in (ROOT / "app/static").rglob("*") if p.is_file()]
    for path in paths:
        if path.is_file() and path.suffix != ".woff2":
            yield path


def test_no_legacy_company_strings_in_tracked_static_files():
    files = list(_static_text_files())
    names = {p.name for p in files}
    assert {"index.html", "client.html", "styles.css", "client.css", "app.js", "client.js", "brand.json", "brand.js"} <= names
    for path in files:
        text = path.read_text("utf-8", errors="ignore").lower()
        for legacy in LEGACY_COMPANY_STRINGS:
            assert legacy not in text, f"legacy string {legacy!r} remains in {path.relative_to(ROOT)}"


def test_brand_json_is_the_single_wired_brand_source():
    assert BRAND["name"] and BRAND["subtitle"] and BRAND["mark"]["label"]
    assert BRAND["mark"]["svg"].strip().startswith("<svg")
    assert BRAND["mark"]["favicon_svg"].strip().startswith("<svg")
    # The single config supplies every palette token the static stylesheets use.
    for key, value in BRAND["palette"].items():
        assert f"--{key}:{value}" in CSS, key
        assert f"--{key}:{value}" in CLIENT_CSS, key
    for key in ("bg-shell", "bg-surface", "text-primary", "accent-primary"):
        assert f"--{key}:{BRAND['dark_palette'][key]}" in CSS, key
    # Served pages are templated from brand.json and load the runtime loader.
    assert "{{BRAND_NAME}}" in INDEX_HTML and "{{BRAND_MARK_SVG}}" in INDEX_HTML
    assert "{{BRAND_NAME}}" in CLIENT_HTML and "{{BRAND_MARK_SVG}}" in CLIENT_HTML
    assert '/static/brand.js' in INDEX_HTML and '/static/brand.js' in CLIENT_HTML
    assert "BRAND_URL = \"/static/brand.json\"" in (ROOT / "app/static/brand.js").read_text("utf-8")


def test_bundled_font_assets_exist_locally():
    fonts_dir = ROOT / "app/static/fonts"
    for fname in FONT_FILES:
        path = fonts_dir / fname
        assert path.is_file() and path.stat().st_size > 1024, fname
        assert path.read_bytes()[:4] == b"wOF2", fname
    for license_name in ("OFL-ibm-plex-sans.txt", "OFL-ibm-plex-mono.txt", "OFL-source-serif-4.txt"):
        assert (fonts_dir / license_name).is_file(), license_name


def test_hidden_attribute_wins_and_toggles_track_three_states():
    # Flex/grid display rules must never override the hidden attribute.
    for css in (CSS, CLIENT_CSS):
        assert "[hidden]{display:none!important}" in css
    # Undefined means auto-open saved text only; true/false are explicit user choices.
    assert "noteOpen: new Map()" in APP_JS
    assert "function rwNoteVisible(qid)" in APP_JS
    assert 'RW.noteOpen.get(qid)' in APP_JS
    assert 'RW.noteOpen.set(qid, nextOpen)' in APP_JS
    assert 'noteOpen ? "Hide note" : hasNote ? "Show note" : "+ Add note"' in APP_JS
    assert "commentOpen: new Map()" in CLIENT_JS
    assert "function commentVisible(key)" in CLIENT_JS
    assert "state.commentOpen.get(key)" in CLIENT_JS
    assert "state.commentOpen.set(key, nextOpen)" in CLIENT_JS
    assert 'commentOpen ? "Hide comment" : hasComment ? "Show comment" : "Add comment"' in CLIENT_JS
