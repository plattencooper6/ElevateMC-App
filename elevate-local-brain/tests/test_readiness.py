"""AI Readiness: schema, thresholds, auto-save CRUD, gap calculation and XLSX export."""
from __future__ import annotations

import io
import sys
from pathlib import Path

from openpyxl import load_workbook

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.services import ai_engine, readiness  # noqa: E402
from tests.test_core import client, env  # noqa: E402,F401

PILOT = "pilot"
BUILD = "build_at_scale"
WIDER = "wider_rollout"


def _all_readiness(score: int = 4, overrides: dict | None = None) -> None:
    overrides = overrides or {}
    for question in readiness.load_schema()["readiness_questions"]:
        value = overrides.get(question["id"], score)
        if value is not None:
            readiness.save_readiness_response(
                _CURRENT["id"], question["id"], {"score": value})


def _complete_required_development(except_ids: set[str] | None = None) -> None:
    except_ids = except_ids or set()
    for question in readiness.load_schema()["development_questions"]:
        if question.get("required_before_pilot") == "Yes" and question["id"] not in except_ids:
            readiness.save_development_response(
                _CURRENT["id"], question["id"], {"status": "complete"})


def _new_assessment(stage: str = PILOT) -> dict:
    created = readiness.create_assessment({
        "client_name": "Example Water",
        "project_name": "Berth scheduling assistant",
        "consultant_name": "Alex Consultant",
        "target_stage": stage,
    })
    _CURRENT["id"] = created["assessment"]["id"]
    return created


_CURRENT: dict = {}


def _row_for(ws, question_id: str) -> int:
    for row in range(5, ws.max_row + 1):
        if ws.cell(row=row, column=1).value == question_id:
            return row
    raise AssertionError(f"{question_id} not found in worksheet")


def test_schema_loads_full_register():
    schema = readiness.load_schema(force=True)
    assert len(schema["readiness_levels"]) == 3
    assert len(schema["readiness_questions"]) == 19
    assert len(schema["development_foundations"]) == 6
    assert len(schema["development_questions"]) == 27
    assert schema["counts"] == {
        "readiness_questions": 19,
        "development_questions": 27,
        "readiness_levels": 3,
        "development_foundations": 6,
    }
    per_level = [len(level["questions"]) for level in schema["readiness_levels"]]
    assert per_level == [5, 7, 7]
    for question in schema["readiness_questions"]:
        assert len(question["options"]) == 5
        assert question["minimum_scores"].keys() == {"pilot", "build_at_scale", "wider_rollout"}
        assert question["pre_pilot_priority"] in {"High", "Medium", "Low"}

    q15 = readiness.readiness_question("1.5")
    assert q15["minimum_scores"] == {"pilot": None, "build_at_scale": 3, "wider_rollout": 4}
    assert q15["options"][0].startswith("1 – ")


def test_development_filter_buckets_partition_all_27_questions():
    questions = readiness.load_schema()["development_questions"]
    must = [q for q in questions if q.get("required_before_pilot") == "Yes"]
    later = [q for q in questions
             if q.get("required_before_pilot") != "Yes"
             and q.get("can_be_developed_after_pilot") == "Yes"]
    partly = [q for q in questions
              if q.get("required_before_pilot") != "Yes"
              and q.get("can_be_developed_after_pilot") != "Yes"]
    assert (len(must), len(partly), len(later)) == (18, 5, 4)
    assert len({q["id"] for q in must + partly + later}) == 27


def test_question_1_5_has_no_pilot_minimum_but_build_scale_does():
    q15 = readiness.readiness_question("1.5")
    assert readiness.minimum_score(q15, PILOT) is None
    assert readiness.threshold_state(q15, 1, PILOT) == "not_required"
    assert readiness.minimum_score(q15, BUILD) == 3
    assert readiness.threshold_state(q15, 2, BUILD) == "fail"
    assert readiness.threshold_state(q15, 3, BUILD) == "pass"
    assert readiness.minimum_score(q15, WIDER) == 4
    assert readiness.threshold_state(q15, 3, WIDER) == "fail"


def test_ready_verdict_ignores_question_1_5_score_at_pilot(env):
    _new_assessment(PILOT)
    _all_readiness(4, {"1.5": 1})
    _complete_required_development()

    summary = readiness.get_summary(_CURRENT["id"])
    assert summary["readiness"]["total"] == 19
    assert summary["readiness"]["required"] == 18
    assert summary["readiness"]["passed"] == 18
    assert summary["readiness"]["high_priority_gaps"] == 0
    assert summary["verdict"] == "ready"
    assert summary["counts"]["actions"] == 0
    # 1.5 still contributes to the level average even though it has no Pilot minimum.
    assert summary["levels"][0]["average"] == 3.4


