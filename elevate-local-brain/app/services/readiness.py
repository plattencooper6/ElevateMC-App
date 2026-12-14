"""AI Readiness assessments: schema, guided walkthrough data, scoring and export.

All assessment content stays in the local SQLite database. The readiness schema is a
read-only resource bundled with the app; it is never written to the client workspace.
"""
from __future__ import annotations

import io
import json
import re
from pathlib import Path

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

from .. import config, database as db

STAGE_IDS = ("pilot", "build_at_scale", "wider_rollout")
ASSESSMENT_STATUSES = ("draft", "in_progress", "complete")
DEVELOPMENT_STATUSES = ("not_started", "in_progress", "complete", "na")
PRIORITY_ORDER = {"High": 0, "Medium": 1, "Low": 2}

STAGE_LABELS = {
    "pilot": "Pilot",
    "build_at_scale": "Build at Scale",
    "wider_rollout": "Wider Roll-out",
}
ASSESSMENT_STATUS_LABELS = {
    "draft": "Draft",
    "in_progress": "In progress",
    "complete": "Complete",
}
DEVELOPMENT_STATUS_LABELS = {
    "not_started": "Not Started",
    "in_progress": "In Progress",
    "complete": "Complete",
    "na": "N/A",
}

_schema_cache: dict | None = None


# ------------------------------------------------------------------ schema
def schema_path() -> Path:
    """Resolve the bundled readiness schema in source and PyInstaller builds."""
    return config.resource_path("data/readiness_schema.json")


def load_schema(force: bool = False) -> dict:
    """Load and cache the read-only AI Readiness Decision Register schema."""
    global _schema_cache
    if _schema_cache is None or force:
        path = schema_path()
        with open(path, "r", encoding="utf-8") as fh:
            _schema_cache = json.load(fh)
    return _schema_cache


def _catalog() -> dict:
    """Index the schema by id and add level/foundation context for the UI and gaps."""
    schema = load_schema()
    readiness: dict[str, dict] = {}
    levels: list[dict] = []
    for level in schema.get("readiness_levels") or []:
        enriched_level = {
            "id": level["id"],
            "name": level.get("name") or level.get("short_name") or f"Level {level['id']}",
            "short_name": level.get("short_name") or level.get("name") or f"Level {level['id']}",
            "heading": level.get("heading") or "",
            "description": level.get("description") or "",
            "questions": [],
        }
        for question in level.get("questions") or []:
            item = dict(question)
            item.update({
                "level_id": level["id"],
                "level_name": enriched_level["name"],
                "level_short_name": enriched_level["short_name"],
            })
            readiness[item["id"]] = item
            enriched_level["questions"].append(item)
        levels.append(enriched_level)
    development: dict[str, dict] = {}
    foundations: list[dict] = []
    for foundation in schema.get("development_foundations") or []:
        enriched_foundation = {
            "id": foundation["id"],
            "name": foundation.get("name") or foundation["id"],
            "heading": foundation.get("heading") or foundation["id"],
            "questions": [],
        }
        for question in foundation.get("questions") or []:
            item = dict(question)
            item.update({
                "foundation_id": foundation["id"],
                "foundation_name": enriched_foundation["name"],
            })
            development[item["id"]] = item
            enriched_foundation["questions"].append(item)
        foundations.append(enriched_foundation)
    return {"readiness": readiness, "levels": levels,
            "development": development, "foundations": foundations}


def readiness_question(question_id: str) -> dict | None:
    return _catalog()["readiness"].get(str(question_id))


def development_question(question_id: str) -> dict | None:
    return _catalog()["development"].get(str(question_id))


def normalize_stage(stage: str | None) -> str:
    value = str(stage or "pilot").strip().lower().replace("-", "_").replace(" ", "_")
    aliases = {"build_at_scale": "build_at_scale", "build_at_scale_": "build_at_scale",
               "wider_rollout": "wider_rollout", "wider_roll_out": "wider_rollout"}
    value = aliases.get(value, value)
    if value not in STAGE_IDS:
        raise ValueError("Choose Pilot, Build at Scale or Wider Roll-out.")
    return value


def minimum_score(question: dict, stage: str) -> int | None:
    """Minimum score for one stage. Question 1.5 deliberately has no Pilot minimum."""
    return (question.get("minimum_scores") or {}).get(stage)


