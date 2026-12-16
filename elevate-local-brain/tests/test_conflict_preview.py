"""Conflict preview modality: structured paragraph/cell diffs for the
'Preview final document' modal (highlighted changes + clean view)."""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.services import conflict_stitcher  # noqa: E402
from tests.test_core import PROPOSAL, WORKBOOK, client, env  # noqa: E402,F401

ALLOWED_SOURCES = {"unchanged", "pc", "phone", "ai_combined", "manual"}
ALLOWED_TYPES = {"unchanged", "resolved_clash", "auto_merged"}


def _simulate_docx():
    res = conflict_stitcher.simulate_phone_edit(PROPOSAL)
    assert res["conflict"]
    cid = res["conflict_id"]
    analysis = conflict_stitcher.analyze(cid)
    assert analysis["counts"]["clash"] == 1
    assert analysis["counts"]["pc_only"] == 1
    assert analysis["counts"]["phone_only"] == 1
    return cid, analysis


def _by_kind(analysis, kind):
    return next(ch for ch in analysis["changes"] if ch["kind"] == kind)


# ------------------------------------------------------------------ docx clashes
@pytest.mark.parametrize("choice, text, source, marker", [
    ("pc", None, "pc", "Timeline confirmed with the CFO"),
    ("phone", None, "phone", "Client asked on today's call"),
    ("ai", "MERGED: Q1 2027 confirmed, mid-February kickoff noted.", "ai_combined", "MERGED: Q1 2027"),
    ("manual", "My own wording for this section, written by hand.", "manual", "written by hand"),
])
def test_docx_preview_flags_resolved_clash_choice(env, choice, text, source, marker):
    cid, analysis = _simulate_docx()
    clash = _by_kind(analysis, "clash")
    sel = {"choice": choice}
    if text is not None:
        sel["text"] = text
    preview = conflict_stitcher.preview_merged(cid, {clash["id"]: sel})

    # Backwards-compatible fields are intact alongside the structured ones.
    assert preview["kind"] == "docx"
    assert isinstance(preview["paragraphs"], list)
    assert all(isinstance(t, str) for t in preview["paragraphs"])
    assert preview["preview_text"] == "\n".join(preview["paragraphs"])
    assert preview["summary"][clash["id"]] == choice

    entries = preview["preview_paragraphs"]
    assert len(entries) == len(preview["paragraphs"])
    for i, entry in enumerate(entries):
        assert entry["index"] == i
        assert entry["final_text"] == preview["paragraphs"][i]
        assert entry["changed"] == (entry["original_text"] != entry["final_text"])
        assert entry["source"] in ALLOWED_SOURCES
        assert entry["change_type"] in ALLOWED_TYPES

    entry = entries[clash["lo"]]
    assert entry["changed"] is True
    assert entry["source"] == source
    assert entry["change_type"] == "resolved_clash"
    assert entry["original_text"] == "\n".join(clash["base"])
    assert marker in entry["final_text"]
    if choice == "ai":
        assert entry["final_text"] == text
    if choice == "manual":
        assert entry["final_text"] == text


def test_docx_preview_flags_auto_merged_and_unchanged(env):
    cid, analysis = _simulate_docx()
    clash = _by_kind(analysis, "clash")
    pc_only = _by_kind(analysis, "pc_only")
    phone_only = _by_kind(analysis, "phone_only")

    preview = conflict_stitcher.preview_merged(cid, {clash["id"]: {"choice": "pc"}})
    entries = preview["preview_paragraphs"]

    pc_entry = entries[pc_only["lo"]]
    assert pc_entry["changed"] is True
    assert pc_entry["source"] == "pc"
    assert pc_entry["change_type"] == "auto_merged"
    assert pc_entry["original_text"] == "\n".join(pc_only["base"])
    assert "(Reviewed and tightened on PC.)" in pc_entry["final_text"]

    phone_entry = entries[phone_only["lo"]]
    assert phone_entry["changed"] is True
    assert phone_entry["source"] == "phone"
    assert phone_entry["change_type"] == "auto_merged"
    assert phone_entry["original_text"] == "\n".join(phone_only["base"])
    assert "board sponsor is Sarah Nguyen" in phone_entry["final_text"]

    unchanged = [e for e in entries if not e["changed"]]
    assert unchanged, "expected some untouched paragraphs"
    for entry in unchanged:
        assert entry["source"] == "unchanged"
        assert entry["change_type"] == "unchanged"
        assert entry["original_text"] == entry["final_text"]

    flagged = [e for e in entries if e["changed"]]
    assert len(flagged) == 3  # 1 resolved clash + 2 auto-merged edits
    assert preview["changed_count"] == 3


