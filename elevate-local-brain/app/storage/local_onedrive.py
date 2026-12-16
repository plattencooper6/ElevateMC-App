"""Local folder implementation of StorageProvider with Version Recovery snapshots."""
from __future__ import annotations

import hashlib
import os
import shutil
import stat
import time
from datetime import datetime
from pathlib import Path, PurePosixPath

from .. import config, database as db
from .base import FileInfo, FileInUseError, StorageProvider


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


class LocalOneDrive(StorageProvider):
    def __init__(self, root: Path | None = None, vault: Path | None = None):
        self.root = Path(root or config.ONEDRIVE_DIR).resolve()
        self.vault = Path(vault or config.RECOVERY_DIR).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.vault.mkdir(parents=True, exist_ok=True)

    # ---- paths -------------------------------------------------------
    def abs_path(self, rel_path: str) -> Path:
        p = (self.root / Path(*PurePosixPath(rel_path).parts)).resolve()
        if self.root not in p.parents and p != self.root:
            raise ValueError("Path escapes the OneDrive root")
        return p

    def rel(self, p: Path) -> str:
        return p.resolve().relative_to(self.root).as_posix()

    def list_files(self) -> list[FileInfo]:
        out = []
        # Prune ignored directories during the walk so node_modules, .git and
        # similar folders are never traversed on a large cloud drive.
        for dirpath, dirnames, filenames in os.walk(self.root):
            dirnames[:] = sorted(d for d in dirnames if not self.is_ignored_dir(d))
            for name in sorted(filenames):
                if self.is_ignored(name):
                    continue
                p = Path(dirpath) / name
                if p.suffix.lower() not in config.SUPPORTED_EXT or p.is_symlink():
                    continue
                try:
                    st = p.stat()
                except OSError:
                    continue
                if not stat.S_ISREG(st.st_mode) or st.st_size > config.MAX_FILE_BYTES:
                    continue
                out.append(FileInfo(self.rel(p), p.name, p.suffix.lower(), st.st_size, st.st_mtime))
        return out

    # ---- io ----------------------------------------------------------
    def read_bytes(self, rel_path: str) -> bytes:
        p = self.abs_path(rel_path)
        for attempt in range(4):
            try:
                return p.read_bytes()
            except PermissionError:
                if attempt == 3:
                    raise FileInUseError(f"'{p.name}' is open in another program. Close it and retry.")
                time.sleep(0.4)
        raise FileInUseError(p.name)

    def _atomic_write(self, p: Path, data: bytes) -> None:
        tmp = p.with_name(f"~workspace_{p.name}.{os.getpid()}.tmp")
        tmp.write_bytes(data)
        for attempt in range(5):
            try:
                os.replace(tmp, p)
                return
            except PermissionError:
                if attempt == 4:
                    tmp.unlink(missing_ok=True)
                    raise FileInUseError(
                        f"'{p.name}' is locked (probably open in Word/Excel). Close it and try again.")
                time.sleep(0.5)

    def write_bytes(self, rel_path: str, data: bytes, *, reason: str, kind: str = "pre_edit") -> dict:
        p = self.abs_path(rel_path)
        snap = None
        if p.exists():
            snap = self.snapshot(rel_path, kind, note=reason)  # ALWAYS snapshot first
        p.parent.mkdir(parents=True, exist_ok=True)
        self._atomic_write(p, data)
        db.audit("write", rel_path, {"reason": reason, "snapshot_id": snap and snap["id"]})
        return snap or {}

    # ---- vault -------------------------------------------------------
    def snapshot(self, rel_path: str, kind: str, note: str = "", data: bytes | None = None,
                 subdir: str | None = None) -> dict:
        if data is None:
            data = self.read_bytes(rel_path)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        src = PurePosixPath(rel_path)
        folder = self.vault / (subdir or "snapshots") / src.parent.as_posix().replace("/", "__")
        folder.mkdir(parents=True, exist_ok=True)
        dest = folder / f"{src.stem}__{kind}__{stamp}{src.suffix}"
        dest.write_bytes(data)
        cur = db.execute(
            "INSERT INTO versions(rel_path, snapshot_path, kind, sha256, note, created_at) VALUES (?,?,?,?,?,?)",
            (rel_path, str(dest), kind, sha256_bytes(data), note, db.now_iso()))
        return {"id": cur.lastrowid, "path": str(dest), "kind": kind}

    def list_versions(self, rel_path: str | None = None) -> list[dict]:
        if rel_path:
            return db.query("SELECT * FROM versions WHERE rel_path=? ORDER BY id DESC", (rel_path,))
        return db.query("SELECT * FROM versions ORDER BY id DESC LIMIT 500")

    def version_bytes(self, version_id: int) -> tuple[dict, bytes]:
        v = db.query_one("SELECT * FROM versions WHERE id=?", (version_id,))
        if not v:
            raise KeyError("version not found")
        return v, Path(v["snapshot_path"]).read_bytes()

    def restore(self, version_id: int) -> dict:
        v, data = self.version_bytes(version_id)
        snap = self.write_bytes(v["rel_path"], data, reason=f"restore of version #{version_id}",
                                kind="pre_restore")
        db.audit("restore", v["rel_path"], {"version_id": version_id, "pre_restore_snapshot": snap.get("id")})
        return {"restored": v, "pre_restore_snapshot": snap}

    def copy_into_vault(self, src: Path, rel_path: str, kind: str, note: str, subdir: str) -> dict:
        return self.snapshot(rel_path, kind, note, data=Path(src).read_bytes(), subdir=subdir)


_default: LocalOneDrive | None = None


def get_storage() -> LocalOneDrive:
    global _default
    if _default is None or _default.root != config.ONEDRIVE_DIR.resolve():
        _default = LocalOneDrive()
    return _default


def reset_storage() -> None:
    global _default
    _default = None
