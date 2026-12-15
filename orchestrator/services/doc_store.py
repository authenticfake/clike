"""The project documents CLike indexes (attachments, Harper artifacts, KIT sources), kept whole on disk.

Harper reads them by path: a dependency's sources for a KIT, the attachments of a phase. A path read returns
the document exactly as indexed (the vector store rebuilt it from overlapping chunks, with the overlaps
repeated). Search is by keywords (SQLite FTS5, ranked with BM25), which needs no embeddings and no service; the
vector store (services/rag_store.py, CLIKE_VECTOR_STORE=qdrant) adds semantic search when it is enabled.

One SQLite file in CLike's state directory (CLIKE_STATE_DIR/rag/documents.sqlite), all projects in it, each
document under (project, path).
"""

from __future__ import annotations

import hashlib
import os
import re
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict, Iterable, Iterator, List, Optional

# A search hit is the passage of a document that matches best, about the size of a vector-store chunk.
PASSAGE_CHARS = 3200
PASSAGE_STEP = 2880
_WORD = re.compile(r"\w+", re.UNICODE)


def _norm_path(p: str) -> str:
    return re.sub(r"[\\]+", "/", (p or "").strip())


def _sha1(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8", "ignore")).hexdigest()


def _db_path() -> Path:
    explicit = os.getenv("CLIKE_RAG_DB")
    if explicit:
        return Path(explicit)
    state = os.getenv("CLIKE_STATE_DIR") or os.path.join(os.getenv("RUNS_DIR", "runs"), "state")
    return Path(state) / "rag" / "documents.sqlite"


def _passage_count(length: int) -> int:
    return 1 if length <= PASSAGE_CHARS else -(-(length - PASSAGE_CHARS) // PASSAGE_STEP) + 1


def _passages(text: str) -> List[str]:
    if len(text) <= PASSAGE_CHARS:
        return [text]
    return [text[i:i + PASSAGE_CHARS] for i in range(0, len(text) - PASSAGE_CHARS + PASSAGE_STEP, PASSAGE_STEP)]


def _fts_query(query: str) -> str:
    """Any of the query's words, each quoted (no FTS syntax from the user reaches SQLite)."""
    words = list(dict.fromkeys(w.lower() for w in _WORD.findall(query or "") if len(w) > 1))[:32]
    return " OR ".join(f'"{w}"' for w in words)


class DocStore:
    def __init__(self, path: Optional[Path] = None):
        self.path = Path(path) if path else _db_path()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._db() as db:
            db.executescript(
                """
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS docs (
                    project TEXT NOT NULL, path TEXT NOT NULL, sha TEXT NOT NULL, text TEXT NOT NULL,
                    updated REAL NOT NULL, PRIMARY KEY (project, path));
                CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
                    project UNINDEXED, path UNINDEXED, text, tokenize='unicode61');
                """
            )

    @contextmanager
    def _db(self) -> Iterator[sqlite3.Connection]:
        db = sqlite3.connect(self.path, timeout=30)
        try:
            yield db
            db.commit()
        finally:
            db.close()

    # -- writes ---------------------------------------------------------------------------------------------

    def put(self, project: str, docs: Iterable[Dict[str, Any]]) -> Dict[str, int]:
        """Stores whole documents; a document whose text did not change is left as it is."""
        indexed = unchanged = 0
        with self._db() as db:
            for d in docs:
                path = _norm_path(d.get("path") or "")
                text = d.get("text") if isinstance(d.get("text"), str) else ""
                if not path or not text.strip():
                    continue
                sha = _sha1(text)
                row = db.execute("SELECT sha FROM docs WHERE project=? AND path=?", (project, path)).fetchone()
                if row and row[0] == sha:
                    unchanged += 1
                    continue
                db.execute("DELETE FROM docs_fts WHERE project=? AND path=?", (project, path))
                db.execute(
                    "INSERT OR REPLACE INTO docs(project, path, sha, text, updated) VALUES (?,?,?,?,?)",
                    (project, path, sha, text, time.time()),
                )
                db.execute("INSERT INTO docs_fts(project, path, text) VALUES (?,?,?)", (project, path, text))
                indexed += 1
        return {"indexed": indexed, "unchanged": unchanged}

    def purge_paths(self, project: str, paths: Iterable[str]) -> int:
        wanted = sorted({_norm_path(p) for p in paths or [] if p})
        with self._db() as db:
            for p in wanted:
                db.execute("DELETE FROM docs WHERE project=? AND path=?", (project, p))
                db.execute("DELETE FROM docs_fts WHERE project=? AND path=?", (project, p))
        return len(wanted)

    def purge(self, project: str, path_prefix: Optional[str] = None) -> int:
        with self._db() as db:
            if path_prefix:
                like = _norm_path(path_prefix).replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
                paths = [r[0] for r in db.execute(
                    "SELECT path FROM docs WHERE project=? AND path LIKE ? ESCAPE '\\'", (project, like))]
            else:
                paths = [r[0] for r in db.execute("SELECT path FROM docs WHERE project=?", (project,))]
        return self.purge_paths(project, paths)

    # -- reads ----------------------------------------------------------------------------------------------

    def get(self, project: str, paths: Iterable[str], max_chars: Optional[int] = None) -> List[Dict[str, Any]]:
        """The documents of these exact paths, in the order asked, exactly as indexed (cut at max_chars)."""
        wanted = [p for p in dict.fromkeys(_norm_path(p) for p in paths or []) if p]
        out: List[Dict[str, Any]] = []
        with self._db() as db:
            for p in wanted:
                row = db.execute("SELECT text FROM docs WHERE project=? AND path=?", (project, p)).fetchone()
                if row:
                    out.append(self._doc(p, row[0], max_chars))
        return out

    def by_prefix(self, project: str, prefix: str, max_chars: Optional[int] = None, limit: int = 100) -> List[Dict[str, Any]]:
        pre = _norm_path(prefix)
        if not pre:
            return []
        like = pre.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        with self._db() as db:
            rows = db.execute(
                "SELECT path, text FROM docs WHERE project=? AND path LIKE ? ESCAPE '\\' ORDER BY path LIMIT ?",
                (project, like, max(1, int(limit))),
            ).fetchall()
        return [self._doc(p, t, max_chars) for p, t in rows]

    def search(self, project: str, query: str, top_k: int = 8) -> List[Dict[str, Any]]:
        """Documents matching any of the query's words, best first (BM25), each with its best passage."""
        q = _fts_query(query)
        if not q:
            return []
        with self._db() as db:
            rows = db.execute(
                "SELECT path, text, bm25(docs_fts) AS rank FROM docs_fts WHERE docs_fts MATCH ? AND project=? "
                "ORDER BY rank LIMIT ?",
                (q, project, max(1, int(top_k))),
            ).fetchall()
        words = {w.strip('"') for w in q.split(" OR ")}
        # BM25 (lower is better) has no fixed scale and can sit near zero in a small corpus: scores are spread
        # over (0, 1] in rank order (the best hit 1.0), by position when every hit ranks the same
        raw = [-float(rank) for _, _, rank in rows]
        top, low = max(raw, default=0.0), min(raw, default=0.0)
        hits = []
        for i, (path, text, _) in enumerate(rows):
            passages = _passages(text)
            best = max(range(len(passages)), key=lambda k: sum(w in passages[k].lower() for w in words))
            score = 0.1 + 0.9 * (raw[i] - low) / (top - low) if top > low else 1.0 / (1 + i)
            hits.append({"path": path, "chunk": best, "score": round(score, 4), "text": passages[best]})
        return hits

    def sources(self, project: str) -> List[Dict[str, Any]]:
        with self._db() as db:
            rows = db.execute("SELECT path, length(text) FROM docs WHERE project=? ORDER BY path", (project,)).fetchall()
        return [{"path": p, "chunks": _passage_count(n)} for p, n in rows]

    @staticmethod
    def _doc(path: str, text: str, max_chars: Optional[int]) -> Dict[str, Any]:
        body = text if not max_chars or len(text) <= max_chars else text[:max_chars]
        return {"path": path, "text": body, "chunks": _passage_count(len(text)), "truncated": len(body) < len(text)}
