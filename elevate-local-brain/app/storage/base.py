"""Abstract storage interface.

The local test folder implements this today; a Microsoft Graph / OneDrive
provider (delta sync, eTags, version history) can implement the same contract later.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path


class FileInUseError(Exception):
    """Raised when a file is locked (e.g. open in Word/Excel on Windows)."""


@dataclass
class FileInfo:
    rel_path: str
    name: str
    ext: str
    size: int
    mtime: float


NOISE_DIRS = {
    ".git", ".svn", ".hg", "node_modules", ".venv", "venv", "__pycache__", ".idea", ".vscode",
    "$recycle.bin", "system volume information", "lost+found", ".tmp", ".cache", "_recovery",
}


class StorageProvider(ABC):
    @abstractmethod
    def list_files(self) -> list[FileInfo]: ...

    @abstractmethod
    def abs_path(self, rel_path: str) -> Path: ...

    @abstractmethod
    def read_bytes(self, rel_path: str) -> bytes: ...

    @abstractmethod
    def write_bytes(self, rel_path: str, data: bytes, *, reason: str) -> dict:
        """Write file content. MUST snapshot the existing file first. Returns snapshot info."""

    @abstractmethod
    def snapshot(self, rel_path: str, kind: str, note: str = "", data: bytes | None = None) -> dict: ...

    @abstractmethod
    def list_versions(self, rel_path: str | None = None) -> list[dict]: ...

    @abstractmethod
    def restore(self, version_id: int) -> dict: ...

    @staticmethod
    def is_ignored(name: str) -> bool:
        n = name.lower()
        return (n.startswith("~$") or n.endswith(".tmp") or n.startswith(".")
                or n.startswith("~") or n == "desktop.ini" or n == "thumbs.db")

    @staticmethod
    def is_ignored_dir(name: str) -> bool:
        n = name.lower()
        return n.startswith(".") or n in NOISE_DIRS

    @classmethod
    def is_ignored_relative(cls, parts) -> bool:
        return any(cls.is_ignored(part) or cls.is_ignored_dir(part) for part in parts)
