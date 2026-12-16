"""PC vs Phone save-conflict detection, preservation, three-way analysis, and stitching.

Flow
----
1. A phone save arrives with the hash of the version it was based on (``base_sha``).
2. If the working file still has that hash → fast-forward (snapshot, then write).
3. Otherwise → conflict: the base, the PC copy and the Phone copy are all written to
   ``_recovery/conflicts/<id>/`` and registered as permanent versions in the vault.
4. ``analyze`` produces a three-way diff, classifying each change as ``pc_only``,
   ``phone_only``, ``same`` (both made identical change) or ``clash`` (overlapping).
5. ``resolve`` applies per-clash choices (pc | phone | ai | manual), snapshots the working
   file (``pre_merge``) and writes the stitched result. PC/Phone copies are never deleted.
"""
from __future__ import annotations

import difflib
import hashlib
import json
from datetime import datetime
from pathlib import Path

from .. import config, database as db
from ..parsers import docx_handler, xlsx_handler
from ..storage.local_onedrive import get_storage
from . import ai_engine, indexer


PHONE_SAVE_EXTENSIONS = {".docx", ".xlsx"}
PHONE_SAVE_REJECT_MESSAGE = (
    "Only .docx and .xlsx files can be modified via phone save; PDFs are read-only."
)


class PhoneSaveValidationError(ValueError):
    """The phone payload is an unsupported type or is not a parseable document."""


def _sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _ext(rel_path: str) -> str:
    return Path(rel_path).suffix.lower()


def validate_phone_save(rel_path: str, phone_bytes: bytes) -> str:
    """Reject non-Word/Excel paths and corrupt payloads before any file is touched."""
    ext = _ext(rel_path)
    if ext not in PHONE_SAVE_EXTENSIONS:
        raise PhoneSaveValidationError(PHONE_SAVE_REJECT_MESSAGE)
    try:
        if ext == ".docx":
            docx_handler.extract(phone_bytes)
        else:
            xlsx_handler.extract(phone_bytes)
    except Exception as exc:
        label = ext.lstrip(".").upper()
        raise PhoneSaveValidationError(f"Phone save is not a valid {label} file: {exc}") from exc
    return ext


# ------------------------------------------------------------- intake
def receive_phone_save(rel_path: str, phone_bytes: bytes, base_sha: str, base_bytes: bytes | None = None) -> dict:
    validate_phone_save(rel_path, phone_bytes)
    st = get_storage()
    current = st.read_bytes(rel_path)
    if _sha(current) == base_sha:
        st.write_bytes(rel_path, phone_bytes, reason="phone save (fast-forward)")
        indexer.index_file(rel_path, force=True)
        db.audit("phone_save_fast_forward", rel_path)
        return {"conflict": False}
    if base_bytes is None:
        v = db.query_one("SELECT * FROM versions WHERE rel_path=? AND sha256=? ORDER BY id DESC",
                         (rel_path, base_sha))
        if not v:
            raise ValueError("Base version for this phone save is unknown; cannot three-way merge.")
        base_bytes = Path(v["snapshot_path"]).read_bytes()
    return create_conflict(rel_path, base_bytes, current, phone_bytes)


def create_conflict(rel_path: str, base: bytes, pc: bytes, phone: bytes) -> dict:
    validate_phone_save(rel_path, phone)
    st = get_storage()
    folder_name = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    sub = f"conflicts/{folder_name}"
    vb = st.snapshot(rel_path, "base", "Common ancestor before PC & Phone edits", data=base, subdir=sub)
    vp = st.snapshot(rel_path, "pc_copy", "PC Copy — untouched", data=pc, subdir=sub)
    vf = st.snapshot(rel_path, "phone_copy", "Phone Copy — untouched", data=phone, subdir=sub)
    cid = db.execute(
        "INSERT INTO conflicts(rel_path, base_path, pc_path, phone_path, status, detail, created_at) "
        "VALUES (?,?,?,?, 'open', ?, ?)",
        (rel_path, vb["path"], vp["path"], vf["path"],
         json.dumps({"base_version": vb["id"], "pc_version": vp["id"], "phone_version": vf["id"]}),
         db.now_iso())).lastrowid
    db.audit("conflict_detected", rel_path, {"conflict_id": cid})
    return {"conflict": True, "conflict_id": cid}