def threshold_state(question: dict, score: int | None, stage: str) -> str:
    """Return pass | fail | not_required for the selected stage."""
    minimum = minimum_score(question, stage)
    if minimum is None:
        return "not_required"
    if score is None or int(score) < int(minimum):
        return "fail"
    return "pass"


# ------------------------------------------------------------------ CRUD
def _assessment_row(assessment_id: int) -> dict:
    row = db.query_one("SELECT * FROM readiness_assessments WHERE id=?", (int(assessment_id),))
    if not row:
        raise KeyError("Assessment not found")
    return row


def _response_maps(assessment_id: int) -> tuple[dict, dict]:
    readiness = {
        r["question_id"]: {"score": r["score"], "notes": r["notes"] or ""}
        for r in db.query(
            "SELECT question_id, score, notes FROM readiness_responses WHERE assessment_id=?",
            (int(assessment_id),),
        )
    }
    development = {
        r["question_id"]: {
            "status": r["status"],
            "response_text": r["response_text"] or "",
            "owner": r["owner"] or "",
        }
        for r in db.query(
            "SELECT question_id, status, response_text, owner FROM development_responses "
            "WHERE assessment_id=?",
            (int(assessment_id),),
        )
    }
    return readiness, development


def list_assessments() -> list[dict]:
    schema = load_schema()
    readiness_total = len(schema.get("readiness_questions") or [])
    development_total = len(schema.get("development_questions") or [])
    rows = db.query(
        "SELECT a.*, "
        "(SELECT COUNT(*) FROM readiness_responses r "
        " WHERE r.assessment_id=a.id AND r.score IS NOT NULL) AS readiness_answered, "
        "(SELECT COUNT(*) FROM development_responses d "
        " WHERE d.assessment_id=a.id AND d.status IN ('complete','na')) AS development_done "
        "FROM readiness_assessments a "
        "ORDER BY a.updated_at DESC, a.id DESC"
    )
    for row in rows:
        row["stage_label"] = STAGE_LABELS.get(row["target_stage"], "Pilot")
        row["status_label"] = ASSESSMENT_STATUS_LABELS.get(row["status"], "Draft")
        row["readiness_total"] = readiness_total
        row["development_total"] = development_total
        row["readiness_percent"] = round((row["readiness_answered"] / readiness_total) * 100) \
            if readiness_total else 0
        row["development_percent"] = round((row["development_done"] / development_total) * 100) \
            if development_total else 0
    return rows


def create_assessment(data: dict | None = None) -> dict:
    data = data or {}
    stage = normalize_stage(data.get("target_stage"))
    status = str(data.get("status") or "draft")
    if status not in ASSESSMENT_STATUSES:
        raise ValueError("Assessment status must be draft, in progress or complete.")
    now = db.now_iso()
    cur = db.execute(
        "INSERT INTO readiness_assessments"
        "(client_name, project_name, target_stage, consultant_name, created_at, updated_at, status) "
        "VALUES (?,?,?,?,?,?,?)",
        (
            str(data.get("client_name") or "").strip(),
            str(data.get("project_name") or "").strip(),
            stage,
            str(data.get("consultant_name") or "").strip(),
            now, now, status,
        ),
    )
    return get_assessment(int(cur.lastrowid))


def update_assessment(assessment_id: int, fields: dict) -> dict:
    _assessment_row(assessment_id)
    allowed = ("client_name", "project_name", "target_stage", "consultant_name", "status")
    updates: dict = {}
    for key in allowed:
        if key in fields and fields[key] is not None:
            updates[key] = fields[key]
    if "target_stage" in updates:
        updates["target_stage"] = normalize_stage(updates["target_stage"])
    if "status" in updates:
        status = str(updates["status"]).strip().lower().replace(" ", "_")
        if status not in ASSESSMENT_STATUSES:
            raise ValueError("Assessment status must be draft, in progress or complete.")
        updates["status"] = status
    for key in ("client_name", "project_name", "consultant_name"):
        if key in updates:
            updates[key] = str(updates[key]).strip()
    if updates:
        sets = ", ".join(f"{key}=?" for key in updates)
        db.execute(
            f"UPDATE readiness_assessments SET {sets}, updated_at=? WHERE id=?",
            (*updates.values(), db.now_iso(), int(assessment_id)),
        )
    return get_assessment(assessment_id)


