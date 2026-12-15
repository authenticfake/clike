"""Project documents kept whole (services/doc_store.py) and the store the routes use (rag_store.RagStore)."""

import asyncio
import random
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from services import rag_store  # noqa: E402
from services.doc_store import DocStore  # noqa: E402


@pytest.fixture()
def docs(tmp_path):
    return DocStore(tmp_path / "documents.sqlite")


def _text(n, seed=7):
    rnd = random.Random(seed)
    return "".join(rnd.choice("abcdefghij  \n") for _ in range(n))


def test_a_path_read_returns_the_document_exactly(docs):
    long = _text(25_000)  # many vector-store chunks: their rebuild repeated every overlap
    docs.put("p", [{"path": "runs\\kit\\REQ-002\\src\\app.py", "text": long}])
    [doc] = docs.get("p", ["runs/kit/REQ-002/src/app.py"])
    assert doc["text"] == long and doc["truncated"] is False
    [cut] = docs.get("p", ["runs/kit/REQ-002/src/app.py"], max_chars=4000)
    assert cut["text"] == long[:4000] and cut["truncated"] is True


def test_an_unchanged_document_is_not_written_again(docs):
    assert docs.put("p", [{"path": "a.md", "text": "one"}, {"path": "b.md", "text": "two"}]) == {"indexed": 2, "unchanged": 0}
    assert docs.put("p", [{"path": "a.md", "text": "one"}, {"path": "b.md", "text": "two, changed"}]) == {"indexed": 1, "unchanged": 1}
    assert docs.get("p", ["b.md"])[0]["text"] == "two, changed"
    assert docs.put("p", [{"path": "", "text": "x"}, {"path": "c.md", "text": "   "}]) == {"indexed": 0, "unchanged": 0}


def test_a_dependency_sources_are_found_by_prefix_however_many_documents_there_are(docs):
    docs.put("p", [{"path": f"docs/harper/lane-guides/g{i}.md", "text": "guide"} for i in range(600)])
    docs.put("p", [{"path": "runs/kit/REQ-002/src/app/contracts.py", "text": "class SearchPort: ..."},
                   {"path": "runs/kit/REQ-0021/src/x.py", "text": "another REQ"}])
    found = docs.by_prefix("p", "runs/kit/REQ-002/src")
    assert [d["path"] for d in found] == ["runs/kit/REQ-002/src/app/contracts.py"]
    assert docs.by_prefix("p", "runs/kit/REQ-00_/") == [], "LIKE wildcards in a prefix are literal"


def test_search_ranks_by_the_query_words_and_returns_the_best_passage(docs):
    filler = "lorem ipsum " * 600
    docs.put("p", [
        {"path": "docs/inputs/auth.md", "text": filler + " Sign-in uses OIDC with Keycloak; tokens expire after one hour. " + filler},
        {"path": "docs/inputs/orders.md", "text": "Saved orders can be compared. Keycloak is mentioned once."},
        {"path": "docs/inputs/other.md", "text": "Nothing relevant here."},
    ])
    hits = docs.search("p", "Keycloak OIDC sign-in")
    assert [h["path"] for h in hits[:2]] == ["docs/inputs/auth.md", "docs/inputs/orders.md"]
    assert "OIDC with Keycloak" in hits[0]["text"] and len(hits[0]["text"]) <= 3200
    scores = [h["score"] for h in hits]
    assert scores[0] == 1.0 and all(0 < x <= 1 for x in scores) and scores == sorted(scores, reverse=True)
    docs.put("tiny", [{"path": "a.md", "text": "keycloak"}, {"path": "b.md", "text": "keycloak keycloak"}])
    assert all(h["score"] > 0 for h in docs.search("tiny", "keycloak")), "a tiny corpus still has usable scores"
    assert docs.search("p", "") == [] and docs.search("p", '" OR * NEAR(') == [], "no FTS syntax from the query"


def test_projects_are_isolated_and_purge_removes_what_it_names(docs):
    docs.put("p1", [{"path": "a.md", "text": "alpha"}, {"path": "dir/b.md", "text": "beta"}])
    docs.put("p2", [{"path": "a.md", "text": "other project"}])
    assert docs.search("p2", "alpha") == []
    assert docs.purge_paths("p1", ["a.md"]) == 1
    assert [s["path"] for s in docs.sources("p1")] == ["dir/b.md"]
    docs.purge("p1", "dir/")
    assert docs.sources("p1") == [] and docs.get("p2", ["a.md"])[0]["text"] == "other project"


def test_the_vector_store_runs_with_the_stack_and_local_turns_it_off(monkeypatch):
    monkeypatch.delenv("CLIKE_VECTOR_STORE", raising=False)
    monkeypatch.setenv("QDRANT_URL", "http://qdrant:6333")
    assert rag_store.vector_store_enabled() is True, "the stack names Qdrant: on, as always"
    monkeypatch.setenv("CLIKE_VECTOR_STORE", "local")
    assert rag_store.vector_store_enabled() is False
    monkeypatch.delenv("QDRANT_URL")
    monkeypatch.setenv("CLIKE_VECTOR_STORE", "qdrant")
    assert rag_store.vector_store_enabled() is True
    monkeypatch.delenv("CLIKE_VECTOR_STORE")
    assert rag_store.vector_store_enabled() is False, "no stack, no vector store named: documents only"