# ------------------------------------------------------------- analysis
def _hunks(base: list[str], other: list[str]) -> list[tuple[int, int, list[str]]]:
    sm = difflib.SequenceMatcher(None, base, other, autojunk=False)
    return [(i1, i2, other[j1:j2]) for op, i1, i2, j1, j2 in sm.get_opcodes() if op != "equal"]


def _overlap(a, b) -> bool:
    (a1, a2, _), (b1, b2, _) = a, b
    if a1 == a2 or b1 == b2:  # insertions: touching counts as a clash (conservative)
        return max(a1, b1) <= min(a2, b2)
    return a1 < b2 and b1 < a2


def _apply_range(base: list[str], lo: int, hi: int, hunks) -> list[str]:
    out, pos = [], lo
    for i1, i2, repl in sorted(hunks, key=lambda h: (h[0], h[1])):
        out.extend(base[pos:i1])
        out.extend(repl)
        pos = i2
    out.extend(base[pos:hi])
    return out


def three_way_lines(base: list[str], pc: list[str], phone: list[str]) -> list[dict]:
    """Return ordered change records over the base sequence."""
    tagged = [(h, "pc") for h in _hunks(base, pc)] + [(h, "phone") for h in _hunks(base, phone)]
    tagged.sort(key=lambda t: (t[0][0], t[0][1]))
    clusters: list[list] = []
    for item in tagged:
        if clusters and any(_overlap(item[0], other[0]) for other in clusters[-1]):
            clusters[-1].append(item)
        else:
            clusters.append([item])
    changes = []
    for n, cl in enumerate(clusters):
        lo = min(h[0] for h, _ in cl)
        hi = max(h[1] for h, _ in cl)
        sides = {s for _, s in cl}
        pc_h = [h for h, s in cl if s == "pc"]
        ph_h = [h for h, s in cl if s == "phone"]
        pc_lines = _apply_range(base, lo, hi, pc_h)
        ph_lines = _apply_range(base, lo, hi, ph_h)
        if sides == {"pc"}:
            kind = "pc_only"
        elif sides == {"phone"}:
            kind = "phone_only"
        elif pc_lines == ph_lines:
            kind = "same"
        else:
            kind = "clash"
        changes.append({"id": f"c{n}", "kind": kind, "lo": lo, "hi": hi, "base": base[lo:hi],
                        "pc": pc_lines, "phone": ph_lines})
    return changes


def three_way_cells(base: dict, pc: dict, phone: dict) -> list[dict]:
    changes = []
    keys = sorted(set(base) | set(pc) | set(phone), key=xlsx_handler._sort_key)
    n = 0
    for k in keys:
        b, p, f = base.get(k, ""), pc.get(k, ""), phone.get(k, "")
        if p == b and f == b:
            continue
        if p != b and f == b:
            kind = "pc_only"
        elif f != b and p == b:
            kind = "phone_only"
        elif p == f:
            kind = "same"
        else:
            kind = "clash"
        changes.append({"id": f"c{n}", "kind": kind, "locator": k, "base": [b], "pc": [p], "phone": [f]})
        n += 1
    return changes


def _load_conflict(cid: int) -> dict:
    c = db.query_one("SELECT * FROM conflicts WHERE id=?", (cid,))
    if not c:
        raise KeyError("conflict not found")
    return c


def analyze(cid: int) -> dict:
    c = _load_conflict(cid)
    base, pc, phone = (Path(c[k]).read_bytes() for k in ("base_path", "pc_path", "phone_path"))
    ext = _ext(c["rel_path"])
    if ext == ".docx":
        changes = three_way_lines(*(docx_handler.paragraph_texts(x) for x in (base, pc, phone)))
        for ch in changes:
            ch["locator"] = f"¶ {ch['lo'] + 1}" + (f"–{ch['hi']}" if ch["hi"] - ch["lo"] > 1 else "")
    elif ext == ".xlsx":
        changes = three_way_cells(*(xlsx_handler.cell_map(x) for x in (base, pc, phone)))
    else:
        raise ValueError("Only .docx and .xlsx can be stitched")
    detail = json.loads(c["detail"] or "{}")
    counts = {k: sum(1 for ch in changes if ch["kind"] == k) for k in ("pc_only", "phone_only", "same", "clash")}
    return {"conflict": c, "ext": ext, "changes": changes, "counts": counts, "versions": detail}