def duplicate_assessment(assessment_id: int) -> dict:
    source = _assessment_row(assessment_id)
    now = db.now_iso()
    project = (source["project_name"] or "Untitled assessment").strip()
    cur = db.execute(
        "INSERT INTO readiness_assessments"
        "(client_name, project_name, target_stage, consultant_name, created_at, updated_at, status) "
        "VALUES (?,?,?,?,?,?, 'draft')",
        (source["client_name"], f"{project} (Copy)", source["target_stage"],
         source["consultant_name"], now, now),
    )
    new_id = int(cur.lastrowid)
    db.execute(
        "INSERT INTO readiness_responses(assessment_id, question_id, score, notes) "
        "SELECT ?, question_id, score, notes FROM readiness_responses WHERE assessment_id=?",
        (new_id, int(assessment_id)),
    )
    db.execute(
        "INSERT INTO development_responses"
        "(assessment_id, question_id, status, response_text, owner) "
        "SELECT ?, question_id, status, response_text, owner FROM development_responses "
        "WHERE assessment_id=?",
        (new_id, int(assessment_id)),
    )
    return get_assessment(new_id)


def delete_assessment(assessment_id: int) -> None:
    _assessment_row(assessment_id)
    db.execute("DELETE FROM readiness_responses WHERE assessment_id=?", (int(assessment_id),))
    db.execute("DELETE FROM development_responses WHERE assessment_id=?", (int(assessment_id),))
    db.execute("DELETE FROM readiness_assessments WHERE id=?", (int(assessment_id),))


def _touch(assessment_id: int, status_if_draft: bool = True) -> None:
    if status_if_draft:
        db.execute(
            "UPDATE readiness_assessments "
            "SET updated_at=?, status=CASE WHEN status='draft' THEN 'in_progress' ELSE status END "
            "WHERE id=?",
            (db.now_iso(), int(assessment_id)),
        )
    else:
        db.execute("UPDATE readiness_assessments SET updated_at=? WHERE id=?",
                   (db.now_iso(), int(assessment_id)))


def save_readiness_response(assessment_id: int, question_id: str, fields: dict) -> dict:
    _assessment_row(assessment_id)
    question = readiness_question(question_id)
    if question is None:
        raise ValueError("Unknown readiness question")
    existing = db.query_one(
        "SELECT score, notes FROM readiness_responses WHERE assessment_id=? AND question_id=?",
        (int(assessment_id), str(question_id)),
    ) or {"score": None, "notes": ""}
    score = fields.get("score", existing["score"]) if "score" in fields else existing["score"]
    notes = fields.get("notes", existing["notes"]) if "notes" in fields else existing["notes"]
    if score is not None:
        if isinstance(score, bool) or not isinstance(score, int) or not 1 <= score <= 5:
            raise ValueError("Readiness score must be 1–5 or left blank.")
    notes = str(notes or "")
    db.execute(
        "INSERT INTO readiness_responses(assessment_id, question_id, score, notes) "
        "VALUES (?,?,?,?) ON CONFLICT(assessment_id, question_id) "
        "DO UPDATE SET score=excluded.score, notes=excluded.notes",
        (int(assessment_id), str(question_id), score, notes),
    )
    _touch(assessment_id)
    response = {"question_id": str(question_id), "score": score, "notes": notes}
    return {"response": response, "summary": get_summary(assessment_id)}


def save_development_response(assessment_id: int, question_id: str, fields: dict) -> dict:
    _assessment_row(assessment_id)
    question = development_question(question_id)
    if question is None:
        raise ValueError("Unknown development question")
    existing = db.query_one(
        "SELECT status, response_text, owner FROM development_responses "
        "WHERE assessment_id=? AND question_id=?",
        (int(assessment_id), str(question_id)),
    ) or {"status": "not_started", "response_text": "", "owner": ""}
    status = fields.get("status", existing["status"]) if "status" in fields else existing["status"]
    status = str(status or "not_started").strip().lower().replace(" ", "_")
    if status not in DEVELOPMENT_STATUSES:
        raise ValueError("Development status must be Not Started, In Progress, Complete or N/A.")
    response_text = fields.get("response_text", existing["response_text"]) \
        if "response_text" in fields else existing["response_text"]
    owner = fields.get("owner", existing["owner"]) if "owner" in fields else existing["owner"]
    response_text, owner = str(response_text or ""), str(owner or "")
    db.execute(
        "INSERT INTO development_responses"
        "(assessment_id, question_id, status, response_text, owner) VALUES (?,?,?,?,?) "
        "ON CONFLICT(assessment_id, question_id) DO UPDATE SET "
        "status=excluded.status, response_text=excluded.response_text, owner=excluded.owner",
        (int(assessment_id), str(question_id), status, response_text, owner),
    )
    _touch(assessment_id)
    response = {"question_id": str(question_id), "status": status,
                "response_text": response_text, "owner": owner}
    return {"response": response, "summary": get_summary(assessment_id)}