def test_high_priority_gap_sorts_first_then_other_thresholds_then_development(env):
    _new_assessment(PILOT)
    _all_readiness(4, {"2.2": 1})
    _complete_required_development(except_ids={"4A.1"})
    readiness.save_development_response(_CURRENT["id"], "4A.1", {"status": "in_progress"})

    summary = readiness.get_summary(_CURRENT["id"])
    assert summary["verdict"] == "not_ready"
    assert summary["counts"]["critical"] == 1
    assert summary["counts"]["readiness"] == 0
    assert summary["counts"]["development"] == 1
    assert [item["question_id"] for item in summary["action_groups"]["critical"]] == ["2.2"]
    assert [item["question_id"] for item in summary["action_groups"]["development"]] == ["4A.1"]
    assert summary["actions"][0]["question_id"] == "2.2"

    # Removing the high-priority gap leaves only the required development item.
    readiness.save_readiness_response(_CURRENT["id"], "2.2", {"score": 4})
    readiness.save_development_response(_CURRENT["id"], "4A.1", {"status": "complete"})
    summary = readiness.get_summary(_CURRENT["id"])
    assert summary["verdict"] == "ready"
    assert summary["counts"]["actions"] == 0


def test_other_threshold_gap_gives_gaps_to_close(env):
    _new_assessment(PILOT)
    _all_readiness(4, {"3.7": 1})
    _complete_required_development()

    summary = readiness.get_summary(_CURRENT["id"])
    assert summary["verdict"] == "gaps_to_close"
    assert summary["counts"]["critical"] == 0
    assert summary["counts"]["readiness"] == 1
    assert summary["action_groups"]["readiness"][0]["question_id"] == "3.7"
    assert summary["action_groups"]["readiness"][0]["status"] == "below_minimum"


def test_stage_change_recalculates_thresholds(env):
    _new_assessment(PILOT)
    _all_readiness(4, {"1.1": 2})
    _complete_required_development()
    assert readiness.get_summary(_CURRENT["id"])["actions"] == []

    readiness.update_assessment(_CURRENT["id"], {"target_stage": BUILD})
    summary = readiness.get_summary(_CURRENT["id"])
    assert summary["stage"] == BUILD
    assert any(action["question_id"] == "1.1"
               for action in summary["action_groups"]["critical"] + summary["action_groups"]["readiness"])


def test_crud_and_autosave_round_trip(client):
    created = client.post("/api/readiness", json={
        "client_name": "Example Water",
        "project_name": "Berth scheduling assistant",
        "target_stage": PILOT,
        "consultant_name": "Alex Consultant",
    })
    assert created.status_code == 201
    data = created.json()
    aid = data["assessment"]["id"]
    assert data["assessment"]["status"] == "draft"
    assert data["summary"]["verdict"] == "not_ready"

    saved = client.put(f"/api/readiness/{aid}/responses/1.1", json={"score": 3, "notes": "Policy applies"})
    assert saved.status_code == 200
    assert saved.json()["response"] == {"question_id": "1.1", "score": 3, "notes": "Policy applies"}
    assert saved.json()["summary"]["readiness"]["answered"] == 1

    # A notes-only auto-save must preserve the existing score.
    notes = client.put(f"/api/readiness/{aid}/responses/1.1", json={"notes": "Updated evidence"})
    assert notes.status_code == 200
    assert notes.json()["response"]["score"] == 3
    assert notes.json()["response"]["notes"] == "Updated evidence"

    dev = client.put(f"/api/readiness/{aid}/development/4A.1", json={
        "status": "in_progress",
        "owner": "Data team",
        "response_text": "Charter drafted",
    })
    assert dev.status_code == 200
    assert dev.json()["response"]["status"] == "in_progress"
    assert dev.json()["response"]["owner"] == "Data team"

    detail = client.get(f"/api/readiness/{aid}").json()
    assert detail["readiness_responses"]["1.1"] == {"score": 3, "notes": "Updated evidence"}
    assert detail["development_responses"]["4A.1"]["response_text"] == "Charter drafted"
    assert detail["assessment"]["status"] == "in_progress"

    listed = client.get("/api/readiness").json()
    row = next(item for item in listed if item["id"] == aid)
    assert row["readiness_answered"] == 1
    assert row["development_done"] == 0
    assert row["stage_label"] == "Pilot"

    assert client.put(f"/api/readiness/{aid}/responses/1.1", json={"score": 6}).status_code == 400
    assert client.put(f"/api/readiness/{aid}/responses/999", json={"score": 3}).status_code == 400
    assert client.put(f"/api/readiness/{aid}/development/4A.1", json={"status": "done"}).status_code == 400

    duplicate = client.post(f"/api/readiness/{aid}/duplicate")
    assert duplicate.status_code == 201
    copy = duplicate.json()
    copy_id = copy["assessment"]["id"]
    assert copy_id != aid
    assert copy["assessment"]["project_name"].endswith("(Copy)")
    assert copy["readiness_responses"]["1.1"]["score"] == 3
    assert copy["development_responses"]["4A.1"]["owner"] == "Data team"

    assert client.delete(f"/api/readiness/{copy_id}").status_code == 200
    assert client.get(f"/api/readiness/{copy_id}").status_code == 404
    assert client.delete(f"/api/readiness/{aid}").status_code == 200


