"""Local AI speed: fast-model default, keep_alive/context, caching and streaming."""
from __future__ import annotations

import json
import sqlite3

_json_dumps = json.dumps
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app import config, database as db  # noqa: E402
from app.services import ai_engine, readiness  # noqa: E402
from tests.test_core import client, env  # noqa: E402,F401


# ------------------------------------------------------------------ helpers
class _FakeResponse:
    status_code = 200
    text = ""

    def __init__(self, payload=None):
        self._payload = payload or {}

    def raise_for_status(self):
        pass

    def json(self):
        return self._payload


class _FakeStream:
    """Minimal httpx.stream stand-in yielding Ollama chat chunks."""

    def __init__(self, chunks):
        self._chunks = chunks
        self.status_code = 200

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def raise_for_status(self):
        pass

    def iter_lines(self):
        for chunk in self._chunks:
            if isinstance(chunk, str):
                yield chunk
            else:
                yield _json_dumps({"message": {"content": chunk}, "done": False})
        yield _json_dumps({"message": {"content": ""}, "done": True})


def _mock_models(monkeypatch, models=("gemma3:1b", "gemma3:4b")):
    monkeypatch.setattr(ai_engine, "_models", lambda: list(models))


def _create_assessment(client, stage: str = "pilot") -> int:
    r = client.post("/api/readiness", json={
        "client_name": "Example Water", "project_name": "Berth scheduling assistant",
        "target_stage": stage, "consultant_name": "Alex Consultant",
    })
    assert r.status_code == 201, r.text
    return r.json()["assessment"]["id"]


def _share(client, assessment_id: int) -> str:
    r = client.post(f"/api/readiness/{assessment_id}/share")
    assert r.status_code == 200, r.text
    return r.json()["token"]


# ------------------------------------------------------------------ defaults
def test_default_settings_prefer_fast_model(env):
    s = config.load_settings()
    assert s["model"] == "gemma3:1b"
    assert s["ai_speed"] == "fast"
    assert s["speed"] == "fast"
    assert s["num_ctx"] == 4096
    assert s["keep_alive"] == "30m"
    assert config.DEFAULT_SETTINGS["model"] == "gemma3:1b"
    assert config.AI_SPEED_OPTIONS[0] == {
        "id": "fast", "label": "Fast — gemma3:1b", "model": "gemma3:1b"}
    assert config.AI_SPEED_OPTIONS[1]["label"] == "Balanced — gemma3:4b"


def test_resolve_model_falls_back_cleanly(env):
    assert config.resolve_model(["gemma3:1b", "gemma3:4b"]) == "gemma3:1b"
    assert config.resolve_model(["gemma3:4b"]) == "gemma3:4b"
    assert config.resolve_model(["custom:7b", "gemma3:4b"]) == "gemma3:4b"
    assert config.resolve_model(["custom:7b"]) == "custom:7b"
    assert config.resolve_model([]) == "gemma3:1b"
    assert config.resolve_model(None) == "gemma3:1b"
    assert config.resolve_model(["gemma3:1b"], {"ai_speed": "balanced"}) == "gemma3:1b"
    assert config.resolve_model(["gemma3:4b"], {"ai_speed": "balanced"}) == "gemma3:4b"
    assert ai_engine.resolve_active_model(["gemma3:4b"]) == "gemma3:4b"