# ------------------------------------------------------------------ scoring / gaps
def _readiness_action(question: dict, score: int | None, minimum: int | None,
                      category: int) -> dict:
    return {
        "category": category,
        "type": "readiness",
        "priority": question.get("pre_pilot_priority") or "Low",
        "question_id": question["id"],
        "title": question.get("question") or "",
        "level_id": question.get("level_id"),
        "level_name": question.get("level_name"),
        "foundation_id": None,
        "foundation_name": None,
        "score": score,
        "minimum": minimum,
        "status": "not_answered" if score is None else "below_minimum",
        "detail": "",
    }


def summarize(assessment: dict, readiness: dict | None = None,
              development: dict | None = None) -> dict:
    """Calculate stage thresholds, level averages, verdict and prioritised actions."""
    readiness = readiness or {}
    development = development or {}
    schema = load_schema()
    catalog = _catalog()
    stage = normalize_stage(assessment.get("target_stage"))
    stage_label = STAGE_LABELS[stage]

    levels_out: list[dict] = []
    actions_critical: list[dict] = []
    actions_readiness: list[dict] = []
    total_answered = total_required = total_passed = 0

    for level in catalog["levels"]:
        scores: list[int] = []
        answered = required = passed = 0
        for question in level["questions"]:
            score = (readiness.get(question["id"]) or {}).get("score")
            minimum = minimum_score(question, stage)
            if score is not None:
                answered += 1
                scores.append(int(score))
            if minimum is not None:
                required += 1
                if score is not None and int(score) >= int(minimum):
                    passed += 1
                else:
                    category = 1 if question.get("pre_pilot_priority") == "High" else 2
                    action = _readiness_action(question, score, minimum, category)
                    if score is None:
                        action["detail"] = f"Not answered — {stage_label} minimum is {minimum}."
                    else:
                        action["detail"] = f"Scored {score} — {stage_label} minimum is {minimum}."
                    (actions_critical if category == 1 else actions_readiness).append(action)
        total_answered += answered
        total_required += required
        total_passed += passed
        average = round(sum(scores) / len(scores), 2) if scores else 0.0
        levels_out.append({
            "id": level["id"],
            "name": level["name"],
            "short_name": level["short_name"],
            "heading": level["heading"],
            "description": level["description"],
            "answered": answered,
            "total": len(level["questions"]),
            "required": required,
            "passed": passed,
            "failed": required - passed,
            "average": average,
            "average_percent": round(average / 5 * 100) if scores else 0,
            "answer_percent": round(answered / len(level["questions"]) * 100)
            if level["questions"] else 0,
        })

    dev_counts = {status: 0 for status in DEVELOPMENT_STATUSES}
    required_total = required_complete = required_na = 0
    actions_development: list[dict] = []
    for foundation in catalog["foundations"]:
        for question in foundation["questions"]:
            stored = development.get(question["id"]) or {}
            status = stored.get("status") or "not_started"
            if status not in DEVELOPMENT_STATUSES:
                status = "not_started"
            dev_counts[status] += 1
            if question.get("required_before_pilot") == "Yes":
                required_total += 1
                if status == "complete":
                    required_complete += 1
                elif status == "na":
                    required_na += 1
                else:
                    actions_development.append({
                        "category": 3,
                        "type": "development",
                        "priority": "Required before pilot",
                        "question_id": question["id"],
                        "title": question.get("question") or "",
                        "level_id": None,
                        "level_name": None,
                        "foundation_id": foundation["id"],
                        "foundation_name": foundation["name"],
                        "score": None,
                        "minimum": None,
                        "status": status,
                        "owner": stored.get("owner") or "",
                        "detail": f"Required before pilot — currently "
                                  f"{DEVELOPMENT_STATUS_LABELS[status]}.",
                    })

    def sort_actions(items: list[dict]) -> list[dict]:
        return sorted(items, key=lambda a: (
            PRIORITY_ORDER.get(a.get("priority"), 9),
            a.get("level_id") or "",
            a.get("foundation_id") or "",
            a.get("question_id") or "",
        ))

    actions_critical = sort_actions(actions_critical)
    actions_readiness = sort_actions(actions_readiness)
    actions_development = sort_actions(actions_development)
    actions = actions_critical + actions_readiness + actions_development

    if actions_critical or actions_development:
        verdict = "not_ready"
        verdict_label = "Not Ready"
        verdict_reason = ("High-priority readiness gaps or mandatory pre-pilot development items "
                          "still need to be closed before this stage.")
    elif actions_readiness:
        verdict = "gaps_to_close"
        verdict_label = "Gaps to Close"
        verdict_reason = ("Mandatory must-haves are covered, but some readiness questions remain "
                          "below the chosen stage minimum.")
    else:
        verdict = "ready"
        verdict_label = "Ready"
        verdict_reason = "All stage minimums and mandatory pre-pilot development items are covered."

    development_total = sum(dev_counts.values())
    development_done = dev_counts["complete"] + dev_counts["na"]

    return {
        "stage": stage,
        "stage_label": stage_label,
        "assessment_status": assessment.get("status") or "draft",
        "updated_at": assessment.get("updated_at"),
        "verdict": verdict,
        "verdict_label": verdict_label,
        "verdict_reason": verdict_reason,
        "readiness": {
            "answered": total_answered,
            "total": len(schema.get("readiness_questions") or []),
            "required": total_required,
            "passed": total_passed,
            "failed": total_required - total_passed,
            "high_priority_gaps": len(actions_critical),
            "answer_percent": round(total_answered / len(schema.get("readiness_questions") or []) * 100)
            if schema.get("readiness_questions") else 0,
        },
        "levels": levels_out,
        "development": {
            "total": development_total,
            "complete": dev_counts["complete"],
            "in_progress": dev_counts["in_progress"],
            "not_started": dev_counts["not_started"],
            "na": dev_counts["na"],
            "done": development_done,
            "progress_percent": round(development_done / development_total * 100)
            if development_total else 0,
            "required_total": required_total,
            "required_complete": required_complete,
            "required_na": required_na,
            "required_incomplete": len(actions_development),
        },
        "actions": actions,
        "action_groups": {
            "critical": actions_critical,
            "readiness": actions_readiness,
            "development": actions_development,
        },
        "counts": {
            "actions": len(actions),
            "critical": len(actions_critical),
            "readiness": len(actions_readiness),
            "development": len(actions_development),
        },
    }


