from __future__ import annotations
import os, re, hashlib, logging, uuid
import traceback
from typing import List, Dict, Any, Optional
import httpx
import asyncio
from utils.service_auth import internal_auth_headers


def _rag_base_url(base_url: str | None = None) -> str:
    return (base_url or os.getenv("RAG_BASE_URL", "http://localhost:8080/v1/rag")).rstrip("/")

log = logging.getLogger("rag.store")

QDRANT_URL  = os.getenv("QDRANT_URL", "http://qdrant:6333").rstrip("/")
QCOLLECTION = os.getenv("QDRANT_COLLECTION", "clike_rag")
EMB_DIM     = int(os.getenv("EMBEDDING_DIM", "1536"))
EMB_FAMILY  = os.getenv("RAG_EMBED_FAMILY", f"emb_{EMB_DIM}")
CHUNK_TOKENS   = int(os.getenv("RAG_CHUNK_TOKENS", "800"))
CHUNK_OVERLAP  = int(os.getenv("RAG_CHUNK_OVERLAP", "80"))
TOP_K          = int(os.getenv("RAG_TOP_K", "12"))
MAX_CTX_TOKENS = int(os.getenv("RAG_MAX_CTX_TOKENS", "1800"))
MAX_EMBED_TEXT_CHARS = int(os.getenv("RAG_MAX_EMBED_TEXT_CHARS", "12000"))
RAG_SCORE_THRESHOLD = float(os.getenv("RAG_SCORE_THRESHOLD", "0.30"))
TEXT_EXTS = {
    ".md",".txt",".rst",".adoc",".py",".js",".ts",".tsx",".jsx",".java",".go",".rs",
    ".cpp",".c",".h",".sql",".yml",".yaml",".json",".toml",".ini",".proto",".sh",
    ".ps1",".rb",".php",".cs",".kt"
}

def _norm_path(p: str) -> str:
    return re.sub(r"[\\]+", "/", (p or "").strip())

def _point_id(embed_family: str, path: str, sha: str, chunk_idx: int) -> str:
    raw = f"{embed_family}|{path}|{sha}|{chunk_idx}"
    return str(uuid.uuid5(uuid.NAMESPACE_URL, raw))

def _sha1(s: str) -> str:
    return hashlib.sha1(s.encode("utf-8", "ignore")).hexdigest()

def _split_chunks(text: str, tokens:int=CHUNK_TOKENS, overlap:int=CHUNK_OVERLAP) -> List[str]:
    if not text:
        return []
    unit = max(500, tokens * 4)
    step = max(256, overlap * 4)
    out = []
    i = 0
    n = len(text)
    while i < n:
        j = min(n, i + unit)
        out.append(text[i:j])
        if j == n:
            break
        i = max(i + unit - step, i + 1)
    return out


def _assemble_chunks(parts: List[Dict[str, Any]], max_chars: int) -> tuple:
    """A document rebuilt from its chunks (sorted by index): consecutive chunks overlap by about
    CHUNK_OVERLAP tokens, and the overlap is kept once (it was repeated, up to 9% more text and duplicated
    lines in a dependency's sources). Cut at max_chars; returns (text, chunks used)."""
    text = ""
    prev_idx = None
    used = 0
    for item in parts:
        piece = item["text"]
        if text and prev_idx is not None and item["chunk"] == prev_idx + 1:
            # the longest start of this chunk that ends the text so far (chunk texts were stripped)
            for k in range(min(len(text), len(piece), max(256, CHUNK_OVERLAP * 4) + 16), 15, -1):
                if text.endswith(piece[:k]):
                    piece = piece[k:]
                    break
            joined = text + piece
        else:
            joined = text + ("\n" if text else "") + piece
        prev_idx = item["chunk"]
        used += 1
        if len(joined) >= max_chars:
            return joined[:max_chars].strip(), used
        text = joined
    return text.strip(), used


_TRANSIENT_HTTPX_ERRORS = (
    httpx.ReadError,
    httpx.RemoteProtocolError,
    httpx.ConnectError,
    httpx.ConnectTimeout,
    httpx.ReadTimeout,
    httpx.PoolTimeout,
)