def ai_stitch_change(cid: int, change_id: str, intent: str) -> dict:
    a = analyze(cid)
    ch = next((x for x in a["changes"] if x["id"] == change_id), None)
    if not ch:
        raise KeyError("change not found")
    unit = "spreadsheet cell value" if a["ext"] == ".xlsx" else "paragraph(s)"
    res = ai_engine.stitch("\n".join(ch["base"]), "\n".join(ch["pc"]), "\n".join(ch["phone"]), intent, unit)
    db.audit("ai_stitch_suggested", a["conflict"]["rel_path"], {"conflict_id": cid, "change": change_id})
    return {"change_id": change_id, "merged_text": res.merged_text, "explanation": res.explanation}


def _build_merged_detailed(cid: int, choices: dict[str, dict]):
    """Like ``build_merged`` but also returns the analysis with each change's
    applied ``result`` lines and ``_choice`` recorded, for preview attribution."""
    a = analyze(cid)
    c = a["conflict"]
    base = Path(c["base_path"]).read_bytes()
    summary = {}
    for ch in a["changes"]:
        if ch["kind"] in ("pc_only", "same"):
            default = "pc"
        elif ch["kind"] == "phone_only":
            default = "phone"
        else:
            default = None
        sel = choices.get(ch["id"], {}) or {}
        choice = sel.get("choice") or default
        if choice is None:
            raise ValueError(f"Clash {ch['id']} ({ch['locator']}) needs a decision")
        if choice in ("ai", "manual"):
            text = sel.get("text")
            if text is None:
                raise ValueError(f"Change {ch['id']} needs text for '{choice}'")
            lines = [text] if a["ext"] == ".xlsx" else [ln for ln in text.split("\n")]
        else:
            lines = ch[choice] if choice in ("pc", "phone", "base") else ch["pc"]
        ch["result"] = lines
        ch["_choice"] = choice
        summary[ch["id"]] = choice
    if a["ext"] == ".docx":
        base_lines = docx_handler.paragraph_texts(base)
        out, pos = [], 0
        for ch in sorted(a["changes"], key=lambda x: x["lo"]):
            out.extend(base_lines[pos:ch["lo"]])
            out.extend(ch["result"])
            pos = ch["hi"]
        out.extend(base_lines[pos:])
        merged = docx_handler.set_paragraphs(base, out)
    else:
        edits = [{"locator": ch["locator"], "new_text": ch["result"][0] if ch["result"] else ""}
                 for ch in a["changes"]]
        merged = xlsx_handler.apply_edits(base, edits)
    return merged, summary, a, base


def build_merged(cid: int, choices: dict[str, dict]) -> tuple[bytes, dict]:
    """choices: {change_id: {'choice': 'pc'|'phone'|'ai'|'manual'|'base', 'text': str}}.
    Non-overlapping changes are taken automatically from whichever side made them."""
    merged, summary, _a, _base = _build_merged_detailed(cid, choices)
    return merged, summary


_SOURCE_FOR_CHOICE = {"pc": "pc", "phone": "phone", "ai": "ai_combined", "manual": "manual"}


def _preview_entry(index: int, original: str, final: str, choice, kind: str,
                   locator: str | None = None) -> dict:
    changed = original != final
    if not changed:
        source, change_type = "unchanged", "unchanged"
    else:
        source = _SOURCE_FOR_CHOICE.get(str(choice or ""), "unchanged")
        change_type = "resolved_clash" if kind == "clash" else "auto_merged"
        if source == "unchanged":
            change_type = "unchanged"
    entry = {"index": index, "original_text": original, "final_text": final,
             "changed": changed, "source": source, "change_type": change_type}
    if locator is not None:
        entry["locator"] = locator
    return entry