def get_assessment(assessment_id: int) -> dict:
    assessment = _assessment_row(assessment_id)
    readiness, development = _response_maps(assessment_id)
    summary = summarize(assessment, readiness, development)
    assessment = dict(assessment)
    assessment["stage_label"] = STAGE_LABELS.get(assessment["target_stage"], "Pilot")
    assessment["status_label"] = ASSESSMENT_STATUS_LABELS.get(assessment["status"], "Draft")
    return {
        "assessment": assessment,
        "readiness_responses": readiness,
        "development_responses": development,
        "summary": summary,
    }


def get_summary(assessment_id: int) -> dict:
    assessment = _assessment_row(assessment_id)
    readiness, development = _response_maps(assessment_id)
    return summarize(assessment, readiness, development)


# ------------------------------------------------------------------ export
_INK = "FF1F1F1F"
_HEADER_FILL = PatternFill("solid", fgColor="FF2E2E2E")
_BRAND_FILL = PatternFill("solid", fgColor="FFF28522")
_LEVEL_FILL = PatternFill("solid", fgColor="FFFDF0E3")
_PASS_FILL = PatternFill("solid", fgColor="FFEAF5ED")
_FAIL_FILL = PatternFill("solid", fgColor="FFFDEBEA")
_NA_FILL = PatternFill("solid", fgColor="FFF3F3F3")
_THIN = Side(style="thin", color="FFD9D9D9")
_BORDER = Border(left=_THIN, right=_THIN, top=_THIN, bottom=_THIN)
_WRAP = Alignment(wrap_text=True, vertical="top")
_CENTER = Alignment(horizontal="center", vertical="center", wrap_text=True)