def test_without_a_vector_store_nothing_goes_to_the_network(tmp_path, monkeypatch):
    monkeypatch.delenv("CLIKE_VECTOR_STORE", raising=False)
    monkeypatch.delenv("QDRANT_URL", raising=False)
    monkeypatch.setattr(rag_store, "_DOCS", DocStore(tmp_path / "d.sqlite"))

    def no_network(*a, **k):
        raise AssertionError("no vector store, no embeddings, no network")

    monkeypatch.setattr(rag_store.httpx, "AsyncClient", no_network)
    store = rag_store.RagStore("p")
    assert store.vectors is None
    out = asyncio.run(store.index_texts([{"path": "docs/inputs/r2.md", "text": "Release 2: OIDC sign-in"}]))
    assert out["ok"] is True and out["indexed_paths"] == 1 and out["store"] == "local"
    assert asyncio.run(store.fetch_docs_by_paths(["docs/inputs/r2.md", "missing.md"]))[0]["text"] == "Release 2: OIDC sign-in"
    assert asyncio.run(store.search("oidc"))[0]["path"] == "docs/inputs/r2.md"
    assert asyncio.run(store.sources())["sources"][0]["path"] == "docs/inputs/r2.md"
    assert asyncio.run(store.purge_paths(["docs/inputs/r2.md"]))["purged_paths"] == 1


def test_with_the_vector_store_documents_still_come_from_disk_and_old_ones_from_vectors(tmp_path, monkeypatch):
    monkeypatch.setenv("CLIKE_VECTOR_STORE", "qdrant")
    monkeypatch.setattr(rag_store, "_DOCS", DocStore(tmp_path / "d.sqlite"))
    calls = []

    class FakeVectors:
        def __init__(self, pid):
            pass

        async def index_texts(self, items):
            calls.append(("index", [i["path"] for i in items]))
            return {"ok": True, "upserts": 3}

        async def fetch_docs_by_paths(self, paths, **k):
            calls.append(("fetch", list(paths)))
            return [{"path": p, "text": "from vectors", "chunks": 1} for p in paths]

        async def search(self, q, top_k=8):
            return [{"path": "semantic.md", "chunk": 0, "score": 0.9, "text": "s"}]

    monkeypatch.setattr(rag_store, "QdrantStore", FakeVectors)
    store = rag_store.RagStore("p")
    out = asyncio.run(store.index_texts([{"path": "new.md", "text": "indexed now"}]))
    assert out["upserts"] == 3 and out["store"] == "qdrant"
    got = asyncio.run(store.fetch_docs_by_paths(["new.md", "old.md"]))
    assert [(d["path"], d["text"]) for d in got] == [("new.md", "indexed now"), ("old.md", "from vectors")]
    assert ("fetch", ["old.md"]) in calls, "only what the documents lack is read from the vectors"
    assert asyncio.run(store.search("x"))[0]["path"] == "semantic.md"


def test_a_vector_store_that_fails_never_loses_the_documents(tmp_path, monkeypatch):
    monkeypatch.setenv("CLIKE_VECTOR_STORE", "qdrant")
    monkeypatch.setattr(rag_store, "_DOCS", DocStore(tmp_path / "d.sqlite"))

    class DownVectors:
        def __init__(self, pid):
            pass

        async def index_texts(self, items):
            raise RuntimeError("no embedding model for the configured provider")

        async def fetch_docs_by_paths(self, paths, **k):
            return []

    monkeypatch.setattr(rag_store, "QdrantStore", DownVectors)
    store = rag_store.RagStore("p")
    out = asyncio.run(store.index_texts([{"path": "docs/inputs/r2.md", "text": "Release 2"}]))
    assert out["ok"] is True and out["indexed_paths"] == 1 and "no embedding model" in out["vector_error"]
    assert asyncio.run(store.fetch_docs_by_paths(["docs/inputs/r2.md"]))[0]["text"] == "Release 2"


def test_old_vector_chunks_are_rebuilt_without_their_overlaps():
    text = _text(20_000, seed=3)
    parts = [{"chunk": i, "text": c.strip()} for i, c in enumerate(rag_store._split_chunks(text))]
    rebuilt, used = rag_store._assemble_chunks(parts, 10**9)
    assert rebuilt == text.strip() and used == len(parts)
    assert rag_store._assemble_chunks(parts, 1000)[0] == text.strip()[:1000].strip()