def _docx_preview_paragraphs(changes: list[dict], base_lines: list[str],
                             final_texts: list[str]) -> list[dict]:
    """Align final paragraphs with their originals, attributing each change
    segment to its applied choice (clashes) or auto-merged side."""
    entries: list[dict] = []
    pos = 0
    for ch in sorted(changes, key=lambda x: x["lo"]):
        for text in base_lines[pos:ch["lo"]]:
            entries.append(_preview_entry(len(entries), text, text, None, "unchanged"))
        base_slice = base_lines[ch["lo"]:ch["hi"]]
        result = ch.get("result") or []
        if result:
            if len(result) >= len(base_slice):
                for i, final in enumerate(result):
                    original = base_slice[i] if i < len(base_slice) else ""
                    entries.append(_preview_entry(
                        len(entries), original, final, ch.get("_choice"), ch["kind"]))
            else:  # fewer final paragraphs: fold deleted tail into the last original
                for i, final in enumerate(result):
                    original = base_slice[i] if i < len(result) - 1 else "\n".join(base_slice[i:])
                    entries.append(_preview_entry(
                        len(entries), original, final, ch.get("_choice"), ch["kind"]))
        pos = ch["hi"]
    for text in base_lines[pos:]:
        entries.append(_preview_entry(len(entries), text, text, None, "unchanged"))
    if len(entries) != len(final_texts):
        # Defensive re-alignment to the paragraphs actually in the merged file.
        aligned = []
        for i, final in enumerate(final_texts):
            if i < len(entries):
                entry = dict(entries[i])
                entry["index"] = i
                entry["final_text"] = final
                entry["changed"] = entry["original_text"] != final
                if not entry["changed"]:
                    entry["source"] = "unchanged"
                    entry["change_type"] = "unchanged"
                aligned.append(entry)
            else:
                original = base_lines[i] if i < len(base_lines) else ""
                aligned.append(_preview_entry(i, original, final, None, "unchanged"))
        entries = aligned
    return entries


def _xlsx_preview_cells(changes: list[dict], base_map: dict, merged_map: dict) -> list[dict]:
    by_locator = {ch["locator"]: ch for ch in changes}
    keys = sorted(set(base_map) | set(merged_map), key=xlsx_handler._sort_key)
    entries = []
    for n, locator in enumerate(keys):
        ch = by_locator.get(locator)
        choice = ch.get("_choice") if ch else None
        kind = ch["kind"] if ch else "unchanged"
        entries.append(_preview_entry(
            n, base_map.get(locator, ""), merged_map.get(locator, ""), choice, kind,
            locator=locator))
    return entries


def preview_merged(cid: int, choices: dict) -> dict:
    """Structured preview: legacy fields stay intact, new ``preview_*`` fields
    add per-paragraph/cell ``original_text``/``final_text``/``changed``/
    ``source``/``change_type`` attribution for every resolved clash and every
    auto-merged edit."""
    merged, summary, analysis, base = _build_merged_detailed(cid, choices)
    if analysis["ext"] == ".docx":
        texts = docx_handler.paragraph_texts(merged)
        preview_paragraphs = _docx_preview_paragraphs(
            analysis["changes"], docx_handler.paragraph_texts(base), texts)
        return {"kind": "docx", "paragraphs": texts, "preview_text": "\n".join(texts),
                "preview_paragraphs": preview_paragraphs,
                "changed_count": sum(1 for e in preview_paragraphs if e["changed"]),
                "summary": summary}
    base_map = xlsx_handler.cell_map(base)
    merged_map = xlsx_handler.cell_map(merged)
    preview_cells = _xlsx_preview_cells(analysis["changes"], base_map, merged_map)
    return {"kind": "xlsx", "cells": xlsx_handler.diff_maps(base_map, merged_map),
            "preview_text": "\n".join(
                f"{e['locator']}: {e['final_text']}" for e in preview_cells if e["changed"]),
            "preview_cells": preview_cells, "preview_paragraphs": preview_cells,
            "changed_count": sum(1 for e in preview_cells if e["changed"]),
            "summary": summary}