def test_ai_speed_setting_persists_via_settings_endpoints(client):
    r = client.post("/api/settings", json={"ai_speed": "balanced"})
    assert r.status_code == 200, r.text
    assert r.json()["settings"]["model"] == "gemma3:4b"
    assert r.json()["settings"]["ai_speed"] == "balanced"
    assert config.load_settings()["model"] == "gemma3:4b"
    assert config.load_settings()["ai_speed"] == "balanced"

    r = client.post("/api/settings", json={"speed": "fast"})
    assert r.json()["settings"]["model"] == "gemma3:1b"
    assert r.json()["settings"]["speed"] == "fast"

    r = client.post("/api/settings", json={"model": "gemma3:4b"})
    assert r.json()["settings"]["ai_speed"] == "balanced"

    listed = client.get("/api/settings").json()
    assert listed["settings"]["ai_speed"] == "balanced"
    assert listed["ai_speed_options"][0]["label"] == "Fast — gemma3:1b"
    assert listed["ai_speed_options"][1]["label"] == "Balanced — gemma3:4b"
    # Unsupported warmth/context values fall back to the defaults.
    r = client.post("/api/settings", json={"num_ctx": 2048, "keep_alive": "30s"})
    assert r.json()["settings"]["num_ctx"] == 4096
    assert r.json()["settings"]["keep_alive"] == "30m"


def test_fixed_context_only_bumps_to_8192_when_needed(env):
    assert ai_engine._context_size("short prompt", 4096) == 4096
    assert ai_engine._context_size("x" * 12000, 4096) == 4096
    assert ai_engine._context_size("x" * 30000, 4096) == 8192
    assert ai_engine._context_size("x" * 30000, 3072) == 8192


# ------------------------------------------------------------------ payloads
def test_chat_payloads_carry_keep_alive_caps_and_resolved_model(env, monkeypatch):
    _mock_models(monkeypatch)
    captured = []

    def fake_post(url, json=None, timeout=None):
        captured.append((url, json))
        return _FakeResponse({"message": {"content": _json_dumps(
            {"answer": "ok", "citations": [1], "confidence": "high"})}})

    monkeypatch.setattr(ai_engine.httpx, "post", fake_post)
    snippets = [{"name": "Doc.docx", "label": "p:1", "locator": "p:1",
                 "content": "The fixed fee is $186,000."}]
    assert ai_engine.answer_question("fee?", snippets)["answer"] == "ok"
    url, payload = captured[-1]
    assert url.endswith("/api/chat")
    assert payload["model"] == "gemma3:1b"
    assert payload["keep_alive"] == "30m"
    assert payload["options"]["num_ctx"] == 4096
    assert payload["options"]["num_predict"] == 280
    assert payload["stream"] is False


def test_large_scoped_document_bumps_context_to_8192(env, monkeypatch):
    _mock_models(monkeypatch)
    captured = {}

    def fake_post(url, json=None, timeout=None):
        captured["payload"] = json
        return _FakeResponse({"message": {"content": _json_dumps(
            {"answer": "ok", "citations": [1], "confidence": "high"})}})

    monkeypatch.setattr(ai_engine.httpx, "post", fake_post)
    big = [{"name": "Big.docx", "label": "Full document", "locator": "p:1",
            "content": "word " * 6000, "full_document": True}]
    ai_engine.answer_question("summarise", big)
    assert captured["payload"]["options"]["num_ctx"] == 8192
    assert captured["payload"]["keep_alive"] == "30m"


def test_num_predict_caps_per_feature(env, monkeypatch):
    _mock_models(monkeypatch)
    payloads = []

    def fake_post(url, json=None, timeout=None):
        payloads.append(json)
        schema_keys = set((json.get("format") or {}).get("properties") or {})
        if "explanation" in schema_keys:
            body = {"explanation": "Plain words.", "example": "An example."}
        elif "days_30" in schema_keys:
            body = {"summary": "Focus.", "days_30": ["Swap"], "days_60": [], "days_90": []}
        elif "answer" in schema_keys:
            body = {"answer": "A friendly answer."}
        else:
            body = {"answer": "ok", "citations": [1], "confidence": "high"}
        return _FakeResponse({"message": {"content": _json_dumps(body)}})

    monkeypatch.setattr(ai_engine.httpx, "post", fake_post)

    question = readiness.readiness_question("1.1")
    ai_engine.explain_readiness_question(
        question, question.get("level_name") or "Readiness", "Pilot", 3, "High")
    assert payloads[-1]["options"]["num_predict"] == 140
    assert payloads[-1]["keep_alive"] == "30m"
    assert payloads[-1]["options"]["num_ctx"] == 4096

    ai_engine.answer_client_report_question("Client context.", "What does this mean?")
    assert payloads[-1]["options"]["num_predict"] == 280

    ai_engine.draft_readiness_action_plan(
        {"client_name": "Example Water", "project_name": "Pilot"},
        {"stage_label": "Pilot", "verdict_label": "Not Ready",
         "actions": [{"type": "readiness", "category": 1, "question_id": "2.2",
                      "title": "A gap", "detail": "Scored 1"}]})
    assert payloads[-1]["options"]["num_predict"] == 400