def _title(ws, text: str, columns: int) -> None:
    ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=columns)
    cell = ws.cell(row=1, column=1, value=text)
    cell.fill = _HEADER_FILL
    cell.font = Font(name="Segoe UI", size=16, bold=True, color="FFFFFFFF")
    cell.alignment = Alignment(vertical="center")
    ws.row_dimensions[1].height = 28


def _subtitle(ws, text: str, row: int, columns: int) -> None:
    ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=columns)
    cell = ws.cell(row=row, column=1, value=text)
    cell.font = Font(name="Segoe UI", size=10, color="FF595959")
    cell.alignment = Alignment(wrap_text=True, vertical="top")


def _headers(ws, row: int, labels: list[str]) -> None:
    for index, label in enumerate(labels, start=1):
        cell = ws.cell(row=row, column=index, value=label)
        cell.fill = _BRAND_FILL
        cell.font = Font(name="Segoe UI", size=10, bold=True, color="FFFFFFFF")
        cell.alignment = _CENTER
        cell.border = _BORDER
    ws.row_dimensions[row].height = 30


def _section_row(ws, row: int, text: str, columns: int) -> None:
    ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=columns)
    cell = ws.cell(row=row, column=1, value=text)
    cell.fill = _LEVEL_FILL
    cell.font = Font(name="Segoe UI", size=11, bold=True, color="FF8A4A12")
    cell.alignment = Alignment(vertical="center")
    ws.row_dimensions[row].height = 22


def _body(ws, row: int, values: list, columns: int, fill: PatternFill | None = None) -> None:
    for index in range(1, columns + 1):
        value = values[index - 1] if index <= len(values) else ""
        cell = ws.cell(row=row, column=index, value=value)
        cell.font = Font(name="Segoe UI", size=10, color=_INK)
        cell.alignment = _WRAP
        cell.border = _BORDER
        if fill:
            cell.fill = fill
    ws.row_dimensions[row].height = 34


def _set_widths(ws, widths: list[int]) -> None:
    for index, width in enumerate(widths, start=1):
        ws.column_dimensions[get_column_letter(index)].width = width


def _safe_filename(assessment: dict) -> str:
    client = re.sub(r"[^A-Za-z0-9 ._-]+", "", assessment.get("client_name") or "Client").strip()
    project = re.sub(r"[^A-Za-z0-9 ._-]+", "", assessment.get("project_name") or "Assessment").strip()
    name = f"AI Readiness - {client or 'Client'} - {project or 'Assessment'}.xlsx"
    return name[:160]


def export_filename(assessment_id: int) -> str:
    return _safe_filename(_assessment_row(assessment_id))