def test_docx_preview_endpoint_returns_structured_fields(client):
    cid, analysis = _simulate_docx()
    clash = _by_kind(analysis, "clash")
    r = client.post(f"/api/conflicts/{cid}/preview", json={
        "choices": {clash["id"]: {"choice": "ai", "text": "AI combined preview wording."}},
    })
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["kind"] == "docx"
    assert body["paragraphs"]
    entry = next(e for e in body["preview_paragraphs"] if "AI combined preview wording." in e["final_text"])
    assert entry["changed"] is True
    assert entry["source"] == "ai_combined"
    assert entry["change_type"] == "resolved_clash"
    assert entry["original_text"] == "\n".join(clash["base"])
    # The other side's auto-merged edits are flagged too.
    sources = {(e["source"], e["change_type"]) for e in body["preview_paragraphs"] if e["changed"]}
    assert ("pc", "auto_merged") in sources
    assert ("phone", "auto_merged") in sources


# ------------------------------------------------------------------ xlsx cells
def test_xlsx_preview_flags_clash_and_auto_merged_cells(env):
    res = conflict_stitcher.simulate_phone_edit(WORKBOOK)
    assert res["conflict"]
    cid = res["conflict_id"]
    analysis = conflict_stitcher.analyze(cid)
    clash = _by_kind(analysis, "clash")
    pc_only = _by_kind(analysis, "pc_only")
    phone_only = _by_kind(analysis, "phone_only")

    for choice, source in (("phone", "phone"), ("pc", "pc")):
        preview = conflict_stitcher.preview_merged(cid, {clash["id"]: {"choice": choice}})
        assert preview["kind"] == "xlsx"
        # Legacy diff field kept; structured fields added alongside.
        assert {c["locator"] for c in preview["cells"]} == {
            clash["locator"], pc_only["locator"], phone_only["locator"]}
        assert preview["preview_paragraphs"] == preview["preview_cells"]
        assert preview["changed_count"] == 3

        by_locator = {e["locator"]: e for e in preview["preview_cells"]}
        assert set(by_locator) == set(preview["preview_cells"][i]["locator"] for i in range(len(preview["preview_cells"])))

        clash_entry = by_locator[clash["locator"]]
        assert clash_entry["changed"] is True
        assert clash_entry["source"] == source
        assert clash_entry["change_type"] == "resolved_clash"
        assert clash_entry["original_text"] == clash["base"][0]
        assert clash_entry["final_text"] == clash[choice][0]

        pc_entry = by_locator[pc_only["locator"]]
        assert pc_entry["changed"] is True
        assert pc_entry["source"] == "pc"
        assert pc_entry["change_type"] == "auto_merged"
        assert pc_entry["original_text"] == pc_only["base"][0]
        assert pc_entry["final_text"] == pc_only["pc"][0]

        phone_entry = by_locator[phone_only["locator"]]
        assert phone_entry["changed"] is True
        assert phone_entry["source"] == "phone"
        assert phone_entry["change_type"] == "auto_merged"
        assert phone_entry["original_text"] == phone_only["base"][0]
        assert phone_entry["final_text"] == phone_only["phone"][0]

        for entry in preview["preview_cells"]:
            assert entry["changed"] == (entry["original_text"] != entry["final_text"])
            assert entry["source"] in ALLOWED_SOURCES
            assert entry["change_type"] in ALLOWED_TYPES
            if not entry["changed"]:
                assert entry["source"] == "unchanged"
                assert entry["change_type"] == "unchanged"

        # An untouched formula cell is present and calm.
        formula = by_locator["Project Tracker!F2"]
        assert formula["changed"] is False
        assert formula["source"] == "unchanged"
        assert formula["original_text"] == formula["final_text"] == "=D2-E2"


def test_xlsx_preview_manual_and_ai_sources(env):
    res = conflict_stitcher.simulate_phone_edit(WORKBOOK)
    cid = res["conflict_id"]
    analysis = conflict_stitcher.analyze(cid)
    clash = _by_kind(analysis, "clash")

    preview = conflict_stitcher.preview_merged(
        cid, {clash["id"]: {"choice": "manual", "text": "42"}})
    entry = next(e for e in preview["preview_cells"] if e["locator"] == clash["locator"])
    assert entry["source"] == "manual"
    assert entry["change_type"] == "resolved_clash"
    assert entry["final_text"] == "42"

    preview = conflict_stitcher.preview_merged(
        cid, {clash["id"]: {"choice": "ai", "text": "43"}})
    entry = next(e for e in preview["preview_cells"] if e["locator"] == clash["locator"])
    assert entry["source"] == "ai_combined"
    assert entry["change_type"] == "resolved_clash"
    assert entry["final_text"] == "43"