# ------------------------------------------------------------------ pre-warm
def test_prewarm_sends_empty_generate_with_keep_alive(env, monkeypatch):
    _mock_models(monkeypatch)
    captured = {}

    def fake_post(url, json=None, timeout=None):
        captured["url"], captured["json"] = url, json
        return _FakeResponse({})

    monkeypatch.setattr(ai_engine.httpx, "post", fake_post)
    assert ai_engine.prewarm_active_model() is True
    assert captured["url"].endswith("/api/generate")
    assert captured["json"] == {"model": "gemma3:1b", "prompt": "", "keep_alive": "30m"}


def test_prewarm_fails_silently_when_offline(env, monkeypatch):
    _mock_models(monkeypatch, ())

    def boom(*args, **kwargs):
        raise ai_engine.httpx.ConnectError("refused")

    monkeypatch.setattr(ai_engine.httpx, "post", boom)
    assert ai_engine.prewarm_active_model() is False


# ------------------------------------------------------------------ caching
def test_explain_is_cached_in_sqlite_and_repeats_are_free(client, monkeypatch):
    _mock_models(monkeypatch)
    calls = []

    def fake_post(url, json=None, timeout=None):
        calls.append(json)
        return _FakeResponse({"message": {"content": _json_dumps(
            {"explanation": "This asks whether a named owner is accountable.",
             "example": "Name one sponsor before the pilot starts."})}})

    monkeypatch.setattr(ai_engine.httpx, "post", fake_post)
    aid = _create_assessment(client)

    first = client.post(f"/api/readiness/{aid}/explain", json={"question_id": "1.1"})
    assert first.status_code == 200, first.text
    assert "accountable" in first.json()["explanation"]
    assert len(calls) == 1

    second = client.post(f"/api/readiness/{aid}/explain", json={"question_id": "1.1"})
    assert second.status_code == 200
    assert second.json()["explanation"] == first.json()["explanation"]
    assert second.json()["cached"] is True
    assert len(calls) == 1  # served from SQLite, Ollama not called again

    row = db.get_explanation_cache("1.1", "gemma3:1b")
    assert row and row["model"] == "gemma3:1b"
    tables = {r["name"] for r in db.query("SELECT name FROM sqlite_master WHERE type='table'")}
    assert "explanation_cache" in tables


def test_explanation_cache_migrates_existing_database_in_place(env):
    db.reset_connection()
    for suffix in ("", "-wal", "-shm"):
        Path(str(config.DB_PATH) + suffix).unlink(missing_ok=True)
    conn = sqlite3.connect(config.DB_PATH)
    conn.execute(
        "CREATE TABLE readiness_assessments ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT,"
        "client_name TEXT NOT NULL DEFAULT '',"
        "project_name TEXT NOT NULL DEFAULT '',"
        "target_stage TEXT NOT NULL DEFAULT 'pilot',"
        "consultant_name TEXT NOT NULL DEFAULT '',"
        "created_at TEXT NOT NULL,"
        "updated_at TEXT NOT NULL,"
        "status TEXT NOT NULL DEFAULT 'draft')")
    conn.execute(
        "INSERT INTO readiness_assessments"
        "(client_name, project_name, target_stage, consultant_name, created_at, updated_at, status) "
        "VALUES ('Legacy Client', 'Legacy Project', 'pilot', 'Alex', "
        "'2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00', 'in_progress')")
    conn.commit()
    conn.close()
    db.reset_connection()

    tables = {row["name"] for row in db.query("SELECT name FROM sqlite_master WHERE type='table'")}
    assert "explanation_cache" in tables
    assert db.query_one("SELECT client_name FROM readiness_assessments")["client_name"] == \
        "Legacy Client"
    db.save_explanation_cache("1.1", "gemma3:1b", "Explained.", "Example.")
    assert db.get_explanation_cache("1.1", "gemma3:1b")["explanation"] == "Explained."
    assert db.get_explanation_cache("1.1", "gemma3:4b") is None


