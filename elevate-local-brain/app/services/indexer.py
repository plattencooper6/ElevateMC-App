"""File indexing, debounced watchdog watcher, and Active Work Radar scoring."""
from __future__ import annotations

import hashlib
import logging
import math
import re
import threading
import time
from pathlib import Path

from .. import config, database as db
from ..parsers import docx_handler, pdf_handler, xlsx_handler
from ..storage.base import StorageProvider
from ..storage.local_onedrive import get_storage

log = logging.getLogger("workspace.indexer")

HANDLERS = {".docx": docx_handler, ".xlsx": xlsx_handler, ".pdf": pdf_handler}


def index_file(rel_path: str, force: bool = False) -> bool:
    st = get_storage()
    p = st.abs_path(rel_path)
    if not p.exists():
        remove_file(rel_path)
        return False
    ext = p.suffix.lower()
    parts = Path(rel_path).parts
    if ext not in HANDLERS or StorageProvider.is_ignored(p.name) or StorageProvider.is_ignored_relative(parts[:-1]):
        return False
    try:
        stat = p.stat()
    except OSError:
        remove_file(rel_path)
        return False
    if stat.st_size > config.MAX_FILE_BYTES:
        remove_file(rel_path)
        return False
    row = db.query_one("SELECT id, mtime, sha256 FROM documents WHERE rel_path=?", (rel_path,))
    if row and not force and abs(row["mtime"] - stat.st_mtime) < 1e-6:
        return False
    try:
        data = st.read_bytes(rel_path)
        chunks = HANDLERS[ext].chunks_for_index(data)
    except Exception as e:  # corrupt / locked / mid-write – try again on next event
        log.warning("index failed for %s: %s", rel_path, e)
        return False
    sha = hashlib.sha256(data).hexdigest()
    if row:
        doc_id = row["id"]
        db.execute("UPDATE documents SET size=?, mtime=?, sha256=?, indexed_at=? WHERE id=?",
                   (stat.st_size, stat.st_mtime, sha, time.time(), doc_id))
    else:
        doc_id = db.execute(
            "INSERT INTO documents(rel_path, name, ext, size, mtime, sha256, indexed_at) VALUES (?,?,?,?,?,?,?)",
            (rel_path, p.name, ext, stat.st_size, stat.st_mtime, sha, time.time())).lastrowid
    with db._lock:
        c = db.get_conn()
        c.execute("DELETE FROM fts_index WHERE doc_id=?", (doc_id,))
        c.executemany("INSERT INTO fts_index(doc_id, locator, label, content) VALUES (?,?,?,?)",
                      [(doc_id, ch["locator"], ch["label"], ch["content"]) for ch in chunks])
        c.commit()
    return True


def remove_file(rel_path: str) -> None:
    row = db.query_one("SELECT id FROM documents WHERE rel_path=?", (rel_path,))
    if row:
        db.execute("DELETE FROM fts_index WHERE doc_id=?", (row["id"],))
        db.execute("DELETE FROM documents WHERE id=?", (row["id"],))


def full_scan() -> int:
    st = get_storage()
    seen, n = set(), 0
    for f in st.list_files():
        seen.add(f.rel_path)
        n += index_file(f.rel_path)
    for r in db.query("SELECT rel_path FROM documents"):
        if r["rel_path"] not in seen:
            remove_file(r["rel_path"])
    return n


def rebuild_index() -> int:
    """Drop every FTS row and rebuild against the currently selected workspace."""
    db.execute("DELETE FROM fts_index")
    db.execute("DELETE FROM documents")
    return full_scan()


