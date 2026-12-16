"""Client review page: share tokens, scoped data, comments, completion and offline AI."""
from __future__ import annotations

import json
import sqlite3
import sys
import webbrowser
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app import config, database as db  # noqa: E402
from app.services import ai_engine  # noqa: E402
from tests.test_core import client, env  # noqa: E402,F401


def _create(client, name: str = "Example Water", project: str = "Berth scheduling assistant",
            stage: str = "pilot") -> int:
    response = client.post("/api/readiness", json={
        "client_name": name,
        "project_name": project,
        "consultant_name": "Alex Consultant",
        "target_stage": stage,
    })
    assert response.status_code == 201, response.text
    return response.json()["assessment"]["id"]


def _share(client, assessment_id: int) -> str:
    response = client.post(f"/api/readiness/{assessment_id}/share")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["url"].endswith(f"/client/{body['token']}")
    return body["token"]


def _comment(client, token: str, item_type: str, item_id: str, text: str,
             author: str = "Jane Smith"):
    return client.put(f"/api/client/{token}/comments", json={
        "item_type": item_type,
        "item_id": item_id,
        "comment_text": text,
        "author_name": author,
    })


def test_share_creates_unique_tokens_and_client_page(client):
    first = _create(client)
    second = _create(client, "Example Power", "Field crew assistant")

    token = _share(client, first)
    again = _share(client, first)
    other = _share(client, second)

    assert token == again
    assert token != other
    assert len(token) >= 20
    assert len(other) >= 20

    detail = client.get(f"/api/readiness/{first}").json()
    assert detail["assessment"]["client_review_status"] == "shared"
    assert detail["assessment"]["share_token"] == token

    page = client.get(f"/client/{token}")
    assert page.status_code == 200
    assert config.APP_NAME in page.text
    assert "/static/client.js" in page.text

    assert client.get("/client/not-a-real-token").status_code == 404
    assert client.get("/api/client/not-a-real-token").status_code == 404
    assert "not available" in client.get("/api/client/not-a-real-token").text.lower()


def test_client_endpoints_stay_scoped_to_one_assessment(client):
    first = _create(client, "Client A", "Project A")
    second = _create(client, "Client B", "Project B")
    token_a = _share(client, first)
    token_b = _share(client, second)

    assert _comment(client, token_a, "readiness", "1.1", "A private comment").status_code == 200
    assert _comment(client, token_b, "readiness", "1.1", "B private comment").status_code == 200

    a_payload = client.get(f"/api/client/{token_a}").json()
    assert a_payload["assessment"]["client_name"] == "Client A"
    serialised = json.dumps(a_payload)
    assert "Client B" not in serialised
    assert "B private comment" not in serialised
    assert "A private comment" in serialised

    b_payload = client.get(f"/api/client/{token_b}").json()
    assert b_payload["assessment"]["client_name"] == "Client B"
    assert b_payload["comment_count"] == 1
    assert b_payload["comments"][0]["comment_text"] == "B private comment"

    assert client.post(f"/api/client/{token_a}/complete",
                       json={"reviewer_name": "Client A Reviewer"}).status_code == 200
    first_detail = client.get(f"/api/readiness/{first}").json()["assessment"]
    second_detail = client.get(f"/api/readiness/{second}").json()["assessment"]
    assert first_detail["client_review_status"] == "completed"
    assert second_detail["client_review_status"] == "shared"