# ------------------------------------------------------------------ compact prompts
def _fake_client_payload() -> dict:
    return {
        "assessment": {"client_name": "Client A", "project_name": "Project A",
                       "target_stage_label": "Pilot"},
        "verdict": {"label": "Not ready yet", "headline": "Gaps remain."},
        "readiness": {"passed": 1, "required": 2, "items": [
            {"item_type": "readiness", "item_id": "1.1", "title": "Passing item about sponsors",
             "level_name": "Level 1", "score": 4, "score_label": "Well established",
             "minimum": 3, "status": "pass", "badge": "Ready", "why": "Fine."},
            {"item_type": "readiness", "item_id": "2.2", "title": "Failing item about data",
             "level_name": "Level 2", "score": 1, "score_label": "Just starting",
             "minimum": 3, "status": "gap", "badge": "Needs Attention", "why": "Gap."},
        ]},
        "development": {"required_complete": 0, "required_total": 1, "items": [
            {"item_type": "development", "item_id": "4A.1",
             "title": "Blocked development item", "foundation_name": "People",
             "status": "not_started", "status_label": "Not Started",
             "badge": "Required Before Pilot", "required_before_pilot": True, "why": "Needed."},
            {"item_type": "development", "item_id": "4A.2",
             "title": "Done development item", "foundation_name": "People",
             "status": "complete", "status_label": "Complete",
             "badge": "Ready", "required_before_pilot": True, "why": "Done."},
        ]},
    }


def test_client_context_sends_only_item_or_failed_gaps():
    payload = _fake_client_payload()
    item = payload["readiness"]["items"][0]
    specific = readiness.client_ai_context(payload, item)
    assert "Passing item about sponsors" in specific
    assert "Failing item about data" not in specific
    assert "Blocked development item" not in specific

    general = readiness.client_ai_context(payload)
    assert "Failing item about data" in general
    assert "Blocked development item" in general
    assert "Passing item about sponsors" not in general
    assert "Done development item" not in general


# ------------------------------------------------------------------ streaming
def test_streaming_document_ask(client, monkeypatch):
    _mock_models(monkeypatch)
    captured = {}

    def fake_stream(method, url, json=None, timeout=None):
        captured["url"], captured["payload"] = url, json
        return _FakeStream(["The fee is ", "$186,000 [1]."])

    monkeypatch.setattr(ai_engine.httpx, "stream", fake_stream)
    r = client.post("/api/ask/stream", json={"question": "What is the fixed fee?"})
    assert r.status_code == 200, r.text
    assert "text/event-stream" in r.headers["content-type"]
    assert "The fee is " in r.text and "$186,000 [1]." in r.text
    assert '"type": "token"' in r.text
    assert '"type": "done"' in r.text
    assert "The fee is $186,000 [1]." in r.text  # done event carries the full answer
    payload = captured["payload"]
    assert payload["stream"] is True
    assert payload["keep_alive"] == "30m"
    assert payload["model"] == "gemma3:1b"
    assert payload["options"]["num_ctx"] == 4096
    assert payload["options"]["num_predict"] == 280