# ---------------------------------------------------------------- search
# Conversational filler is removed before FTS so a natural question such as
# "can you tell me what this is talking about" still leaves useful keywords.
_STOP = set("""a about again all also am an and any anything are as at be been being brief briefly
by can contain contains could cover covered covers describe detail details did discuss
discussed discussing do doc docs does doing done document documents explain file files find
for from give has have help here how i in include included includes info information is it its
just key kindly know list look looking main many may me might much must my need of on only or
our outline overview please point points read reading really recap regard regarding regards say
saying says show some something summarisation summarise summarised summarising summarization
summarize summarized summarizing summary summery summerise summerised summerize summerized
summerizing synopsis gist abstract talk talked talking talks tldr takeaway takeaways tell that
the their there these thing things this to us want was we were what when where which who whom
whose why will with would you your""".split())

# Words/phrases that ask for a whole-document answer rather than a keyword hit.
_BROAD_QUERY_RE = re.compile(
    r"\b(?:summ(?:a|e)r(?:y|ies|is(?:e|ed|ing|ation)?|iz(?:e|ed|ing|ation)?)|"
    r"overview|overveiw|tldr|tl;dr|gist|recap|synopsis|abstract|"
    r"key\s+(?:points?|takeaways?|findings?|messages?)|"
    r"main\s+(?:points?|ideas?|takeaways?)|"
    r"what(?:'s| is)?\s+(?:this|it|(?:this|the)\s+(?:document|file))\s+"
    r"(?:all\s+)?(?:talking\s+)?about|"
    r"tell\s+me\s+(?:what\s+)?(?:this|(?:this|the)\s+(?:document|file))\s+(?:is\s+)?"
    r"(?:about|talking\s+about))\b",
    re.I,
)

# A scoped document this small is sent to the model whole, with no keyword filtering.
SCOPED_FULL_TEXT_CHARS = 12_000


def _query_terms(text: str) -> list[str]:
    terms = []
    for raw in re.findall(r"[A-Za-z0-9]+", (text or "").lower()):
        if len(raw) < 2 or raw in _STOP:
            continue
        if raw not in terms:
            terms.append(raw)
    return terms


def is_broad_query(text: str) -> bool:
    """True for summary/overview questions, including common misspellings."""
    if _BROAD_QUERY_RE.search(text or ""):
        return True
    # Generic questions made entirely of filler words ("what is this about")
    # are broad requests too, not an empty keyword search.
    words = re.findall(r"[A-Za-z0-9]+", (text or "").lower())
    return len(words) >= 2 and not _query_terms(text)


def fts_query(text: str) -> str:
    """Build a forgiving FTS5 OR query with prefix matching for longer words."""
    parts = []
    for term in _query_terms(text):
        if len(term) >= 4:
            parts.append(f'"{term}"*')
        else:
            parts.append(f'"{term}"')
    return " OR ".join(parts)


SEARCH_EXTENSIONS = {".docx", ".xlsx", ".pdf"}


def normalize_ext(ext: str | None) -> str | None:
    """Return a canonical extension like '.docx', or None for 'all'."""
    if ext is None:
        return None
    value = ext.strip().lower()
    if value in ("", "all", "*"):
        return None
    if not value.startswith("."):
        value = f".{value}"
    if value not in SEARCH_EXTENSIONS:
        raise ValueError("ext must be one of: all, docx, xlsx, pdf")
    return value


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _short_snippet(content: str, size: int = 280) -> str:
    text = " ".join((content or "").split())
    return text if len(text) <= size else text[:size].rstrip() + " …"


def _fts_search(match: str, limit: int, doc_id: int | None, ext: str | None) -> list[dict]:
    sql = """SELECT f.doc_id, f.locator, f.label, d.rel_path, d.name, d.ext,
                    snippet(fts_index, 3, '[[', ']]', ' … ', 18) AS snippet,
                    f.content AS content, bm25(fts_index) AS rank
             FROM fts_index f JOIN documents d ON d.id = f.doc_id
             WHERE fts_index MATCH ? {extra} ORDER BY rank LIMIT ?"""
    params: list = [match]
    extra = ""
    if doc_id is not None:
        extra += "AND f.doc_id = ? "
        params.append(doc_id)
    if ext is not None:
        extra += "AND d.ext = ? "
        params.append(ext)
    params.append(limit)
    try:
        return db.query(sql.format(extra=extra), tuple(params))
    except Exception as e:
        log.warning("FTS query failed (%s): %s", match, e)
        return []


