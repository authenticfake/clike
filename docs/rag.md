# RAG

## Overview

CLike currently supports repository-grounded RAG for Harper, coding, and free-mode use cases.

Main goals:
- reduce prompt bloat
- ground generation in project artifacts
- support large-file attachment workflows
- keep repository context searchable without pasting entire docs

## Main surfaces

### Extension
The extension supports:
- manual RAG commands
- inline vs RAG attachment strategy
- per-mode attachment buckets
- attachment reuse from search results

Relevant files:
- `extensions/vscode/chat-ui.js`

### Orchestrator
The orchestrator exposes RAG APIs under `/v1/rag/*`.

Relevant files:
- `orchestrator/routes/rag.py`
- `orchestrator/services/doc_store.py` (the documents, kept whole; keyword search)
- `orchestrator/services/rag_store.py` (the store the routes use; the optional vector store)
- `orchestrator/services/document_text.py` (office/PDF text extraction, shared with the context sources)

**Documents are kept whole.** Every indexed document is stored as it is, in one SQLite file in CLike's
state directory (`CLIKE_STATE_DIR/rag/documents.sqlite`; `CLIKE_RAG_DB` moves it). A read by path — a
dependency's sources for a KIT, the attachments of a phase — returns the document exactly as indexed.
A document whose text did not change is not written again.

**Semantic search with Qdrant.** The stack runs Qdrant: documents are also chunked and embedded through
the gateway, and searches (the chat context, the Memory panel) are semantic. Reads by path always come from
the documents; a path indexed only in Qdrant (before the documents existed) is rebuilt from its chunks with
their overlaps kept once. If embedding fails (the vector store down, no embedding model for the configured
provider) the documents are stored anyway and the index answer says why semantic search lacks them. With the
catalog's `routing.never_send_source_to_cloud`, a cloud embedding model is refused (`source_stays_local`): use
a local embedding model or `CLIKE_VECTOR_STORE=local`.

**Without Qdrant.** `CLIKE_VECTOR_STORE=local` (root `.env`) turns the vector store off: search is by
keywords (SQLite full-text search, ranked with BM25), with no embeddings and no provider key. CLike outside
the stack (no `QDRANT_URL`) works this way too. Embedding is batched and incremental (`RAG_EMBED_BATCH_SIZE`, default 64, `RAG_EMBED_CONCURRENCY` 4
calls at a time; unchanged files are skipped).

### Gateway
The gateway can consume RAG materials during Harper execution. It is a client of the orchestrator
`/v1/rag` API (no store of its own); its `/v1/embeddings` accepts a list input and returns one
vector per item.

Relevant files:
- `gateway/routes/harper.py`
- `gateway/utils/rag_store.py`

## Current APIs

Current orchestrator RAG endpoints:
- `POST /v1/rag/fetch`
- `POST /v1/rag/fetch_by_paths`
- `POST /v1/rag/reindex`
- `POST /v1/rag/index`
- `POST /v1/rag/search`
- `POST /v1/rag/purge`
- `POST /v1/rag/sources` — every indexed path with its chunk count (the Memory panel lists)

## Memory panel

**CLike: Memory** (or **🧠 Memory** in the chat, every layout) opens a panel of its own next to the
chat. It holds two memories:

- **Project**: what CLike indexed for the workspace — Harper documents, the KITs of the REQs (after
  `/kit` and `/eval`), eval and gate reports, files attached in the chat.
- **CLike Guide**: CLike's own documentation, shipped inside the extension in its own collection
  (`clike-guide`). At every start CLike checks what the memory holds: a guide missing (e.g. an
  emptied store) or changed by a new version is indexed; a guide already there is left alone.

**Ask** (the default tab, ⌘K) answers instead of listing files. CLike takes the best passages of the
chosen memories (Project, CLike Guide, or both), numbers them, and the model writes a short answer
only from them, in the language of the question: the sources cited as [n], the steps with the exact
CLike command to copy when the question asks what to do, how sure it is and why, and up to three
next questions. When the sources do not answer, it says so ("not in the memory"). The answer also
gets the project as it is now — the next action, the last eval or gate with its blocking failures, a
test patch waiting for review — and each project source carries the date its file changed: when an
older note disagrees with the state, the state wins and the answer says the note is outdated. The
**NOW** questions above the box come from the same state (a test patch to review, the last failed
run, the next action). Ask uses the chat's execution choice: the cloud model, or the local agent in
a short read-only run, with no session and no chat history.

