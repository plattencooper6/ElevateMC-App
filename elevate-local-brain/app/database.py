"""SQLite schema + helpers (documents, FTS5 index, versions, conflicts, audit log)."""
from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path

from . import config

_lock = threading.RLock()
_conn: sqlite3.Connection | None = None
_conn_path: Path | None = None

SCHEMA = """
CREATE TABLE IF NOT EXISTS documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rel_path TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    ext TEXT NOT NULL,
    size INTEGER DEFAULT 0,
    mtime REAL DEFAULT 0,
    sha256 TEXT,
    indexed_at REAL DEFAULT 0,
    last_opened REAL DEFAULT 0,
    open_count INTEGER DEFAULT 0,
    edit_count INTEGER DEFAULT 0,
    last_edited REAL DEFAULT 0
);
CREATE VIRTUAL TABLE IF NOT EXISTS fts_index USING fts5(
    doc_id UNINDEXED, locator UNINDEXED, label UNINDEXED, content,
    tokenize = 'porter unicode61'
);
CREATE TABLE IF NOT EXISTS versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rel_path TEXT NOT NULL,
    snapshot_path TEXT NOT NULL,
    kind TEXT NOT NULL,          -- pre_edit | pre_merge | pc_copy | phone_copy | base | pre_restore
    sha256 TEXT,
    note TEXT,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conflicts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rel_path TEXT NOT NULL,
    base_path TEXT NOT NULL,
    pc_path TEXT NOT NULL,
    phone_path TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',   -- open | resolved
    resolution TEXT,
    detail TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    action TEXT NOT NULL,
    rel_path TEXT,
    detail TEXT
);
CREATE TABLE IF NOT EXISTS readiness_assessments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_name TEXT NOT NULL DEFAULT '',
    project_name TEXT NOT NULL DEFAULT '',
    target_stage TEXT NOT NULL DEFAULT 'pilot',
    consultant_name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    share_token TEXT,
    client_review_status TEXT NOT NULL DEFAULT 'none',
    client_reviewer_name TEXT,
    client_submitted_at TEXT
);
CREATE TABLE IF NOT EXISTS readiness_responses (
    assessment_id INTEGER NOT NULL,
    question_id TEXT NOT NULL,
    score INTEGER,
    notes TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (assessment_id, question_id),
    FOREIGN KEY (assessment_id) REFERENCES readiness_assessments(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS development_responses (
    assessment_id INTEGER NOT NULL,
    question_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'not_started',
    response_text TEXT NOT NULL DEFAULT '',
    owner TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (assessment_id, question_id),
    FOREIGN KEY (assessment_id) REFERENCES readiness_assessments(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_readiness_responses_assessment
    ON readiness_responses(assessment_id);
CREATE INDEX IF NOT EXISTS idx_development_responses_assessment
    ON development_responses(assessment_id);
CREATE TABLE IF NOT EXISTS client_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    assessment_id INTEGER NOT NULL,
    item_type TEXT NOT NULL,          -- readiness | development | general
    item_id TEXT NOT NULL,            -- e.g. 2.2, 4A.1, general
    comment_text TEXT NOT NULL DEFAULT '',
    author_name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (assessment_id, item_type, item_id),
    FOREIGN KEY (assessment_id) REFERENCES readiness_assessments(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_client_comments_assessment
    ON client_comments(assessment_id);
CREATE TABLE IF NOT EXISTS explanation_cache (
    question_id TEXT NOT NULL,
    model TEXT NOT NULL,
    explanation TEXT NOT NULL DEFAULT '',
    example TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (question_id, model)
);
"""

# Columns added after the first release. Existing databases are migrated in place
# the first time they are opened, so no user data or assessments are lost.
READINESS_CLIENT_COLUMNS = (
    ("share_token", "share_token TEXT"),
    ("client_review_status", "client_review_status TEXT NOT NULL DEFAULT 'none'"),
    ("client_reviewer_name", "client_reviewer_name TEXT"),
    ("client_submitted_at", "client_submitted_at TEXT"),
)