def test_streaming_client_ask(client, monkeypatch):
    _mock_models(monkeypatch)
    captured = {}

    def fake_stream(method, url, json=None, timeout=None):
        captured["payload"] = json
        return _FakeStream(["This means ", "you are nearly ready."])

    monkeypatch.setattr(ai_engine.httpx, "stream", fake_stream)
    aid = _create_assessment(client)
    token = _share(client, aid)
    r = client.post(f"/api/client/{token}/ask/stream", json={
        "question": "What does this mean for us?",
        "item_type": "readiness", "item_id": "1.1",
    })
    assert r.status_code == 200, r.text
    assert "text/event-stream" in r.headers["content-type"]
    assert "you are nearly ready" in r.text
    assert captured["payload"]["stream"] is True
    assert captured["payload"]["options"]["num_predict"] == 280
    prompt = captured["payload"]["messages"][1]["content"]
    assert "Client A" not in prompt  # scoped to this assessment only (Example Water)
    assert "Example Water" in prompt


def test_streaming_explain_and_cache(client, monkeypatch):
    _mock_models(monkeypatch)
    captured = {}

    def fake_stream(method, url, json=None, timeout=None):
        captured["payload"] = json
        return _FakeStream([
            "This asks who owns the outcome. "
            "\nExample: Name one sponsor for the pilot."
        ])

    monkeypatch.setattr(ai_engine.httpx, "stream", fake_stream)
    aid = _create_assessment(client)
    r = client.post(f"/api/readiness/{aid}/explain/stream", json={"question_id": "1.1"})
    assert r.status_code == 200, r.text
    assert "text/event-stream" in r.headers["content-type"]
    assert "who owns the outcome" in r.text
    assert captured["payload"]["options"]["num_predict"] == 140
    assert captured["payload"]["stream"] is True

    # The streamed explanation populated the cache: the JSON endpoint is now free.
    def boom_post(*args, **kwargs):
        raise AssertionError("cached explanation should not call Ollama")

    monkeypatch.setattr(ai_engine.httpx, "post", boom_post)
    again = client.post(f"/api/readiness/{aid}/explain", json={"question_id": "1.1"})
    assert again.status_code == 200, again.text
    assert again.json()["cached"] is True
    assert "who owns the outcome" in again.json()["explanation"]


def test_streaming_action_plan(client, monkeypatch):
    _mock_models(monkeypatch)
    captured = {}

    def fake_stream(method, url, json=None, timeout=None):
        captured["payload"] = json
        return _FakeStream([
            "Summary: Close the gaps first.\n30 days:\n- Name an owner\n"
            "60 days:\n- Draft the policy\n90 days:\n- Reassess readiness"
        ])

    monkeypatch.setattr(ai_engine.httpx, "stream", fake_stream)
    aid = _create_assessment(client)  # unanswered: plenty of failed gaps
    r = client.post(f"/api/readiness/{aid}/action-plan/stream")
    assert r.status_code == 200, r.text
    assert "text/event-stream" in r.headers["content-type"]
    assert "Name an owner" in r.text
    assert captured["payload"]["options"]["num_predict"] == 400
    assert "Name an owner" in r.text  # parsed plan appears in the done event too


def test_streaming_client_ask_offline_fallback(client, monkeypatch):
    _mock_models(monkeypatch)

    def boom_stream(*args, **kwargs):
        raise ai_engine.httpx.ConnectError("refused")

    monkeypatch.setattr(ai_engine.httpx, "stream", boom_stream)
    aid = _create_assessment(client)
    token = _share(client, aid)
    r = client.post(f"/api/client/{token}/ask/stream",
                    json={"question": "What should we focus on first?"})
    assert r.status_code == 200, r.text
    assert ai_engine.CLIENT_AI_OFFLINE_MESSAGE in r.text
    assert '"offline": true' in r.text