async def _request_with_retry(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    *,
    json_body: Optional[Dict[str, Any]] = None,
    attempts: int = 3,
    base_delay_seconds: float = 0.25,
) -> httpx.Response:
    """Run a Qdrant HTTP request with a small retry budget for transient I/O errors."""
    last_error: Optional[BaseException] = None

    for attempt in range(max(1, attempts)):
        try:
            response = await client.request(method, url, json=json_body)
            return response
        except _TRANSIENT_HTTPX_ERRORS as exc:
            last_error = exc
            if attempt >= attempts - 1:
                break

            await asyncio.sleep(base_delay_seconds * (attempt + 1))

    assert last_error is not None
    raise last_error

class EmbeddingClient:
    """
    Gateway-only embedding client.
    No direct-provider fallback.
    No fake vectors.
    Fail fast on provider failure or dimension mismatch.
    """

    def __init__(self, gateway_base: Optional[str] = None):
        # the gateway the orchestrator is configured with (GATEWAY_URL), as every other gateway call
        self.base = (gateway_base or f"{os.getenv('GATEWAY_URL', 'http://gateway:8000').rstrip('/')}/v1").rstrip("/")
        self.model_name = (os.getenv("RAG_EMBED_MODEL") or "").strip()

    async def _embed_one_gateway(self, text: str) -> List[float]:
        payload: Dict[str, Any] = {"input": text}
        if self.model_name:
            payload["model"] = self.model_name

        async with httpx.AsyncClient(timeout=60, headers=internal_auth_headers()) as client:
            r = await client.post(f"{self.base}/embeddings", json=payload)
            r.raise_for_status()
            data = r.json() or {}

        vecs = [
            d["embedding"]
            for d in (data.get("data") or [])
            if isinstance(d, dict) and "embedding" in d
        ]
        if not vecs:
            raise RuntimeError("gateway embeddings returned no vectors")

        vec = vecs[0]
        if not isinstance(vec, list) or not vec:
            raise RuntimeError("gateway embeddings returned an empty vector")

        if len(vec) != EMB_DIM:
            raise RuntimeError(
                f"embedding dimension mismatch: expected={EMB_DIM} got={len(vec)}"
            )

        return vec

    async def _embed_batch_gateway(self, client: httpx.AsyncClient, texts: List[str]) -> List[List[float]]:
        payload: Dict[str, Any] = {"input": texts}
        if self.model_name:
            payload["model"] = self.model_name
        r = await client.post(f"{self.base}/embeddings", json=payload)
        r.raise_for_status()
        items = sorted(
            (d for d in ((r.json() or {}).get("data") or []) if isinstance(d, dict) and "embedding" in d),
            key=lambda d: d.get("index", 0),
        )
        vecs = [d["embedding"] for d in items]
        if len(vecs) != len(texts):
            raise RuntimeError(f"gateway embeddings returned {len(vecs)} vectors for {len(texts)} inputs")
        for vec in vecs:
            if not isinstance(vec, list) or len(vec) != EMB_DIM:
                raise RuntimeError(f"embedding dimension mismatch: expected={EMB_DIM} got={len(vec) if isinstance(vec, list) else 0}")
        return vecs

    async def embed(self, texts: List[str]) -> List[List[float]]:
        """Vectors in input order: batches of RAG_EMBED_BATCH_SIZE inputs per gateway call,
        RAG_EMBED_CONCURRENCY calls at a time (one call per text took minutes on a project)."""
        clean = [(raw or "")[:MAX_EMBED_TEXT_CHARS] for raw in texts]
        clean = [t for t in clean if t.strip()]
        if not clean:
            return []
        size = max(1, int(os.getenv("RAG_EMBED_BATCH_SIZE", "64")))
        limit = asyncio.Semaphore(max(1, int(os.getenv("RAG_EMBED_CONCURRENCY", "4"))))
        batches = [clean[i:i + size] for i in range(0, len(clean), size)]
        async with httpx.AsyncClient(timeout=120, headers=internal_auth_headers()) as client:

            async def one(batch: List[str]) -> List[List[float]]:
                async with limit:
                    return await self._embed_batch_gateway(client, batch)

            parts = await asyncio.gather(*(one(b) for b in batches))
        return [vec for part in parts for vec in part]