def test_the_rag_routes_work_end_to_end_without_a_vector_store(tmp_path, monkeypatch):
    """What the gateway, the extension and the MCP server call, over HTTP, with no Qdrant and no embeddings."""
    import base64
    import os

    from starlette.testclient import TestClient

    token = "r" * 48
    monkeypatch.setenv("CLIKE_API_TOKEN", token)
    monkeypatch.setenv("CLIKE_VECTOR_STORE", "local")
    monkeypatch.setattr(rag_store, "_DOCS", DocStore(tmp_path / "routes.sqlite"))
    from app import app

    client = TestClient(app, base_url="http://127.0.0.1:8080")
    auth = {"Authorization": f"Bearer {token}"}
    source = "class SearchPort:\n    def search(self, q):\n        ...\n" * 400  # longer than a chunk
    r = client.post("/v1/rag/index", headers=auth, json={"project_id": "p", "items": [
        {"path": "runs/kit/REQ-002/src/app/contracts.py", "text": source},
        {"path": "docs/inputs/IDEA_R2.md", "bytes_b64": base64.b64encode(b"Release 2: OIDC sign-in, saved orders").decode()},
    ]})
    assert r.status_code == 200 and r.json()["ok"] is True and r.json()["indexed_paths"] == 2, r.text
    r = client.post("/v1/rag/fetch_by_paths", headers=auth, json={"project_id": "p", "paths": ["runs/kit/REQ-002/src/app/contracts.py"], "max_chars_per_doc": 10**7})
    assert r.json()["docs"][0]["text"] == source.strip(), "the dependency source arrives exactly as indexed"
    r = client.post("/v1/rag/fetch", headers=auth, json={"project_id": "p", "path_prefix": "runs/kit/REQ-002/src"})
    assert [d["path"] for d in r.json()["docs"]] == ["runs/kit/REQ-002/src/app/contracts.py"]
    r = client.post("/v1/rag/search", headers=auth, json={"project_id": "p", "query": "OIDC sign-in"})
    assert r.json()["hits"][0]["path"] == "docs/inputs/IDEA_R2.md"
    r = client.post("/v1/rag/sources", headers=auth, json={"project_id": "p"})
    assert r.json()["ok"] is True and len(r.json()["sources"]) == 2
    r = client.post("/v1/rag/purge", headers=auth, json={"project_id": "p", "paths": ["docs/inputs/IDEA_R2.md"]})
    assert r.json()["purged_paths"] == 1
    assert client.post("/v1/rag/search", headers=auth, json={"project_id": "p", "query": "OIDC"}).json()["hits"] == []
    assert client.post("/v1/rag/sources", json={"project_id": "p"}).status_code == 401, "the service token is still required"
    assert os.path.exists(tmp_path / "routes.sqlite")


def test_embeddings_go_to_the_configured_gateway(monkeypatch):
    monkeypatch.setenv("GATEWAY_URL", "http://127.0.0.1:8000/")
    assert rag_store.EmbeddingClient().base == "http://127.0.0.1:8000/v1"
    monkeypatch.delenv("GATEWAY_URL")
    assert rag_store.EmbeddingClient().base == "http://gateway:8000/v1"


def test_qdrant_purge_drops_the_project_or_exactly_the_paths_under_a_prefix(monkeypatch):
    calls = []

    class FakeClient:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def delete(self, url):
            calls.append(("delete", url))

            class R:
                status_code = 200

                def raise_for_status(self):
                    return None
            return R()

    monkeypatch.setattr(rag_store.httpx, "AsyncClient", FakeClient)
    store = rag_store.QdrantStore("p")
    assert asyncio.run(store.purge())["ok"] is True
    assert calls == [("delete", f"{store.q}/collections/{store.c}")], "the whole project: its collection (no empty filter)"

    async def sources(max_points=200_000):
        return {"sources": [{"path": "dir/a.md"}, {"path": "dir/b.md"}, {"path": "dirx/c.md"}]}

    async def purge_paths(paths):
        calls.append(("paths", sorted(paths)))
        return {"ok": True, "purged_paths": len(paths)}

    monkeypatch.setattr(store, "sources", sources)
    monkeypatch.setattr(store, "purge_paths", purge_paths)
    assert asyncio.run(store.purge("dir/"))["purged_paths"] == 2
    assert calls[-1] == ("paths", ["dir/a.md", "dir/b.md"])


def test_semantic_search_down_answers_by_keywords_and_purge_reports_the_vector_error(tmp_path, monkeypatch):
    monkeypatch.setenv("CLIKE_VECTOR_STORE", "qdrant")
    monkeypatch.setattr(rag_store, "_DOCS", DocStore(tmp_path / "d.sqlite"))

    class DownVectors:
        def __init__(self, pid):
            pass

        async def index_texts(self, items):
            return {"ok": True, "upserts": 1}

        async def search(self, q, top_k=8):
            raise RuntimeError("embedding failed")

        async def purge_paths(self, paths):
            raise RuntimeError("qdrant down")

        async def purge(self, prefix=None):
            return {"ok": False, "error": "qdrant down"}

    monkeypatch.setattr(rag_store, "QdrantStore", DownVectors)
    store = rag_store.RagStore("p")
    asyncio.run(store.index_texts([{"path": "docs/auth.md", "text": "single sign-on with the identity provider"}]))
    assert asyncio.run(store.search("identity provider"))[0]["path"] == "docs/auth.md"
    out = asyncio.run(store.purge_paths(["docs/auth.md"]))
    assert out["purged_paths"] == 1 and "qdrant down" in out["vector_error"]
    assert asyncio.run(store.purge())["vector_error"] == "qdrant down"