def test_streaming_document_ask_offline_keeps_sources(client, monkeypatch):
    _mock_models(monkeypatch)

    def boom_stream(*args, **kwargs):
        raise ai_engine.httpx.ConnectError("refused")

    monkeypatch.setattr(ai_engine.httpx, "stream", boom_stream)
    r = client.post("/api/ask/stream", json={"question": "What is the fixed fee?"})
    assert r.status_code == 200, r.text
    assert "Local AI is not running yet" in r.text
    assert "Example Water" in r.text  # local passages are still returned for reading


def test_nonstreaming_endpoints_still_intact(client, monkeypatch):
    _mock_models(monkeypatch)
    monkeypatch.setattr(ai_engine.httpx, "post", lambda url, json=None, timeout=None:
                        _FakeResponse({"message": {"content": _json_dumps(
                            {"answer": "ok", "citations": [1], "confidence": "high"})}}))
    r = client.post("/api/ask", json={"question": "What is the fixed fee?"})
    assert r.status_code == 200, r.text
    assert r.json()["answer"] == "ok"
    assert r.json()["ai"] is True


# ------------------------------------------------------------------ advanced settings
def test_custom_num_ctx_and_keep_alive_persist_via_settings(client):
    r = client.post("/api/settings", json={"num_ctx": 8192, "keep_alive": "15m"})
    assert r.status_code == 200, r.text
    assert r.json()["settings"]["num_ctx"] == 8192
    assert r.json()["settings"]["keep_alive"] == "15m"
    assert config.load_settings()["num_ctx"] == 8192
    assert config.load_settings()["keep_alive"] == "15m"

    listed = client.get("/api/settings").json()
    assert listed["settings"]["num_ctx"] == 8192
    assert listed["settings"]["keep_alive"] == "15m"
    assert {"value": 4096, "label": "4096 — Fast default"} in listed["num_ctx_options"]
    assert {"value": 8192, "label": "8192 — Long documents"} in listed["num_ctx_options"]
    assert [o["label"] for o in listed["keep_alive_options"]] == [
        "5 minutes", "15 minutes", "30 minutes (Recommended)", "1 hour",
        "Always while app is open"]
    assert [o["value"] for o in listed["keep_alive_options"]] == [
        "5m", "15m", "30m", "1h", "-1"]

    # Changing one advanced value does not reset the other.
    r = client.post("/api/settings", json={"keep_alive": "1h"})
    assert r.json()["settings"]["keep_alive"] == "1h"
    assert r.json()["settings"]["num_ctx"] == 8192
    assert config.load_settings()["num_ctx"] == 8192
    assert config.load_settings()["keep_alive"] == "1h"


@pytest.mark.parametrize("keep_alive", ["5m", "15m", "30m", "1h", "-1"])
def test_each_keep_alive_option_persists(client, keep_alive):
    r = client.post("/api/settings", json={"keep_alive": keep_alive})
    assert r.status_code == 200, r.text
    assert r.json()["settings"]["keep_alive"] == keep_alive
    assert config.load_settings()["keep_alive"] == keep_alive
    assert client.get("/api/settings").json()["settings"]["keep_alive"] == keep_alive


@pytest.mark.parametrize("value, expected", [
    (0.0, 0.0), (0.2, 0.2), (0.5, 0.5), (0.7, 0.7), (1.0, 1.0), (1.4, 1.0), (-0.3, 0.0),
])
def test_temperature_steps_clamp_via_settings(client, value, expected):
    r = client.post("/api/settings", json={"temperature": value})
    assert r.status_code == 200, r.text
    assert r.json()["settings"]["temperature"] == expected
    assert config.load_settings()["temperature"] == expected