def resolve(cid: int, choices: dict | None = None, mode: str = "stitch") -> dict:
    c = _load_conflict(cid)
    if c["status"] != "open":
        raise ValueError("Conflict already resolved")
    st = get_storage()
    if mode == "keep_pc":
        merged, summary = Path(c["pc_path"]).read_bytes(), {"all": "pc"}
    elif mode == "keep_phone":
        merged, summary = Path(c["phone_path"]).read_bytes(), {"all": "phone"}
    else:
        merged, summary = build_merged(cid, choices or {})
    snap = st.write_bytes(c["rel_path"], merged, reason=f"conflict #{cid} resolution ({mode})", kind="pre_merge")
    db.execute("UPDATE conflicts SET status='resolved', resolution=?, resolved_at=? WHERE id=?",
               (json.dumps({"mode": mode, "choices": summary, "pre_merge_snapshot": snap.get("id")}),
                db.now_iso(), cid))
    indexer.index_file(c["rel_path"], force=True)
    indexer.mark_edited(c["rel_path"])
    db.audit("conflict_resolved", c["rel_path"], {"conflict_id": cid, "mode": mode, "choices": summary})
    return {"ok": True, "pre_merge_snapshot": snap, "pc_copy": c["pc_path"], "phone_copy": c["phone_path"]}


# ------------------------------------------------------------- demo
def simulate_phone_edit(rel_path: str) -> dict:
    """Demo: create a realistic PC-vs-Phone conflict with clashing AND non-overlapping changes."""
    st = get_storage()
    base = st.read_bytes(rel_path)
    ext = _ext(rel_path)
    if ext == ".docx":
        texts = docx_handler.paragraph_texts(base)
        body = [i for i, t in enumerate(texts) if len(t) > 60]
        if len(body) < 3:
            raise ValueError("Document needs at least 3 body paragraphs for the demo")
        a, b, c = body[0], body[len(body) // 2], body[-1]
        pc_edits = [
            {"locator": f"p:{a}", "new_text": texts[a] + " Timeline confirmed with the CFO for a Q1 2027 start."},
            {"locator": f"p:{b}", "new_text": texts[b] + " (Reviewed and tightened on PC.)"},
        ]
        phone_edits = [
            {"locator": f"p:{a}", "new_text": texts[a] + " Client asked on today's call to bring kickoff "
                                                          "forward to mid-February 2027."},
            {"locator": f"p:{c}", "new_text": texts[c] + " Note from site visit: board sponsor is Sarah Nguyen."},
        ]
        pc = docx_handler.apply_edits(base, pc_edits)
        phone = docx_handler.apply_edits(base, phone_edits)
    elif ext == ".xlsx":
        cm = xlsx_handler.cell_map(base)
        nums = [k for k, v in cm.items()
                if v.replace(".", "", 1).isdigit() and xlsx_handler.parse_ref(k)[2] > 1]
        if len(nums) < 3:
            raise ValueError("Workbook needs at least 3 numeric cells for the demo")
        a, b, c = nums[0], nums[len(nums) // 2], nums[-1]

        def bump(k, d):
            v = float(cm[k]) + d
            return str(int(v)) if v.is_integer() else str(round(v, 2))
        pc = xlsx_handler.apply_edits(base, [{"locator": a, "new_text": bump(a, 5)},
                                             {"locator": b, "new_text": bump(b, 1)}])
        phone = xlsx_handler.apply_edits(base, [{"locator": a, "new_text": bump(a, 12)},
                                                {"locator": c, "new_text": bump(c, 2)}])
    else:
        raise ValueError("PDFs are read-only")
    # PC save happens locally first (with a snapshot), then the phone save arrives based on the old version.
    st.write_bytes(rel_path, pc, reason="PC save (demo)")
    indexer.index_file(rel_path, force=True)
    result = receive_phone_save(rel_path, phone, _sha(base), base_bytes=base)
    db.audit("simulate_phone_edit", rel_path, result)
    return result


def list_conflicts() -> list[dict]:
    return db.query("SELECT * FROM conflicts ORDER BY id DESC")
