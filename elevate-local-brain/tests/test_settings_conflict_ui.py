"""Static wiring checks for the simplified Local AI settings and conflict resolver."""
from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP_JS = (ROOT / "app/static/app.js").read_text("utf-8")
STYLES = (ROOT / "app/static/styles.css").read_text("utf-8")


def test_local_ai_settings_controls_are_real_and_grouped():
    # Advanced disclosure holds the three real dropdowns with offered options.
    assert "Advanced performance settings" in APP_JS
    assert "4096 — Fast default" in APP_JS
    assert "8192 — Long documents" in APP_JS
    assert "30 minutes (Recommended)" in APP_JS
    assert "Always while app is open" in APP_JS
    assert 'id="set-ctx"' in APP_JS
    assert 'id="set-keep"' in APP_JS
    assert 'id="set-temp"' in APP_JS
    assert "0.0 = strictly factual, 0.2 = recommended" in APP_JS
    # Changes persist immediately (auto-save on change, with a Saved toast).
    assert '"/api/settings", { method: "POST", body }' in APP_JS
    assert 'toast("Saved", "ok")' in APP_JS
    # The redundant speed dropdown is gone; Models is the single picker.
    assert 'id="set-speed"' not in APP_JS
    assert "AI Speed" not in APP_JS
    assert "Gemma 3 1B (Fast — recommended for 8 GB laptops)" in APP_JS
    assert "Gemma 3 4B (Balanced)" in APP_JS
    # The orange Start button only renders in the offline branch.
    assert 'id="ai-start"' in APP_JS
    assert "h.online ?" in APP_JS
    assert ".advanced-settings" in STYLES


def test_conflict_resolver_is_the_simple_two_choice_flow():
    assert "Backup copies &amp; details" in APP_JS
    assert "Ready to save" in APP_JS
    assert "choice" in APP_JS and "left" in APP_JS  # "{n} choice(s) left" pill
    assert "PC Version" in APP_JS
    assert "Phone Version" in APP_JS
    assert "✓ Selected" in APP_JS
    assert "Compare with original" in APP_JS
    assert "Combine both with AI" in APP_JS
    assert "Write my own wording" in APP_JS
    assert "were merged automatically (view)" in APP_JS
    assert "Original PC and Phone files stay backed up in Version Recovery." in APP_JS
    assert "Use entire PC file" in APP_JS
    assert "Use entire Phone file" in APP_JS
    assert "Preview final document" in APP_JS
    assert "above to continue" in APP_JS
    assert "Apply &amp; Save" in APP_JS
    # No top-level global intent box or three-column clash view in the flow.
    assert 'id="cf-intent"' not in APP_JS
    assert 'class="three"' not in APP_JS
    assert ".choice-card.selected" in STYLES
    assert ".cf-menu-list" in STYLES
    assert "Instruction for the AI (optional)" in APP_JS
    assert "Optional instruction for the AI (optional)" not in APP_JS


def test_preview_final_document_modal_wiring():
    assert "Highlight changes" in APP_JS
    assert "Clean view" in APP_JS
    assert "data-preview-mode" in APP_JS
    assert "changes highlighted" in APP_JS or "change\"} highlighted" in APP_JS or "highlighted</span>" in APP_JS
    assert "AI combined" in APP_JS and "From PC" in APP_JS and "From Phone" in APP_JS
    assert "Manual edit" in APP_JS
    assert "preview_paragraphs" in APP_JS
    assert 'id="cf-preview-apply"' in APP_JS
    assert "Nothing has been written yet. This is what the working file will contain." in APP_JS
    assert ".modal-foot" in STYLES
    assert ".preview-para.changed" in STYLES
    assert ".preview-diff ins" in STYLES and ".preview-diff del" in STYLES