**Search** lists the matching files instead.
Ask in natural language, in any language (the search is semantic with the vector store; by keywords with
`CLIKE_VECTOR_STORE=local`): each result is a file with the
lines that answer — the question's words highlighted — and a link to open it. The semantic ranking is
refined by the question's exact words, weighted by how rare they are among the candidates (`--accept`
counts, `how` does not); words no candidate contains, e.g. of another language, change nothing. On the left, **Contents** lists what each memory holds
(by group, with a filter) and **Recent searches** repeats a search with a click.

The chat and the Memory panel do not exchange anything: **💬 Chat** in the panel and **🧠 Memory** in
the chat only open the other panel, or bring it to the front. Files reach the memory from the chat
(📎 Attach); the panel lists them.

### `/adopt` fills it

On a project brought into CLike, `/adopt` indexes the documentation it finds (`docs/` of the root
and of each area, READMEs, agent context files, changelogs, API and event contracts), the code map
`docs/harper/CODEMAP.md` and the source code of the areas adopted (code, tests, contracts,
configuration; never a real `.env` or a lock file). Unchanged files are not embedded again. See
[Bringing an existing project into CLike](adopt.md).

### The project memory follows the KITs

The KIT of a REQ is indexed after `/kit` and after `/eval`, without hidden folders (`ci/.tmp`
copies of the workspace, caches). Right after, the memory drops that REQ's files the KIT no longer
has, and files in hidden folders of any KIT indexed by earlier versions (unless the KIT reached the
indexing cap, when the files past it are still in the KIT).

## Current extension commands

### Manual indexing
- `/ragIndex [glob]`

### Search
- `/ragSearch <query>`
- `/rag <query>`

### Attachment management
- `/rag +<N>`
- `/rag list`
- `/rag clear`

## Inline vs RAG attachments

The current codebase keeps a clear conceptual distinction.

### Inline attachments
Used when the extension decides to send raw content directly.

Best suited for:
- small files
- snippets
- compact prompt context

### RAG attachments
Used when files are indexed and passed by reference.

Best suited for:
- large documents
- multiple documents
- long-running Harper flows
- repository-grounded context reuse

## Extension-side RAG behavior

The extension no longer chunks Harper documents itself (its `rag.js` helper was removed in 1.0.0):
indexing and retrieval go through the orchestrator `/v1/rag/*` APIs.

Project inputs that every phase should read (requirements, UI references, release folders
`docs/inputs/vN/`, `docs/reference/vN/`) can be declared as context sources instead
(`.clike/context.yaml`, see `context-sources.md`): they are delivered whole to the phases that
read them, not retrieved by similarity.

## Current RAG decision parameters in runtime config

The runtime stack currently exposes threshold-style RAG tuning such as:
- `INLINE_MAX_FILE_KB`
- `INLINE_MAX_TOTAL_KB`
- `RAG_SIZE_THRESHOLD_KB`
- `RAG_TOP_K`
- `RAG_SCORE_THRESHOLD`

These values influence the boundary between:
- direct inline context
- retrieval-grounded context

## RAG project identity

The code uses project-aware or workspace-aware IDs for RAG namespaces.

Common concepts in current sources:
- `project_id`
- `project_name`
- `rag_namespace`
- workspace-derived defaults

## RAG in Harper flows

Harper requests can carry:
- `rag_strategy`
- `rag_chunks`
- `rag_queries`
- `rag_top_k`
- `rag_files`
- `in_line_files`
- attachments

This means RAG is not bolted on after the fact. It is part of the Harper request model.

## Fetch and search patterns

### Search
Search returns scored matches by path and chunk content.

### Fetch
Fetch endpoints support:
- generic retrieval
- targeted retrieval by paths
- reindex flows
- purge

## Current documentation rule

The current sources support documenting RAG as:
- implemented
- repository-grounded
- manually indexable
- used by Harper, coding, and free modes

The current sources do **not** justify documenting it as:
- fully automatic repo-wide continuous indexing by default
- a replacement for all inline attachments
- a guarantee that every attached file is automatically persisted in RAG
