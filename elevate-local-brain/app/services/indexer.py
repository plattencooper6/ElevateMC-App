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

log = logging.getLogger("brain.indexer")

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
_STOP = set("""a an and are as at be by can could did do does for from has have how i in is it its me my
of on or our please show tell that the their there these this to us was we what when where which who
why will with would you your about find give list any all""".split())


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


def fts_query(text: str) -> str:
    terms = [t for t in re.findall(r"[A-Za-z0-9][A-Za-z0-9'\-]*", text.lower()) if t not in _STOP and len(t) > 1]
    terms = [t.replace("'", "").replace("-", " ") for t in terms]
    if not terms:
        return ""
    return " OR ".join(f'"{t}"' for t in dict.fromkeys(terms))


def search(q: str, limit: int = 20, doc_id: int | None = None, raw: bool = False,
           ext: str | None = None) -> list[dict]:
    match = q if raw else fts_query(q)
    if not match:
        return []
    ext = normalize_ext(ext)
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
            reasons.append("Opened in Elevate MC today")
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