class QdrantStore:
    """The vector store (CLIKE_VECTOR_STORE=qdrant): chunks embedded through the gateway, semantic search."""

    def __init__(self, project_id: str):
        # project_id → namespace: multiple projects in the same Qdrant
        self.project_id = (project_id or "default")
        self.namespace = ("proj_" + re.sub(r"[^a-zA-Z0-9_]+", "_", self.project_id)).lower()
        self.q = QDRANT_URL
        self.c = f"{QCOLLECTION}__{self.namespace}__{EMB_FAMILY}"
        self.emb = EmbeddingClient()

    

    async def ensure(self) -> None:
        # create the collection if it does not exist
        try:
            async with httpx.AsyncClient(timeout=15) as client:
                r = await _request_with_retry(
                    client,
                    "GET",
                    f"{self.q}/collections/{self.c}",
                    attempts=2,
                )
                if r.is_success:
                    return

                body = {
                    "vectors": {"size": EMB_DIM, "distance": "Cosine"},
                    "on_disk_payload": True,
                }
                r = await _request_with_retry(
                    client,
                    "PUT",
                    f"{self.q}/collections/{self.c}",
                    json_body=body,
                    attempts=3,
                )
                r.raise_for_status()
                log.info("RAG created collection %s", self.c)
        except Exception as e:
            log.error("RAG ensure failed: %s", e)
            raise


    async def _unchanged_paths(self, per_path: Dict[str, List[tuple]]) -> set:
        """Paths whose every chunk point already exists (same content): nothing to embed."""
        ids_by_path = {
            p: [_point_id(EMB_FAMILY, m["path"], m["sha"], int(m["chunk"])) for _ch, m in entries]
            for p, entries in per_path.items()
            if entries
        }
        all_ids = [i for ids in ids_by_path.values() for i in ids]
        if not all_ids:
            return set()
        existing: set = set()
        try:
            async with httpx.AsyncClient(timeout=30) as client:
                for start in range(0, len(all_ids), 256):
                    r = await _request_with_retry(
                        client,
                        "POST",
                        f"{self.q}/collections/{self.c}/points",
                        json_body={"ids": all_ids[start:start + 256], "with_payload": False, "with_vector": False},
                        attempts=2,
                    )
                    if not r.is_success:
                        return set()
                    existing.update(str(pt.get("id")) for pt in ((r.json() or {}).get("result") or []))
        except Exception as exc:  # never block indexing on the optimisation
            log.warning("RAG unchanged-path lookup skipped: %s", exc)
            return set()
        return {p for p, ids in ids_by_path.items() if all(str(i) in existing for i in ids)}

    async def index_texts(self, items: List[Dict[str, Any]]) -> Dict[str, Any]:
        await self.ensure()

        texts: List[str] = []
        metas: List[Dict[str, Any]] = []
        paths_to_replace: set[str] = set()

        per_path: Dict[str, List[tuple]] = {}
        for it in items:
            p = _norm_path(it.get("path") or "unknown")
            t = it.get("text") or ""
            if not p or not isinstance(t, str) or not t.strip():
                continue
            file_sha = _sha1(t)
            per_path[p] = [
                (ch, {"path": p, "sha": file_sha, "chunk": idx})
                for idx, ch in enumerate(_split_chunks(t))
                if ch.strip()
            ]

        # Unchanged files keep their points: ids derive from path + content sha + chunk.
        unchanged = await self._unchanged_paths(per_path)
        for p, entries in per_path.items():
            if p in unchanged:
                continue
            paths_to_replace.add(p)
            for ch, meta in entries:
                texts.append(ch)
                metas.append(meta)

        if not texts:
            return {"ok": True, "upserts": 0, "indexed_paths": 0, "unchanged_paths": len(unchanged)}

        vecs = await self.emb.embed(texts)
        if len(vecs) != len(metas):
            raise RuntimeError(
                f"embedding count mismatch: vecs={len(vecs)} metas={len(metas)}"
            )

        async with httpx.AsyncClient(timeout=60) as client:
            if paths_to_replace:
                    delete_body = {
                        "filter": {
                            "should": [
                                {"key": "path", "match": {"value": p}}
                                for p in sorted(paths_to_replace)
                            ]
                        }
                    }
                    r_del = await _request_with_retry(
                        client,
                        "POST",
                        f"{self.q}/collections/{self.c}/points/delete?wait=true",
                        json_body=delete_body,
                        attempts=3,
                    )
                    if r_del.status_code >= 400:
                        log.error("RAG delete failed status=%s body=%s", r_del.status_code, r_del.text[:500])
                        r_del.raise_for_status()

            points = []
            for i, (v, m) in enumerate(zip(vecs, metas)):
                chunk_text = texts[i]
                points.append(
                    {
                        "id": _point_id(EMB_FAMILY, m["path"], m["sha"], int(m["chunk"])),
                        "vector": v,
                        "payload": {
                            "path": m["path"],
                            "sha": m["sha"],
                            "chunk": int(m["chunk"]),
                            "text": chunk_text,
                            "text_len": len(chunk_text),
                            "embed_family": EMB_FAMILY,
                        },
                    }
                )

            batch_size = max(1, int(os.getenv("RAG_QDRANT_UPSERT_BATCH_SIZE", "64")))
            upserted = 0

            for start in range(0, len(points), batch_size):
                batch = points[start:start + batch_size]
                r_up = await _request_with_retry(
                    client,
                    "PUT",
                    f"{self.q}/collections/{self.c}/points?wait=true",
                    json_body={"points": batch},
                    attempts=3,
                )
                if r_up.status_code >= 400:
                    log.error(
                        "RAG upsert failed status=%s body=%s batch=%s/%s collection=%s",
                        r_up.status_code,
                        r_up.text[:500],
                        start,
                        len(points),
                        self.c,
                    )
                    r_up.raise_for_status()

                upserted += len(batch)

            log.info(
                "RAG upsert completed collection=%s points=%d paths=%d batch_size=%d",
                self.c,
                upserted,
                len(paths_to_replace),
                batch_size,
            )

        return {
            "ok": True,
            "upserts": len(points),
            "indexed_paths": len(paths_to_replace),
            "unchanged_paths": len(unchanged),
        }
        

    async def search(self, query: str, top_k: int = TOP_K) -> List[Dict[str, Any]]:
        await self.ensure()

        query_text = (query or "").strip()
        if not query_text:
            return []

        vec = (await self.emb.embed([query_text]))[0]
        
        try:
            async with httpx.AsyncClient(timeout=20) as client:
                limit_as_int = int(top_k)
                body = {
                    "vector": vec,
                    "limit": limit_as_int,
                    "with_payload": True,
                    "score_threshold": RAG_SCORE_THRESHOLD,
                }
                r = await client.post(f"{self.q}/collections/{self.c}/points/search", json=body)
                r.raise_for_status()
                data = r.json() or {}

                raw_results = data.get("result") or []
                out: List[Dict[str, Any]] = []
                unique_paths = set()
                max_score = None
                min_score = None

                for it in raw_results:
                    pl = it.get("payload") or {}
                    score = float(it.get("score", 0.0))
                    path = pl.get("path", "") or ""
                    chunk = pl.get("chunk", 0)
                    text = pl.get("text", "") or ""

                    if path:
                        unique_paths.add(path)

                    if max_score is None or score > max_score:
                        max_score = score
                    if min_score is None or score < min_score:
                        min_score = score

                    out.append({
                        "path": path,
                        "chunk": chunk,
                        "score": score,
                        "text": text,
                    })

                log.info(
                    "RAG search raw_hits=%d unique_paths=%d max_score=%.4f min_score=%.4f query=%r collection=%s",
                    len(raw_results),
                    len(unique_paths),
                    max_score or 0.0,
                    min_score or 0.0,
                    query_text,
                    self.c,
                )

                try:
                    ranked_paths = []
                    for item in sorted(out, key=lambda x: float(x.get("score", 0.0)), reverse=True):
                        p = (item.get("path") or "").strip()
                        if not p:
                            continue
                        ranked_paths.append(f"{p} (chunk={item.get('chunk', 0)} score={float(item.get('score', 0.0)):.3f})")

                    if ranked_paths:
                        log.info("RAG search files for query=%r -> %s", query_text, " | ".join(ranked_paths[:20]))
                    else:
                        log.info("RAG search files for query=%r -> none", query_text)
                except Exception as log_err:
                    log.warning("RAG search path logging failed for query=%r: %s", query_text, log_err)

                return out

        except httpx.HTTPStatusError as e:
            error_details = e.response.text[:400] if e.response else "N/A"
            log.error(
                "RAG search failed (HTTP %s). URL=%s details=%s",
                e.response.status_code if e.response else "N/A",
                e.request.url if e.request else "N/A",
                error_details,
            )
            return []

        except Exception as e:
            full_traceback = traceback.format_exc()
            log.error("RAG search failed: %s", e)
            log.error("RAG search traceback: %s", full_traceback)
            return []

    async def sources(self, max_points: int = 200_000) -> Dict[str, Any]:
        """What the collection holds: every indexed path with its chunk count (the Memory panel lists)."""
        await self.ensure()
        counts: Dict[str, int] = {}
        offset: Any = None
        seen = 0
        async with httpx.AsyncClient(timeout=30) as client:
            while seen < max_points:
                body: Dict[str, Any] = {"limit": 1000, "with_payload": {"include": ["path"]}, "with_vector": False}
                if offset is not None:
                    body["offset"] = offset
                r = await _request_with_retry(client, "POST", f"{self.q}/collections/{self.c}/points/scroll", json_body=body, attempts=2)
                r.raise_for_status()
                result = (r.json() or {}).get("result") or {}
                points = result.get("points") or []
                for pt in points:
                    path = str((pt.get("payload") or {}).get("path") or "")
                    if path:
                        counts[path] = counts.get(path, 0) + 1
                seen += len(points)
                offset = result.get("next_page_offset")
                if offset is None or not points:
                    break
        items = [{"path": p, "chunks": n} for p, n in sorted(counts.items())]
        return {"sources": items, "total_chunks": sum(counts.values())}

    async def purge_paths(self, paths: List[str]) -> Dict[str, Any]:
        """Delete every chunk of the given exact paths (files gone from the workspace)."""
        await self.ensure()
        wanted = sorted({_norm_path(p) for p in (paths or []) if p})
        async with httpx.AsyncClient(timeout=30) as client:
            for start in range(0, len(wanted), 256):
                body = {"filter": {"should": [{"key": "path", "match": {"value": p}} for p in wanted[start:start + 256]]}}
                r = await _request_with_retry(client, "POST", f"{self.q}/collections/{self.c}/points/delete?wait=true", json_body=body, attempts=2)
                r.raise_for_status()
        return {"ok": True, "purged_paths": len(wanted)}

    async def purge(self, path_prefix: Optional[str]=None) -> Dict[str,Any]:
        """Every chunk of the project (the collection is dropped; ensure recreates it), or of the paths under a
        prefix. An empty filter was refused by Qdrant (400) and a prefix matched one exact path only."""
        try:
            if path_prefix:
                prefix = _norm_path(path_prefix)
                paths = [s["path"] for s in (await self.sources()).get("sources", []) if s["path"].startswith(prefix)]
                return await self.purge_paths(paths) if paths else {"ok": True, "purged_paths": 0}
            async with httpx.AsyncClient(timeout=20) as client:
                r = await client.delete(f"{self.q}/collections/{self.c}")
                if r.status_code not in (200, 404):
                    r.raise_for_status()
            return {"ok": True}
        except Exception as e:
            log.error("RAG purge failed: %s", e)
            return {"ok": False, "error": str(e)}
    
    async def fetch_docs_by_prefix(
        self,
        path_prefix: str,
        *,
        max_chars_per_doc: int = 4000,
        limit_points: int = 2000,
        limit_docs: int = 100,
    ) -> List[Dict[str, Any]]:
        await self.ensure()

        prefix = _norm_path(path_prefix)
        if not prefix:
            return []

        collected: List[Dict[str, Any]] = []
        offset = None
        prefix_norm = prefix.rstrip("/") + "/"
        scanned = 0
        # Qdrant has no prefix match on a keyword field: scan the collection page by page and keep
        # the points under the prefix. limit_points bounds the MATCHING points; the scan goes on
        # until the collection ends (it used to stop after the first limit_points of any path, so
        # in a real project the dependency sources were mostly never reached).
        try:
            async with httpx.AsyncClient(timeout=60) as client:
                while len(collected) < max(10, int(limit_points)) and scanned < 200_000:
                    body: Dict[str, Any] = {"with_payload": True, "limit": 512}
                    if offset is not None:
                        body["offset"] = offset

                    r = await client.post(
                        f"{self.q}/collections/{self.c}/points/scroll",
                        json=body,
                    )
                    r.raise_for_status()

                    data = r.json() or {}
                    result = data.get("result") or {}
                    points = result.get("points") or []
                    if not points:
                        break
                    scanned += len(points)
                    collected.extend(
                        pt for pt in points
                        if _norm_path((pt.get("payload") or {}).get("path") or "").startswith(prefix_norm)
                    )
                    offset = result.get("next_page_offset")
                    if offset is None:
                        break

            by_path: Dict[str, List[Dict[str, Any]]] = {}

            for pt in collected:
                pl = pt.get("payload") or {}
                path = _norm_path(pl.get("path") or "")
                text = (pl.get("text") or "").strip()
                if not path or not text:
                    continue
                if not path.startswith(prefix_norm):
                    continue

                by_path.setdefault(path, []).append(
                    {
                        "chunk": int(pl.get("chunk") or 0),
                        "text": text,
                    }
                )

            out: List[Dict[str, Any]] = []
            for path in sorted(by_path.keys())[: max(1, int(limit_docs))]:
                parts = sorted(by_path.get(path) or [], key=lambda x: x["chunk"])
                if not parts:
                    continue

                text, chunks = _assemble_chunks(parts, max_chars_per_doc)
                if text:
                    out.append({"path": path, "text": text, "chunks": chunks})

            return out
        except Exception as e:
            log.error("RAG fetch_docs_by_prefix failed: %s", e)
            return []
    
    async def fetch_docs_by_paths(
        self,
        paths: List[str],
        *,
        max_chars_per_doc: int = 4000,
        limit_points: int = 2000,
    ) -> List[Dict[str, Any]]:
        await self.ensure()

        wanted = [_norm_path(p) for p in (paths or []) if _norm_path(p)]
        if not wanted:
            return []

        filter_should = [{"key": "path", "match": {"value": p}} for p in wanted]
        collected: List[Dict[str, Any]] = []
        offset = None

        try:
            async with httpx.AsyncClient(timeout=60) as client:
                while len(collected) < max(10, int(limit_points)):
                    body: Dict[str, Any] = {
                        "filter": {"should": filter_should},
                        "with_payload": True,
                        "limit": min(256, max(10, int(limit_points)) - len(collected)),
                    }
                    if offset is not None:
                        body["offset"] = offset

                    r = await client.post(
                        f"{self.q}/collections/{self.c}/points/scroll",
                        json=body,
                    )
                    r.raise_for_status()

                    data = r.json() or {}
                    result = data.get("result") or {}
                    points = result.get("points") or []
                    if not points:
                        break

                    collected.extend(points)
                    offset = result.get("next_page_offset")
                    if offset is None:
                        break

            by_path: Dict[str, List[Dict[str, Any]]] = {p: [] for p in wanted}
            for pt in collected:
                pl = pt.get("payload") or {}
                path = _norm_path(pl.get("path") or "")
                text = (pl.get("text") or "").strip()
                if not path or not text or path not in by_path:
                    continue
                by_path[path].append(
                    {
                        "chunk": int(pl.get("chunk") or 0),
                        "text": text,
                    }
                )

            out: List[Dict[str, Any]] = []
            for p in wanted:
                parts = sorted(by_path.get(p) or [], key=lambda x: x["chunk"])
                if not parts:
                    continue

                text, chunks = _assemble_chunks(parts, max_chars_per_doc)
                if text:
                    out.append({"path": p, "text": text, "chunks": chunks})

            return out
        except Exception as e:
            log.error("RAG fetch_docs_by_paths failed: %s", e)
            return []