def test_client_comments_save_update_and_remove(client):
    assessment_id = _create(client)
    token = _share(client, assessment_id)

    created = _comment(client, token, "readiness", "1.1", "First thought")
    assert created.status_code == 200, created.text
    body = created.json()
    assert body["ok"] is True
    assert body["comment"]["comment_text"] == "First thought"
    assert body["comment_count"] == 1
    comment_id = body["comment"]["id"]

    updated = _comment(client, token, "readiness", "1.1", "Updated thought")
    assert updated.status_code == 200
    assert updated.json()["comment"]["id"] == comment_id
    assert updated.json()["comment_count"] == 1

    payload = client.get(f"/api/client/{token}").json()
    assert payload["comment_count"] == 1
    assert payload["comments"][0]["comment_text"] == "Updated thought"
    assert payload["comments"][0]["author_name"] == "Jane Smith"

    general = _comment(client, token, "general", "general", "Overall this was useful.")
    assert general.status_code == 200
    assert general.json()["comment_count"] == 2

    removed = _comment(client, token, "readiness", "1.1", "")
    assert removed.status_code == 200
    assert removed.json()["comment"] is None
    assert removed.json()["deleted"] is True
    assert removed.json()["comment_count"] == 1

    payload = client.get(f"/api/client/{token}").json()
    assert [c["item_type"] for c in payload["comments"]] == ["general"]

    assert _comment(client, token, "readiness", "99.9", "Unknown item").status_code == 404
    assert _comment(client, token, "nonsense", "1.1", "Bad type").status_code == 400
    orphan = client.put("/api/client/not-a-token/comments", json={
        "item_type": "readiness", "item_id": "1.1", "comment_text": "nope",
    })
    assert orphan.status_code == 404


def test_complete_review_and_completed_list(client):
    assessment_id = _create(client)
    token = _share(client, assessment_id)
    _comment(client, token, "readiness", "2.1", "We need to review this policy.", author="")
    _comment(client, token, "development", "4A.1", "Roles are agreed.", author="Jane")

    completed = client.post(f"/api/client/{token}/complete", json={"reviewer_name": "Jane Smith"})
    assert completed.status_code == 200, completed.text
    body = completed.json()
    assert body["ok"] is True
    assert body["assessment"]["client_review_status"] == "completed"
    assert body["assessment"]["client_reviewer_name"] == "Jane Smith"
    assert body["assessment"]["client_submitted_at"]
    assert body["comment_count"] == 2
    assert f"sent to your {config.APP_NAME} consultant" in body["message"]

    payload = client.get(f"/api/client/{token}").json()
    assert payload["assessment"]["client_review_status"] == "completed"
    authors = {comment["item_id"]: comment["author_name"] for comment in payload["comments"]}
    assert authors["2.1"] == "Jane Smith"  # blank authors take the reviewer name
    assert authors["4A.1"] == "Jane"        # an existing author is preserved

    locked = _comment(client, token, "readiness", "2.1", "Changed after submitting")
    assert locked.status_code == 400
    assert "read-only" in locked.text
    unchanged = client.get(f"/api/client/{token}").json()
    assert next(c for c in unchanged["comments"] if c["item_id"] == "2.1")["comment_text"] == \
        "We need to review this policy."

    jobs = client.get("/api/readiness").json()
    job = next(item for item in jobs if item["id"] == assessment_id)
    assert job["client_review_status"] == "completed"
    assert job["client_reviewer_name"] == "Jane Smith"
    assert job["client_submitted_at"] == body["assessment"]["client_submitted_at"]
    assert job["comment_count"] == 2

    consultant = client.get(f"/api/readiness/{assessment_id}/client-review").json()
    assert consultant["comment_count"] == 2
    commented = [item for item in consultant["items"] if item["comment"]]
    assert {item["item_id"] for item in commented} == {"2.1", "4A.1"}
    readiness_item = next(item for item in commented if item["item_id"] == "2.1")
    assert readiness_item["item_type"] == "readiness"
    assert readiness_item["title"]
    assert "score" in readiness_item
    assert readiness_item["comment"]["comment_text"] == "We need to review this policy."

    audit = client.get("/api/audit").json()
    entry = next(row for row in audit if row["action"] == "client_review_completed")
    detail = json.loads(entry["detail"])
    assert detail["assessment_id"] == assessment_id
    assert detail["reviewer"] == "Jane Smith"
    assert detail["comments"] == 2


def test_open_client_page_opens_default_browser(client, monkeypatch):
    assessment_id = _create(client)
    opened: list[str] = []
    monkeypatch.setattr(webbrowser, "open", lambda url: opened.append(url) or True)

    response = client.post(f"/api/readiness/{assessment_id}/open-client-page")
    assert response.status_code == 200
    url = response.json()["url"]
    assert opened == [url]
    assert "/client/" in url
    detail = client.get(f"/api/readiness/{assessment_id}").json()["assessment"]
    assert detail["client_review_status"] == "shared"
    assert url.endswith(detail["share_token"])