def now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {str(row[1]) for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}


EXPLANATION_CACHE_DDL = """
CREATE TABLE IF NOT EXISTS explanation_cache (
    question_id TEXT NOT NULL,
    model TEXT NOT NULL,
    explanation TEXT NOT NULL DEFAULT '',
    example TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (question_id, model)
)
"""


def get_explanation_cache(question_id: str, model: str) -> dict | None:
    """Return a cached plain-English explanation for (question_id, model)."""
    if not question_id or not model:
        return None
    return query_one(
        "SELECT question_id, model, explanation, example, created_at, updated_at "
        "FROM explanation_cache WHERE question_id=? AND model=?",
        (str(question_id), str(model)),
    )


def save_explanation_cache(question_id: str, model: str, explanation: str,
                           example: str = "") -> dict | None:
    """Insert or replace a cached explanation. Empty explanations are not cached."""
    explanation = str(explanation or "").strip()
    if not question_id or not model or not explanation:
        return None
    now = now_iso()
    execute(
        "INSERT INTO explanation_cache(question_id, model, explanation, example, created_at, updated_at) "
        "VALUES (?,?,?,?,?,?) ON CONFLICT(question_id, model) DO UPDATE SET "
        "explanation=excluded.explanation, example=excluded.example, "
        "updated_at=excluded.updated_at",
        (str(question_id), str(model), explanation, str(example or ""), now, now),
    )
    return get_explanation_cache(str(question_id), str(model))


# Aliases for callers that use the other natural verb.
set_explanation_cache = save_explanation_cache
put_explanation_cache = save_explanation_cache


def _migrate(conn: sqlite3.Connection) -> None:
    """Add client-review fields to databases created by earlier versions."""
    # Safe in-place migration: created if missing, existing rows untouched.
    conn.execute(EXPLANATION_CACHE_DDL)
    columns = _table_columns(conn, "readiness_assessments")
    for name, ddl in READINESS_CLIENT_COLUMNS:
        if name not in columns:
            conn.execute(f"ALTER TABLE readiness_assessments ADD COLUMN {ddl}")
    # A partial/regular unique index allows any number of NULL tokens while keeping
    # each shared assessment link unique.
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_readiness_share_token "
        "ON readiness_assessments(share_token)"
    )
    conn.commit()


def get_conn() -> sqlite3.Connection:
    global _conn, _conn_path
    with _lock:
        if _conn is None or _conn_path != config.DB_PATH:
            config.ensure_dirs()
            _conn = sqlite3.connect(str(config.DB_PATH), check_same_thread=False)
            _conn.row_factory = sqlite3.Row
            _conn.execute("PRAGMA journal_mode=WAL")
            _conn.execute("PRAGMA foreign_keys=ON")
            _conn.executescript(SCHEMA)
            _migrate(_conn)
            _conn_path = config.DB_PATH
        return _conn


def reset_connection() -> None:
    global _conn, _conn_path
    with _lock:
        if _conn is not None:
            _conn.close()
        _conn, _conn_path = None, None


def execute(sql: str, params: tuple | dict = ()) -> sqlite3.Cursor:
    with _lock:
        c = get_conn()
        cur = c.execute(sql, params)
        c.commit()
        return cur


def query(sql: str, params: tuple | dict = ()) -> list[dict]:
    with _lock:
        return [dict(r) for r in get_conn().execute(sql, params).fetchall()]


def query_one(sql: str, params: tuple | dict = ()) -> dict | None:
    rows = query(sql, params)
    return rows[0] if rows else None


def audit(action: str, rel_path: str | None = None, detail: dict | str | None = None) -> None:
    if isinstance(detail, dict):
        detail = json.dumps(detail, default=str)
    execute("INSERT INTO audit_log(ts, action, rel_path, detail) VALUES (?,?,?,?)",
            (now_iso(), action, rel_path, detail))