def vector_store_enabled() -> bool:
    """The vector store (semantic search, embeddings through the gateway) runs with the stack, which names it
    (QDRANT_URL); CLIKE_VECTOR_STORE=local turns it off (documents only, keyword search) and =qdrant turns it on.
    The documents are kept whole either way (services/doc_store.py)."""
    choice = os.getenv("CLIKE_VECTOR_STORE", "").strip().lower()
    if choice in {"local", "qdrant"}:
        return choice == "qdrant"
    return bool(os.getenv("QDRANT_URL", "").strip())


_DOCS = None


def _doc_store():
    global _DOCS
    if _DOCS is None:
        from services.doc_store import DocStore

        _DOCS = DocStore()
    return _DOCS


class RagStore:
    """What the routes, the MCP server and the chat use. Documents are always kept whole (path reads return
    them exactly as indexed); the vector store, when enabled, also gets their chunks and answers searches.
    A path the documents lack (indexed before they existed) is read from the vector store, rebuilt without
    the chunk overlaps."""

    def __init__(self, project_id: str):
        self.project_id = project_id or "default"
        self.docs = _doc_store()
        self.vectors = QdrantStore(self.project_id) if vector_store_enabled() else None

    async def ensure(self) -> None:
        if self.vectors:
            await self.vectors.ensure()

    async def index_texts(self, items: List[Dict[str, Any]]) -> Dict[str, Any]:
        stored = await asyncio.to_thread(self.docs.put, self.project_id, items)
        out: Dict[str, Any] = {"ok": True, "indexed_paths": stored["indexed"], "unchanged_paths": stored["unchanged"],
                               "upserts": 0, "store": "qdrant" if self.vectors else "local"}
        if self.vectors:
            # the documents are stored whatever happens here: a vector store down or no embedding model
            # (e.g. no provider key for it) leaves semantic search behind, never the path reads
            try:
                vec = await self.vectors.index_texts(items)
            except Exception as e:  # noqa: BLE001 - reported, the documents are kept
                vec = {"ok": False, "error": f"{type(e).__name__}: {e}"[:500]}
            out["upserts"] = vec.get("upserts", 0)
            if not vec.get("ok", True):
                out["vector_error"] = vec.get("error", "vector index failed")
        return out

    async def search(self, query: str, top_k: int = TOP_K) -> List[Dict[str, Any]]:
        if self.vectors:
            try:
                return await self.vectors.search(query, top_k=top_k)
            except Exception as e:  # noqa: BLE001 - the keyword search answers instead
                log.warning("RAG semantic search failed (%s: %s): keyword search instead", type(e).__name__, str(e)[:200])
        return await asyncio.to_thread(self.docs.search, self.project_id, query, top_k)

    async def sources(self, max_points: int = 200_000) -> Dict[str, Any]:
        items = {s["path"]: s for s in await asyncio.to_thread(self.docs.sources, self.project_id)}
        if self.vectors:
            for s in (await self.vectors.sources(max_points)).get("sources", []):
                items.setdefault(s["path"], s)
        ordered = [items[p] for p in sorted(items)]
        return {"sources": ordered, "total_chunks": sum(int(s.get("chunks") or 0) for s in ordered)}

    async def purge_paths(self, paths: List[str]) -> Dict[str, Any]:
        out: Dict[str, Any] = {"ok": True, "purged_paths": await asyncio.to_thread(self.docs.purge_paths, self.project_id, paths)}
        if self.vectors:
            try:
                await self.vectors.purge_paths(paths)
            except Exception as e:  # noqa: BLE001 - the documents are gone; semantic search may still list them
                out["vector_error"] = f"{type(e).__name__}: {e}"[:500]
        return out

    async def purge(self, path_prefix: Optional[str] = None) -> Dict[str, Any]:
        out: Dict[str, Any] = {"ok": True, "purged_paths": await asyncio.to_thread(self.docs.purge, self.project_id, path_prefix)}
        if self.vectors:
            vec = await self.vectors.purge(path_prefix)
            if not vec.get("ok", True):
                out["vector_error"] = vec.get("error", "vector purge failed")
        return out

    async def fetch_docs_by_paths(self, paths: List[str], *, max_chars_per_doc: int = 4000,
                                  limit_points: int = 2000) -> List[Dict[str, Any]]:
        found = {d["path"]: d for d in await asyncio.to_thread(self.docs.get, self.project_id, paths, max_chars_per_doc)}
        wanted = [p for p in dict.fromkeys(_norm_path(p) for p in paths or []) if p]
        missing = [p for p in wanted if p not in found]
        if missing and self.vectors:
            for d in await self.vectors.fetch_docs_by_paths(missing, max_chars_per_doc=max_chars_per_doc, limit_points=limit_points):
                found.setdefault(d["path"], d)
        return [found[p] for p in wanted if p in found]

    async def fetch_docs_by_prefix(self, path_prefix: str, *, max_chars_per_doc: int = 4000, limit_points: int = 2000,
                                   limit_docs: int = 100) -> List[Dict[str, Any]]:
        docs = {d["path"]: d for d in await asyncio.to_thread(
            self.docs.by_prefix, self.project_id, path_prefix, max_chars_per_doc, limit_docs)}
        if self.vectors:
            for d in await self.vectors.fetch_docs_by_prefix(path_prefix, max_chars_per_doc=max_chars_per_doc,
                                                             limit_points=limit_points, limit_docs=limit_docs):
                docs.setdefault(d["path"], d)
        return [docs[p] for p in sorted(docs)][: max(1, int(limit_docs))]
