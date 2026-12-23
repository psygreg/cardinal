"""Cross-project USER_CARDINAL.md preference memory (stdlib only)."""

from __future__ import annotations

import os
import threading
from pathlib import Path

from .embeddings import EmbeddingClient, select_relevant
from .memory import MEMORY_CHUNK_MAX_CHARS, _clip, _norm, _ws, parse_memory_chunks

USER_MEMORY_HEADER = (
    "# USER_CARDINAL\n\n"
    "<!-- Cross-project user preferences read by Cardinal. Repository instructions "
    "and project docs take precedence over these preferences. -->\n"
)


def user_memory_path() -> Path:
    override = os.environ.get("CARDINAL_USER_MEMORY_PATH", "").strip()
    if override:
        return Path(override).expanduser()
    config_home = os.environ.get("XDG_CONFIG_HOME", "").strip()
    base = Path(config_home).expanduser() if config_home else Path.home() / ".config"
    return base / "cardinal" / "USER_CARDINAL.md"


class UserMemory:
    def __init__(self, path: str | Path | None = None) -> None:
        self._path = Path(path) if path is not None else user_memory_path()
        self._lock = threading.RLock()

    @property
    def path(self) -> Path:
        return self._path

    @property
    def exists(self) -> bool:
        return self._path.is_file()

    def ensure_file(self) -> None:
        with self._lock:
            if self._path.is_file():
                return
            self._path.parent.mkdir(parents=True, exist_ok=True)
            with self._path.open("x", encoding="utf-8") as handle:
                handle.write(USER_MEMORY_HEADER)

    def retrieve(self, client: EmbeddingClient, query: str, *, top_k: int = 4, min_score: float = 0.3) -> str | None:
        if not self.exists or not query or not query.strip():
            return None
        try:
            chunks = parse_memory_chunks(self._path.read_text(encoding="utf-8", errors="replace"))
        except OSError:
            return None
        chunks = chunks[-400:]
        if not chunks:
            return None
        documents = [f"{chunk.title}\n{chunk.text}" for chunk in chunks]
        try:
            matches = select_relevant(
                client, query.strip(), documents, top_k=top_k, min_score=min_score,
                task="search", stable=True,
            )
        except Exception:
            return None
        if not matches:
            return None
        lines: list[str] = []
        for index, _score in matches:
            if not 0 <= index < len(chunks):
                continue
            lines.append(f"- {_ws(chunks[index].text)[: MEMORY_CHUNK_MAX_CHARS]}")
        if not lines:
            return None
        return (
            "[User preference memory] Standing preferences from USER_CARDINAL.md "
            "(repository instructions and project docs take precedence):\n"
            + "\n".join(lines[:8])
            + "\nLocal edits apply immediately; use cardinal_remember_user/cardinal_forget_user to change these."
        )

    def remember(self, preference: str) -> dict[str, object]:
        clean = _clip(_ws(preference), 900)
        result: dict[str, object] = {"written": False, "duplicate": False, "error": ""}
        if not clean:
            result["error"] = "No preference was supplied."
            return result
        with self._lock:
            self.ensure_file()
            try:
                text = self._path.read_text(encoding="utf-8", errors="replace")
            except OSError as exc:
                result["error"] = str(exc)
                return result
            if clean.casefold() in text.casefold():
                result["duplicate"] = True
                return result
            addition = f"- {clean}\n"
            try:
                self._path.write_text(text.rstrip() + "\n" + addition, encoding="utf-8")
            except OSError as exc:
                result["error"] = str(exc)
                return result
            result["written"] = True
            return result

    def forget(self, query: str) -> dict[str, object]:
        needle = _norm(query)
        result: dict[str, object] = {"removed": [], "candidates": [], "error": ""}
        if not needle:
            result["error"] = "No preference was supplied."
            return result
        if not self.exists:
            return result
        with self._lock:
            try:
                text = self._path.read_text(encoding="utf-8", errors="replace")
            except OSError as exc:
                result["error"] = str(exc)
                return result
            lines = text.splitlines()
            exact: list[int] = []
            partial: list[int] = []
            for index, line in enumerate(lines):
                if not line.lstrip().startswith(("-", "*", "+")):
                    continue
                body = _norm(line.lstrip()[1:])
                if not body:
                    continue
                if body == needle:
                    exact.append(index)
                elif len(needle) >= 3 and needle in body:
                    partial.append(index)
            chosen = exact or (partial if len(partial) == 1 else [])
            if not chosen and len(partial) > 1:
                result["candidates"] = [lines[i].lstrip()[1:].strip() for i in partial[:8]]
                return result
            if not chosen:
                return result
            removed = [lines[i].lstrip()[1:].strip() for i in chosen]
            kept = [line for i, line in enumerate(lines) if i not in set(chosen)]
            try:
                self._path.write_text("\n".join(kept).rstrip() + "\n", encoding="utf-8")
            except OSError as exc:
                result["error"] = str(exc)
                return result
            result["removed"] = removed
            return result