def test_saved_context_size_helpers(env):
    assert config.normalise_num_ctx(8192) == 8192
    assert config.normalise_num_ctx("4096") == 4096
    assert config.normalise_num_ctx(2048) == 4096
    assert config.normalise_keep_alive("15m") == "15m"
    assert config.normalise_keep_alive("1h") == "1h"
    assert config.normalise_keep_alive(-1) == "-1"
    assert config.normalise_keep_alive("30s") == "30m"
    assert config.keep_alive_for_ollama("-1") == -1
    assert config.keep_alive_for_ollama("15m") == "15m"
    # A saved 8192 window stays 8192 even for a short prompt; the 4096
    # default still bumps to 8192 only when a prompt needs it.
    assert ai_engine._context_size("short prompt", 8192) == 8192
    assert ai_engine._context_size("short prompt", 4096) == 4096
    assert ai_engine._context_size("x" * 30000, 4096) == 8192


def test_custom_num_ctx_and_keep_alive_pass_through_to_ollama_chat(env, monkeypatch):
    _mock_models(monkeypatch)
    captured = {}

    def fake_post(url, json=None, timeout=None):
        captured["payload"] = json
        return _FakeResponse({"message": {"content": _json_dumps(
            {"answer": "ok", "citations": [1], "confidence": "high"})}})

    monkeypatch.setattr(ai_engine.httpx, "post", fake_post)
    snippets = [{"name": "Doc.docx", "label": "p:1", "locator": "p:1",
                 "content": "The fixed fee is $186,000."}]

    config.save_settings({"num_ctx": 8192, "keep_alive": "15m"})
    assert ai_engine.answer_question("fee?", snippets)["answer"] == "ok"
    assert captured["payload"]["options"]["num_ctx"] == 8192
    assert captured["payload"]["keep_alive"] == "15m"

    config.save_settings({"keep_alive": "1h"})
    ai_engine.answer_question("fee?", snippets)
    assert captured["payload"]["options"]["num_ctx"] == 8192
    assert captured["payload"]["keep_alive"] == "1h"

    # Back to the defaults: fast model context and warmth are unchanged.
    config.save_settings({"num_ctx": 4096, "keep_alive": "30m"})
    ai_engine.answer_question("fee?", snippets)
    assert captured["payload"]["options"]["num_ctx"] == 4096
    assert captured["payload"]["keep_alive"] == "30m"
    assert captured["payload"]["model"] == "gemma3:1b"


def test_custom_keep_alive_passes_through_streaming_and_prewarm(env, monkeypatch):
    _mock_models(monkeypatch)
    config.save_settings({"num_ctx": 8192, "keep_alive": "1h"})

    captured = {}

    def fake_stream(method, url, json=None, timeout=None):
        captured["payload"] = json
        return _FakeStream([" streamed answer"])

    monkeypatch.setattr(ai_engine.httpx, "stream", fake_stream)
    assert "".join(ai_engine.stream_chat("sys", "hello")) == " streamed answer"
    assert captured["payload"]["keep_alive"] == "1h"
    assert captured["payload"]["options"]["num_ctx"] == 8192

    prewarm = {}

    def fake_post(url, json=None, timeout=None):
        prewarm["url"], prewarm["json"] = url, json
        return _FakeResponse({})

    monkeypatch.setattr(ai_engine.httpx, "post", fake_post)
    assert ai_engine.prewarm_active_model() is True
    assert prewarm["json"] == {"model": "gemma3:1b", "prompt": "", "keep_alive": "1h"}

    # "Always while app is open" is stored as "-1" and sent to Ollama as -1.
    config.save_settings({"keep_alive": "-1"})
    assert config.load_settings()["keep_alive"] == "-1"
    def fake_chat(url, json=None, timeout=None):
        prewarm["payload"] = json
        return _FakeResponse({"message": {"content": _json_dumps(
            {"answer": "ok", "citations": [1], "confidence": "high"})}})

    monkeypatch.setattr(ai_engine.httpx, "post", fake_chat)
    ai_engine.answer_question("fee?", [{"name": "Doc.docx", "label": "p:1", "locator": "p:1",
                                        "content": "The fixed fee is $186,000."}])
    assert prewarm["payload"]["keep_alive"] == -1
    assert prewarm["payload"]["options"]["num_ctx"] == 8192