def _metadata_search(terms: list[str], limit: int, doc_id: int | None,
                     ext: str | None) -> list[dict]:
    """Find documents whose name or folder path matches the query terms."""
    if not terms or limit <= 0:
        return []
    clauses, params = [], []
    for term in terms:
        pattern = f"%{_escape_like(term)}%"
        clauses.append("(d.name LIKE ? ESCAPE '\\' OR d.rel_path LIKE ? ESCAPE '\\')")
        params.extend((pattern, pattern))
    extra, extra_params = "", []
    if doc_id is not None:
        extra += " AND d.id = ?"
        extra_params.append(doc_id)
    if ext is not None:
        extra += " AND d.ext = ?"
        extra_params.append(ext)
    sql = ("SELECT d.id AS doc_id, d.name, d.rel_path, d.ext FROM documents d "
           f"WHERE ({' OR '.join(clauses)}){extra}")
    try:
        rows = db.query(sql, tuple(params + extra_params))
    except Exception as e:
        log.warning("Metadata query failed: %s", e)
        return []
    scored = []
    for row in rows:
        haystack = f"{row['name']} {row['rel_path']}".lower()
        score = sum(1 for term in terms if term in haystack)
        if score:
            scored.append((score, row))
    scored.sort(key=lambda item: (-item[0], item[1]["name"].lower()))
    out = []
    for score, row in scored:
        if len(out) >= limit:
            break
        chunk = db.query_one(
            "SELECT locator, label, content FROM fts_index "
            "WHERE doc_id=? AND trim(content)<>'' ORDER BY rowid LIMIT 1",
            (row["doc_id"],))
        if not chunk:
            continue
        content = chunk["content"] or ""
        out.append({
            "doc_id": row["doc_id"], "locator": chunk["locator"], "label": chunk["label"],
            "rel_path": row["rel_path"], "name": row["name"], "ext": row["ext"],
            "snippet": _short_snippet(content), "content": content, "rank": 0.0,
        })
    return out


def search(q: str, limit: int = 20, doc_id: int | None = None, raw: bool = False,
           ext: str | None = None) -> list[dict]:
    if limit <= 0:
        return []
    ext = normalize_ext(ext)
    match = q if raw else fts_query(q)
    terms = _query_terms(q)
    body = _fts_search(match, limit, doc_id, ext) if match else []
    # A title or folder match should still surface when the body text doesn't
    # contain the exact query word (for example, a file name with a typo-free
    # client name but no matching paragraphs).
    metadata = _metadata_search(terms, limit, doc_id, ext)
    if metadata:
        seen_docs = {row["doc_id"] for row in body}
        metadata = [row for row in metadata if row["doc_id"] not in seen_docs]
    if metadata and body and len(body) >= limit:
        body = body[:limit - 1]  # leave room so a filename/path match is not dropped
    out, seen = [], set()
    for row in body + metadata:
        key = (row["doc_id"], row["locator"])
        if key in seen:
            continue
        seen.add(key)
        out.append(row)
        if len(out) >= limit:
            break
    if not out and _BROAD_QUERY_RE.search(q or ""):
        # A summary/overview question has no useful keywords; give the model
        # representative document text instead of an empty result.
        if doc_id is not None:
            return representative_document_chunks(doc_id, limit)
        return representative_workspace_chunks(limit, ext)
    return out


# ---------------------------------------------------------------- scoped ask retrieval
def document_chunks(doc_id: int) -> list[dict]:
    """Return every indexed chunk for one document, in document order."""
    return db.query(
        """SELECT f.doc_id, f.locator, f.label, f.content,
                  substr(f.content, 1, 400) AS snippet,
                  d.rel_path, d.name, d.ext, 0.0 AS rank
           FROM fts_index f JOIN documents d ON d.id = f.doc_id
           WHERE f.doc_id = ? AND trim(f.content) <> ''
           ORDER BY f.rowid""",
        (doc_id,))