def test_client_ask_is_scoped_and_falls_back_offline(client, monkeypatch):
    first = _create(client, "Client A", "Project A")
    second = _create(client, "Client B", "Project B")
    token_a = _share(client, first)
    token_b = _share(client, second)
    _comment(client, token_a, "readiness", "1.1", "A private comment")

    calls: dict = {}

    def fake_answer(context: str, question: str, item=None):
        calls["context"] = context
        calls["question"] = question
        calls["item"] = item
        return {"answer": "You are making good progress on this item.", "ai": True}

    monkeypatch.setattr(ai_engine, "answer_client_report_question", fake_answer)
    response = client.post(f"/api/client/{token_a}/ask", json={
        "question": "What does this mean for us?",
        "item_type": "readiness",
        "item_id": "1.1",
    })
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["ai"] is True
    assert "good progress" in body["answer"]
    assert "Client A" in calls["context"]
    assert "Project A" in calls["context"]
    assert "Client B" not in calls["context"]
    assert "A private comment" not in calls["context"]
    assert calls["question"] == "What does this mean for us?"
    assert calls["item"]["item_id"] == "1.1"

    assert client.post(f"/api/client/{token_a}/ask", json={
        "question": "Tell me about an item that is not here",
        "item_type": "readiness",
        "item_id": "99.9",
    }).status_code == 404
    assert client.post("/api/client/not-a-token/ask", json={
        "question": "Hello",
    }).status_code == 404
    assert client.post(f"/api/client/{token_a}/ask", json={"question": "  "}).status_code == 400

    monkeypatch.setattr(ai_engine, "answer_client_report_question",
                        lambda *_args, **_kwargs: (_ for _ in ()).throw(
                            ai_engine.AIUnavailable("offline")))
    fallback = client.post(f"/api/client/{token_b}/ask", json={
        "question": "What should we focus on first?",
    })
    assert fallback.status_code == 200
    result = fallback.json()
    assert result["ok"] is True
    assert result["ai"] is False
    assert result["offline"] is True
    assert result["answer"] == ai_engine.CLIENT_AI_OFFLINE_MESSAGE
    assert "Local AI" in result["answer"]


def test_existing_database_is_migrated_in_place(env):
    db.reset_connection()
    for suffix in ("", "-wal", "-shm"):
        Path(str(config.DB_PATH) + suffix).unlink(missing_ok=True)

    connection = sqlite3.connect(config.DB_PATH)
    connection.execute(
        "CREATE TABLE readiness_assessments ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT,"
        "client_name TEXT NOT NULL DEFAULT '',"
        "project_name TEXT NOT NULL DEFAULT '',"
        "target_stage TEXT NOT NULL DEFAULT 'pilot',"
        "consultant_name TEXT NOT NULL DEFAULT '',"
        "created_at TEXT NOT NULL,"
        "updated_at TEXT NOT NULL,"
        "status TEXT NOT NULL DEFAULT 'draft')"
    )
    connection.execute(
        "INSERT INTO readiness_assessments"
        "(client_name, project_name, target_stage, consultant_name, created_at, updated_at, status) "
        "VALUES ('Legacy Client', 'Legacy Project', 'pilot', 'Alex', "
        "'2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00', 'in_progress')"
    )
    connection.commit()
    connection.close()
    db.reset_connection()

    columns = {row["name"] for row in db.query("PRAGMA table_info(readiness_assessments)")}
    assert {"share_token", "client_review_status", "client_reviewer_name",
            "client_submitted_at"} <= columns
    tables = {row["name"] for row in db.query(
        "SELECT name FROM sqlite_master WHERE type='table'")}
    assert "client_comments" in tables

    legacy = db.query_one("SELECT * FROM readiness_assessments WHERE client_name='Legacy Client'")
    assert legacy is not None
    assert legacy["client_review_status"] == "none"
    assert legacy["share_token"] is None
    assert legacy["client_submitted_at"] is None
    indexes = {row["name"] for row in db.query("PRAGMA index_list(readiness_assessments)")}
    assert "idx_readiness_share_token" in indexes