def build_workbook(assessment_id: int) -> bytes:
    """Generate a filled-in two-sheet decision register as .xlsx bytes."""
    data = get_assessment(assessment_id)
    assessment = data["assessment"]
    readiness = data["readiness_responses"]
    development = data["development_responses"]
    summary = data["summary"]
    stage = summary["stage"]
    stage_label = summary["stage_label"]
    catalog = _catalog()

    wb = Workbook()
    ws = wb.active
    ws.title = "AI Readiness Checklist"
    columns = 10
    _title(ws, "AI Readiness Decision Register", columns)
    _subtitle(
        ws,
        f"Client: {assessment['client_name'] or '—'}   ·   Project: "
        f"{assessment['project_name'] or '—'}   ·   Target stage: {stage_label}   ·   "
        f"Consultant: {assessment['consultant_name'] or '—'}",
        2, columns,
    )
    _subtitle(
        ws,
        f"Overall verdict: {summary['verdict_label']}   ·   Readiness threshold pass: "
        f"{summary['readiness']['passed']}/{summary['readiness']['required']}   ·   "
        f"Required-before-pilot development complete: "
        f"{summary['development']['required_complete']}/"
        f"{summary['development']['required_total']}",
        3, columns,
    )
    _headers(ws, 4, [
        "ID", "Readiness Question", "Response Options (Score 1–5)",
        "Pilot (Lower-Risk) Min", "Build at Scale Min", "Wider Roll-out Min",
        "Pre-Pilot Priority", "Selected Score", f"Threshold — {stage_label}", "Notes",
    ])
    row = 5
    for level in catalog["levels"]:
        _section_row(ws, row, level["heading"] or level["name"], columns)
        row += 1
        for question in level["questions"]:
            response = readiness.get(question["id"]) or {}
            score = response.get("score")
            minimum = minimum_score(question, stage)
            state = threshold_state(question, score, stage)
            threshold = {"pass": "Pass", "fail": "Fail",
                         "not_required": "No minimum"}[state]
            fill = _PASS_FILL if state == "pass" else _FAIL_FILL if state == "fail" else _NA_FILL
            _body(ws, row, [
                question["id"],
                question.get("question") or "",
                "\n".join(question.get("options") or []),
                (question.get("minimum_scores") or {}).get("pilot") or "No minimum",
                (question.get("minimum_scores") or {}).get("build_at_scale") or "No minimum",
                (question.get("minimum_scores") or {}).get("wider_rollout") or "No minimum",
                question.get("pre_pilot_priority") or "",
                score if score is not None else "",
                threshold,
                response.get("notes") or "",
            ], columns, fill)
            ws.cell(row=row, column=9).alignment = _CENTER
            ws.cell(row=row, column=8).alignment = _CENTER
            row += 1

    row += 1
    _section_row(ws, row, "SUMMARY", columns)
    row += 1
    summary_rows = [
        ("Overall verdict", summary["verdict_label"]),
        ("Readiness answered", f"{summary['readiness']['answered']} of {summary['readiness']['total']}"),
        ("Readiness thresholds met", f"{summary['readiness']['passed']} of "
                                      f"{summary['readiness']['required']} required"),
        ("High-priority readiness gaps", summary["counts"]["critical"]),
        ("Required development items incomplete", summary["development"]["required_incomplete"]),
        ("Actions required", summary["counts"]["actions"]),
    ]
    for label, value in summary_rows:
        _body(ws, row, [label, value], columns)
        ws.merge_cells(start_row=row, start_column=2, end_row=row, end_column=columns)
        row += 1

    _set_widths(ws, [8, 48, 52, 12, 13, 13, 13, 10, 17, 38])
    ws.freeze_panes = "A5"
    ws.sheet_view.showGridLines = False
    ws.page_setup.orientation = "landscape"
    ws.page_setup.fitToWidth = 1
    ws.sheet_properties.pageSetUpPr.fitToPage = True

    # ---- development sheet
    ds = wb.create_sheet("AI Development Checklist")
    dcols = 8
    _title(ds, "AI Development Checklist", dcols)
    _subtitle(
        ds,
        f"Client: {assessment['client_name'] or '—'}   ·   Project: "
        f"{assessment['project_name'] or '—'}   ·   Target stage: {stage_label}   ·   "
        f"Consultant: {assessment['consultant_name'] or '—'}",
        2, dcols,
    )
    _subtitle(
        ds,
        f"Development progress: {summary['development']['done']} of "
        f"{summary['development']['total']} complete or N/A   ·   Required before pilot: "
        f"{summary['development']['required_complete']} of "
        f"{summary['development']['required_total']} complete",
        3, dcols,
    )
    _headers(ds, 4, [
        "ID", "Development Question", "Required before Pilot?",
        "Can be developed during Pilot?", "Can be developed after Pilot?",
        "Status", "Owner", "Response / Evidence",
    ])
    row = 5
    for foundation in catalog["foundations"]:
        _section_row(ds, row, foundation["heading"], dcols)
        row += 1
        for question in foundation["questions"]:
            response = development.get(question["id"]) or {}
            status = response.get("status") or "not_started"
            if status not in DEVELOPMENT_STATUSES:
                status = "not_started"
            fill = _PASS_FILL if status == "complete" else _FAIL_FILL if status == "in_progress" \
                else _NA_FILL
            _body(ds, row, [
                question["id"],
                question.get("question") or "",
                question.get("required_before_pilot") or "",
                question.get("can_be_developed_during_pilot") or "",
                question.get("can_be_developed_after_pilot") or "",
                DEVELOPMENT_STATUS_LABELS[status],
                response.get("owner") or "",
                response.get("response_text") or "",
            ], dcols, fill)
            ds.cell(row=row, column=6).alignment = _CENTER
            row += 1
    _set_widths(ds, [8, 64, 15, 17, 17, 14, 22, 52])
    ds.freeze_panes = "A5"
    ds.sheet_view.showGridLines = False
    ds.page_setup.orientation = "landscape"
    ds.page_setup.fitToWidth = 1
    ds.sheet_properties.pageSetUpPr.fitToPage = True

    buffer = io.BytesIO()
    wb.save(buffer)
    return buffer.getvalue()