def _full_document_snippet(chunks: list[dict]) -> list[dict]:
    text = "\n\n".join((c.get("content") or "").strip() for c in chunks
                       if (c.get("content") or "").strip())
    if not text:
        return []
    first = chunks[0]
    return [{
        "doc_id": first["doc_id"], "locator": first["locator"], "label": "Full document",
        "rel_path": first["rel_path"], "name": first["name"], "ext": first["ext"],
        "snippet": _short_snippet(text, 400), "content": text, "rank": 0.0,
        "full_document": True,
    }]


def representative_document_chunks(doc_id: int, limit: int = 6) -> list[dict]:
    """Opening chunks plus evenly spaced samples, for summaries of long files."""
    chunks = document_chunks(doc_id)
    if not chunks or limit <= 0:
        return []
    if len(chunks) <= limit:
        return chunks
    opening = chunks[:2]
    rest = chunks[2:]
    slots = limit - len(opening)
    if slots <= 0:
        return chunks[:limit]
    if slots == 1:
        picks = [rest[-1]]
    else:
        picks = [rest[round(i * (len(rest) - 1) / (slots - 1))] for i in range(slots)]
    return opening + picks


def scoped_ask_snippets(doc_id: int, question: str, limit: int = 6) -> list[dict]:
    """Retrieve context for "Ask about this document only"."""
    chunks = document_chunks(doc_id)
    if not chunks:
        return []
    full_text = "\n\n".join((c.get("content") or "").strip() for c in chunks
                            if (c.get("content") or "").strip())
    if len(full_text) <= SCOPED_FULL_TEXT_CHARS:
        return _full_document_snippet(chunks)
    hits = search(question, limit=limit, doc_id=doc_id)
    if hits and not is_broad_query(question):
        return hits
    return representative_document_chunks(doc_id, limit) or hits


def representative_workspace_chunks(limit: int = 6, ext: str | None = None) -> list[dict]:
    """Opening chunks across the workspace, used for broad whole-workspace questions."""
    if limit <= 0:
        return []
    extra, params = "", []
    if ext is not None:
        extra = " AND d.ext = ?"
        params.append(ext)
    rows = db.query(
        """SELECT d.id AS doc_id, d.name, d.rel_path, d.ext
           FROM documents d
           WHERE EXISTS (SELECT 1 FROM fts_index f
                         WHERE f.doc_id = d.id AND trim(f.content) <> '')
           {extra}
           ORDER BY d.mtime DESC, d.id""".format(extra=extra), tuple(params))
    out = []
    for row in rows:
        chunk = db.query_one(
            "SELECT locator, label, content, substr(content, 1, 400) AS snippet "
            "FROM fts_index WHERE doc_id=? AND trim(content)<>'' ORDER BY rowid LIMIT 1",
            (row["doc_id"],))
        if not chunk:
            continue
        out.append({
            "doc_id": row["doc_id"], "locator": chunk["locator"], "label": chunk["label"],
            "rel_path": row["rel_path"], "name": row["name"], "ext": row["ext"],
            "snippet": chunk["snippet"], "content": chunk["content"], "rank": 0.0,
        })
        if len(out) >= limit:
            break
    return out


def ask_snippets(question: str, doc_id: int | None = None, limit: int = 6) -> list[dict]:
    """Choose the best context for an Ask request (scoped or workspace-wide)."""
    if doc_id is not None:
        return scoped_ask_snippets(doc_id, question, limit)
    hits = search(question, limit=limit)
    if hits or not is_broad_query(question):
        return hits
    return representative_workspace_chunks(limit)