def test_xlsx_export_matches_register_shape(client):
    created = client.post("/api/readiness", json={
        "client_name": "Example Water",
        "project_name": "Berth scheduling assistant",
        "target_stage": PILOT,
        "consultant_name": "Alex Consultant",
    }).json()
    aid = created["assessment"]["id"]
    client.put(f"/api/readiness/{aid}/responses/1.1", json={"score": 3, "notes": "Sector policy applies"})
    client.put(f"/api/readiness/{aid}/responses/1.5", json={"score": 1, "notes": "No pilot minimum"})
    client.put(f"/api/readiness/{aid}/development/4A.1", json={
        "status": "complete", "owner": "Data team", "response_text": "Roles agreed",
    })

    response = client.get(f"/api/readiness/{aid}/export/xlsx")
    assert response.status_code == 200
    assert "spreadsheetml" in response.headers["content-type"]
    assert ".xlsx" in response.headers["content-disposition"]

    wb = load_workbook(io.BytesIO(response.content))
    assert wb.sheetnames == ["AI Readiness Checklist", "AI Development Checklist"]

    ws = wb["AI Readiness Checklist"]
    headers = [ws.cell(row=4, column=column).value for column in range(1, 11)]
    assert headers == [
        "ID", "Readiness Question", "Response Options (Score 1–5)",
        "Pilot (Lower-Risk) Min", "Build at Scale Min", "Wider Roll-out Min",
        "Pre-Pilot Priority", "Selected Score", "Threshold — Pilot", "Notes",
    ]
    row = _row_for(ws, "1.1")
    assert ws.cell(row=row, column=8).value == 3
    assert ws.cell(row=row, column=9).value == "Pass"
    assert ws.cell(row=row, column=10).value == "Sector policy applies"

    row = _row_for(ws, "1.5")
    assert ws.cell(row=row, column=4).value == "No minimum"
    assert ws.cell(row=row, column=8).value == 1
    assert ws.cell(row=row, column=9).value == "No minimum"

    row = _row_for(ws, "1.2")
    assert ws.cell(row=row, column=9).value == "Fail"

    ds = wb["AI Development Checklist"]
    dev_row = _row_for(ds, "4A.1")
    assert ds.cell(row=dev_row, column=3).value == "Yes"
    assert ds.cell(row=dev_row, column=6).value == "Complete"
    assert ds.cell(row=dev_row, column=7).value == "Data team"
    assert ds.cell(row=dev_row, column=8).value == "Roles agreed"


def test_xlsx_export_uses_stage_threshold_for_question_1_5(client):
    created = client.post("/api/readiness", json={
        "client_name": "Example Water",
        "project_name": "Berth scheduling assistant",
        "target_stage": BUILD,
    }).json()
    aid = created["assessment"]["id"]
    client.put(f"/api/readiness/{aid}/responses/1.5", json={"score": 2, "notes": "Shared assets not yet reused"})

    response = client.get(f"/api/readiness/{aid}/export/xlsx")
    assert response.status_code == 200
    ws = load_workbook(io.BytesIO(response.content))["AI Readiness Checklist"]
    assert ws.cell(row=4, column=9).value == "Threshold — Build at Scale"
    row = _row_for(ws, "1.5")
    assert ws.cell(row=row, column=4).value == "No minimum"
    assert ws.cell(row=row, column=5).value == 3
    assert ws.cell(row=row, column=8).value == 2
    assert ws.cell(row=row, column=9).value == "Fail"
    assert ws.cell(row=row, column=10).value == "Shared assets not yet reused"


def test_ai_explain_and_plan_fail_gracefully_when_offline(client, monkeypatch):
    created = client.post("/api/readiness", json={
        "client_name": "Example Water", "project_name": "Pilot", "target_stage": PILOT,
    }).json()
    aid = created["assessment"]["id"]

    def offline(*_args, **_kwargs):
        raise ai_engine.AIUnavailable("Local AI is offline for this test.")

    monkeypatch.setattr(ai_engine, "chat_structured", offline)
    explained = client.post(f"/api/readiness/{aid}/explain", json={"question_id": "1.1"})
    assert explained.status_code == 503
    assert explained.json()["ai_offline"] is True
    planned = client.post(f"/api/readiness/{aid}/action-plan")
    assert planned.status_code == 503
    assert planned.json()["ai_offline"] is True