# ---------------------------------------------------------------- radar
def _lock_file_open(p: Path) -> bool:
    """Office creates '~$' owner files while a document is open (name may be truncated)."""
    try:
        for f in p.parent.glob("~$*"):
            tail = f.name[2:]
            if tail and p.name.endswith(tail[-max(1, len(tail)):]) and len(tail) >= 4:
                return True
    except OSError:
        pass
    return False


def radar(limit: int = 8) -> list[dict]:
    now = time.time()
    st = get_storage()
    out = []
    for d in db.query("SELECT * FROM documents"):
        age_m = max(0, now - d["mtime"]) / 3600
        age_o = max(0, now - (d["last_opened"] or 0)) / 3600
        age_e = max(0, now - (d["last_edited"] or 0)) / 3600
        open_now = _lock_file_open(st.abs_path(d["rel_path"]))
        score = (0.45 * math.exp(-age_m / 8) + 0.30 * math.exp(-age_o / 12)
                 + 0.15 * min(d["edit_count"], 10) / 10 * math.exp(-age_e / 48)
                 + 0.10 * min(d["open_count"], 10) / 10 + (0.5 if open_now else 0))
        reasons = []
        if open_now:
            reasons.append("Open in Office right now")
        if age_m < 1:
            reasons.append("Saved in the last hour")
        elif age_m < 24:
            reasons.append(f"Saved {int(age_m)}h ago")
        if age_o < 24 and d["last_opened"]:
            reasons.append(f"Opened in {config.APP_NAME} today")
        if d["edit_count"]:
            reasons.append(f"{d['edit_count']} AI-assisted edit(s)")
        out.append({**d, "score": round(score, 4), "reasons": reasons, "open_now": open_now})
    out.sort(key=lambda r: r["score"], reverse=True)
    return out[:limit]


def mark_opened(doc_id: int) -> None:
    db.execute("UPDATE documents SET last_opened=?, open_count=open_count+1 WHERE id=?", (time.time(), doc_id))


def mark_edited(rel_path: str) -> None:
    db.execute("UPDATE documents SET last_edited=?, edit_count=edit_count+1 WHERE rel_path=?",
               (time.time(), rel_path))


# ---------------------------------------------------------------- watcher
class DebouncedWatcher:
    def __init__(self, delay: float = 1.5):
        self.delay = delay
        self.pending: dict[str, float] = {}
        self.lock = threading.Lock()
        self.observer = None
        self._stop = threading.Event()

    def _queue(self, path: str) -> None:
        p = Path(path)
        if StorageProvider.is_ignored(p.name) or p.suffix.lower() not in config.SUPPORTED_EXT:
            return
        try:
            rel = get_storage().rel(p)
        except ValueError:
            return
        if StorageProvider.is_ignored_relative(Path(rel).parts[:-1]):
            return
        with self.lock:
            self.pending[rel] = time.time() + self.delay

    def start(self) -> None:
        from watchdog.events import FileSystemEventHandler
        from watchdog.observers import Observer

        watcher = self

        class H(FileSystemEventHandler):
            def on_any_event(self, event):
                if event.is_directory:
                    return
                watcher._queue(event.src_path)
                dest = getattr(event, "dest_path", None)
                if dest:
                    watcher._queue(dest)

        self.observer = Observer()
        self.observer.schedule(H(), str(get_storage().root), recursive=True)
        self.observer.daemon = True
        self.observer.start()
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self) -> None:
        while not self._stop.is_set():
            time.sleep(0.5)
            now = time.time()
            with self.lock:
                due = [k for k, t in self.pending.items() if t <= now]
                for k in due:
                    self.pending.pop(k, None)
            for rel in due:
                try:
                    index_file(rel)
                except Exception as e:
                    log.warning("reindex error %s: %s", rel, e)

    def stop(self) -> None:
        self._stop.set()
        if self.observer:
            self.observer.stop()
            try:
                self.observer.join(timeout=2)
            except RuntimeError:
                pass
