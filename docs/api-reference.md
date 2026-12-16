# API Reference

This document inventories the currently exposed HTTP API surfaces found in the inspected sources.

It is organized by runtime:
- Orchestrator
- Gateway
- Agent / code-action surface
- MCP informational surface

## Authentication

All orchestrator and gateway endpoints except `GET /health` require
`Authorization: Bearer <CLIKE_API_TOKEN>`. Missing or wrong token → `401`; token not configured on
the server → `503`; unexpected `Host` header → `403`. No CORS headers are emitted. The gateway
telemetry API also accepts the `clike_token` cookie set by `POST /v1/metrics/login` (GET only).

## Orchestrator API

Base runtime:
- FastAPI app in `orchestrator/app.py`
- default local port `8080`

### Health
#### `GET /health`
Basic orchestrator health endpoint.

#### `GET /v1/harper/health`
Harper namespace health endpoint.

### Harper control plane
Prefix:
- `/v1/harper`

#### `GET /v1/harper/version`
Returns orchestrator version info.

#### `GET /v1/harper/models`
Returns model list from loaded config.

#### `GET /v1/harper/models/defaults`
Returns default model/profile values for Harper UX.

#### `GET /v1/harper/profiles`
Returns available profile names.

#### `GET /v1/harper/routing/resolve`
Returns routing choice for a Harper task.

Query parameters used by current code:
- `task`
- `hint`
- `model`
- `provider`

#### `POST /v1/harper/session/clear`
Clears Harper chat session state by scope.

Current request model:
- `scope`: `singleModel | allModels`

#### `GET /v1/harper/runs/{run_id}`
Returns run bundle information for a given run ID.

#### `POST /v1/harper/idea`
Runs IDEA phase.

#### `POST /v1/harper/spec`
Runs SPEC phase.

#### `POST /v1/harper/plan`
Runs PLAN phase.

#### `POST /v1/harper/kit`
Runs KIT phase.

#### `POST /v1/harper/finalize`
Runs FINALIZE phase (with `finalize_verify`: the solution eval profile, the REQs' eval profiles
and a verification repair).

#### `POST /v1/harper/extend`
Runs EXTEND phase: `/extend` (append REQs to the plan) and `/idea --extend` (release cascade: IDEA,
SPEC, TECH_CONSTRAINTS merged, PLAN delta). Options in `gen` (`anchorReq`, `explicitReq`,
`rawInput`).

#### `POST /v1/harper/eval`
Prepares the optional local-agent `/eval` pre-pass package; never a verdict (the canonical eval is
`POST /v1/eval/run`).

#### `POST /v1/harper/local-agent/complete`
Normalizes a local-agent result (stdout/stderr/exit code and produced files) and validates its
write roots. A KIT must deliver the same outputs as a cloud KIT (`ci/LTC.json`, `ci/HOWTO.md`,
`docs/ACCEPTANCE.json`, `docs/README_<REQ-ID>.md`, `docs/KIT_<REQ-ID>.md`; the profile and HOWTO for
an acceptance stage), checked against every path of the candidate, so a repair that returns only
what it changed is not refused.

Current request model used by these phase endpoints:
- `cmd`
- `phase`
- `mode`
- `model`
- `profileHint`
- `executionPreference`
- `methodology`, `agent`, `methodology_context`
- `docRoot`
- `core`
- `attachments`
- `messages`
- `runId`
- `historyScope`
- `repository_context`
- `flags`, `gen`
- `localAgentExecutor`, `localAgentCapabilities`, `localAgentTimeoutSeconds`, `localRuntime`
- `idea_md`
- `spec_md`
- `plan_md`
- `kit_md`
- `release_notes_md`
- `telemetry`
- `core_blobs`
- `workspace`
- `kit` (`kit.repair`: auto-eval / auto-gate repair request, see `auto-eval.md`)
- `eval`
- `finalize_verify`
- `rag_strategy`
- `context_hard_limit`
- `project_id`
- `project_name`
- `rag_chunks`
- `rag_queries`
- `rag_top_k`
- `files`

### Legacy / generic orchestrator APIs

#### `GET /v1/models`
Lists models from legacy orchestrator surface.

#### `GET /v1/agents/opencode/config`
The catalog's enabled local models as OpenCode configuration:
`{schema_version: "clike.opencode_config.v1", config, models: ["clike/<name>", …]}`. The extension
and the Harper benchmark pass it to OpenCode each time they start it, so the catalog's local models
are OpenCode models with nothing written in OpenCode's own files. A key is named (`{env:NAME}`),
never copied.

#### `POST /v1/chat`
Legacy chat endpoint used by extension and helper flows.

#### `POST /v1/generate`
Legacy generation endpoint for coding / harper style generation.

#### ~~`POST /v1/apply`~~ (removed)
Removed in the 2026-10 hardening: it wrote request-supplied files to arbitrary paths.
The VS Code extension applies generated files locally (it is the only workspace writer).

### Router API

#### `GET /v1/router/resolve`
Shared routing resolution endpoint.

Current query parameters:
- `task`
- `hint`
- `model`
- `provider`

### RAG API
Prefix:
- `/v1/rag`

#### `POST /v1/rag/fetch`
Fetches RAG materials by query/path strategy.

#### `POST /v1/rag/fetch_by_paths`
Fetches docs directly by paths.

#### `POST /v1/rag/reindex`
Reindexes repository materials.

#### `POST /v1/rag/index`
Indexes repository or provided files into RAG.

#### `POST /v1/rag/search`
Searches indexed RAG materials.

#### `POST /v1/rag/purge`
Purges RAG documents by project and path prefix, or, with `paths: [...]`, every chunk of those exact paths.

#### `POST /v1/rag/sources`
Lists every indexed path of a project with its chunk count (`{ project_id }` → `{ ok, sources: [{ path, chunks }], total_chunks }`); an unreachable store returns `ok: false`.

### Eval / gate API

#### `POST /v1/eval/run`
Runs eval against REQ-scoped candidate artifacts.

Current request fields accepted by the request model and query merge logic include:
- `profile`
- `project_root`
- `req_id`
- `mode`
- `verdict`
- `ltc`
- `project_name`

Confinement rules (also for `/v1/gate/check`):
- `project_root` must lie under `DEV_FOLDER` (the host projects dir, `CLIKE_PROJECTS_DIR` in compose)
  or under one of `CLIKE_EVAL_ALLOWED_ROOTS` (path-separator list); otherwise `403`.
  With neither configured, eval/gate are disabled. `GET /v1/eval/roots` → `{roots, stack_dir}`: the
  folders eval reads and where the stack runs from (the extension offers `docker/mount-project.sh`).
- The LTC is read from the `profile` file under the project root, which is authoritative.
  An inline `ltc` is accepted only if identical to that file (`409` otherwise). An inline-only
  LTC (no file) is refused (`403`) unless `CLIKE_ALLOW_INLINE_LTC=1`.
- `profile` must stay inside the project root (`400` on traversal).
- Eval commands run without credentials in their environment (API keys, `CLIKE_API_TOKEN`
  and any `*KEY*`/`*TOKEN*`/`*SECRET*`/`*PASSWORD*`-style variables are removed).
- In containers the profile is executed by the `eval-sandbox` service (`CLIKE_EVAL_SANDBOX_URL`);
  responses carry `executor: "sandbox" | "local"`.
- Responses carry `missing_tools` (catalog programs a check reported missing) and
  `sandbox_exhausted`.
- `POST /v1/eval/tools/check` `{project_root, req_id | profile}` → `{missing: [{tool, binaries,
  source: declared | used, about, in_catalog, approved}], approved, installable}`;
  `POST /v1/eval/tools/install` `{project_root, tools: ["kafkacat", "jdk@17"]}` → installed
  programs and versions; `GET /v1/eval/tools?project_root=` → catalog (with the project's
  `custom:` entries), installed with versions, approved, `updated_days_ago`, `update_due`;
  `POST /v1/eval/tools/update` `{tools: []}` (empty: all) → `{updated, changes: {tool: {pkg: [old, new]}}, failed}`;
  `POST /v1/eval/tools/restore` → rebuilds from the orchestrator's lock the tools the volume lacks.
- Eval and gate responses carry `tools`: the versions of the installed eval tools.
- `GET /v1/eval/progress?req_id=&project_root=&project_name=` (same confinement) → the live progress
  of the REQ's eval or gate in flight: `{state: running | done | cancelled, phase: setup | checks |
  regression | done, checks_total, checks_done, current, passed, failed, regression_total,
  regression_done, regression_current: [REQ…], partial, started_at, updated_at, ended_at, elapsed_s}`,
  or `{state: "unknown"}`. Proxied to the eval sandbox's `GET /progress` when one is configured.
- **Acceptance integrity**: the REQ acceptance surface (`runs/kit/<REQ>/test/**` and `ci/**`) is
  locked server-side the first time it is evaluated after a KIT generation. If files were removed
  or modified, LTC checks removed/made non-blocking/changed, or skip markers added, eval and gate
  do not run (`reason_code` `ACCEPTANCE_TAMPERED` / `GATE_BLOCKED_ACCEPTANCE_TAMPERED`). Responses
  include an `integrity` object (`ok`, `anomalies`, `added`, `lock_digest`) and `integrity_req_id`
  (the REQ whose surface changed: the candidate or a promoted REQ of its regression). A new `/kit`
  re-baselines the lock. `POST /v1/acceptance/accept` `{project_root, req_id, reason, author}`
  (reason ≥ 10 characters, else `422`) accepts the developer's edits that weaken nothing into the
  lock, audited in `acceptance_amendments.jsonl` → `{accepted, rejected: {file: [why]}, audit_id, ok}`.
- Test-runner hooks anywhere in the KIT (a `conftest.py` with pytest hooks, a runner configuration
  that leaves tests out, `sitecustomize.py`, a module shadowing the runner) are locked with the
  tests: one added after the lock blocks the gate (`hook_added`, which `POST /v1/acceptance/accept`
  can accept, audited), one changed to relax the run blocks it. A repair may fix a check's command
  but never make it prove less (same runners and test paths; no filter, fallback, pipe or override),
  and may fix a `ci/` script like a command, never add one.
- `/v1/gate/check` rejects `mode=manual` (`400`): use `/v1/gate/override`.

#### `POST /v1/gate/override`
Developer override of a gate. Body: `project_root`, `project_name`, `req_id`, `reason`
(≥ 10 characters), `author`. The project root is confined like eval/gate. The override is appended
to an audit log (`CLIKE_STATE_DIR/audit/gate_overrides.jsonl`) with a digest of the REQ artifacts
and returned with `status: "OVERRIDE"` (never `PASS`), `gate: "pass"` (promotable) and an
`override` object (`audit_id`, `author`, `reason`, `at`, `artifacts`).

#### `POST /v1/eval/lock`
Resolves the lockfile of a KIT manifest (`pyproject.toml`, `package.json`) in the eval sandbox,
which reaches the package registries: a local agent with no network gets its `uv.lock` or
`package-lock.json` without spending eval-check runs. The project root is confined like eval/gate.

#### `POST /v1/acceptance/lock`
Acceptance-first KIT: lock the tests and eval profile written by the acceptance stage before the
code KIT runs. Body: `{project_root|project_name, req_id}` → `{files, digest, generation}`.

#### `POST /v1/acceptance/amend`
Govern acceptance files a local agent changed during a repair or a code-only KIT. Body:
`{project_root|project_name, req_id, changes: {path: content}, previous: {path: content}, evidence, reason}`
→ `{accepted, rejected: {path: [reasons]}, test_fixes, audit_id}`. Rejected files must be
restored by the caller.

Eval/gate body fields: `regression: true` (re-run the checks of promoted REQs), `strict: true`
(gate only: warnings block).

#### `POST /v1/gate/check`
Runs gate checks and promotion decisions.

Current request fields include:
- `profile`
- `project_root`
- `mode`
- `verdict`
- `req_id`
- `promote`
- `ltc`
- `project_name`

### Agent code-action API

#### `POST /agent/code`
Repository-file oriented AI action endpoint.

Current intent families visible in the route implementation:
- `docstring`
- `refactor`
- `tests`
- `fix`

Common request fields used by current implementation:
- `intent`
- `path`
- `text`
- `selection`
- `prompt`
- `language`
- `temperature`
- `max_tokens`
- `model`

## Gateway API

Base runtime:
- FastAPI app in `gateway/app.py`
- default local port `8000`

### Health

#### `GET /health`
Basic gateway health endpoint.

### Model catalog

#### `GET /v1/models`
Returns model catalog with alias-aware information. Each entry carries `available` and, when it
is not, `unavailable_reason` (e.g. `missing <KEY>`): an OpenAI-compatible entry is available when it
is enabled, its endpoint is valid and its key is set.

#### `GET /v1/models/validate`
Returns model catalog validation information.

#### `GET /v1/providers`
Returns which providers are configured.

### Chat and completions

#### `POST /v1/chat/completions`
Main provider-routed chat endpoint.

Current request model includes:
- `model`
- `messages`
- `temperature`
- `max_tokens`
- `response_format`
- `tools`
- `tool_choice`
- `profile`
- `timeout`
- `provider`
- `base_url`
- `remote_name`
- `max_completion_tokens`
- `mode_contract`

For an OpenAI-compatible model (`provider: openai_compatible`) the endpoint comes only from the
catalog: the request's `base_url`, `provider` and `remote_name` are ignored. Errors: `400
model_endpoint_invalid` (an entry that breaks the endpoint rules), `503 provider_not_configured`
(its key is missing), `409 source_stays_local` (the catalog's `routing.never_send_source_to_cloud`
refuses a cloud model; nothing is sent).

### Embeddings

#### `POST /v1/embeddings`
Embeddings endpoint for provider-routed embedding requests; `input` may be a list (one vector per
item, one provider call).

Current request body is request-json driven and includes:
- `model`
- `input`

The route enforces:
- non-empty input
- size guard on oversized embedding input

### Harper execution

Prefix:
- `/v1/harper`

#### `POST /v1/harper/run`
Main Harper execution endpoint on the gateway.

Current request model includes:
- `composed_messages` (**required**: the phase messages composed by the orchestrator)
- `project_id`
- `project_name`
- `cmd`
- `phase`
- `mode`
- `model`
- `profile`
- `profileHint`
- `docRoot`
- `core`
- `attachments`
- `messages`
- `flags`
- `runId`
- `historyScope`
- `idea_md`
- `spec_md`
- `plan_md`
- `todo_ids`
- `core_blobs`
- `gen`
- `workspace`
- `kit`
- `rag_strategy`
- `context_hard_limit`
- `rag_chunks`
- `rag_queries`
- `rag_top_k`
- `in_line_files`
- `rag_files`

The gateway route also contains logic for:
- candidate path enforcement
- the rejection of an answer cut at the output limit or the context window (`output_truncated`,
  with the tokens produced; nothing is written)
- RAG retrieval and injection
- telemetry writing
- provider-specific execution

#### `POST /v1/harper/telemetry`
Records the telemetry of a local-agent run (usage, API-equivalent cost, model, duration).

### Telemetry API

Prefix:
- `/v1/metrics`

#### `GET /v1/metrics/harper/files`
Lists telemetry files.

#### `GET /v1/metrics/harper/projects`
Lists projects found in telemetry data.

#### `GET /v1/metrics/harper/aggregate`
Aggregate telemetry view.

#### `GET /v1/metrics/harper/series`
Series telemetry view.

#### `GET /v1/metrics/harper/top`
Top-file or top-project style telemetry view.

#### `GET /v1/metrics/harper/raw`
Raw telemetry view.

#### `GET /v1/metrics/harper/aggregate_file`
Aggregate-by-file view.

#### `GET /v1/metrics/harper/series_file`
Series-by-file view.

#### `GET /v1/metrics/harper/top_file`
Top-by-file view.

#### `GET /v1/metrics/harper/raw_file`
Raw-by-file view.

#### `GET /v1/metrics/harper/reqs`, `GET /v1/metrics/harper/reqs_file`
Per-REQ analytics of a project (or a telemetry file): cost, time, repairs, failed evals, KPIs and
an estimate for the next REQs (`estimate_reqs`).

### Telemetry UI

#### `GET /v1/metrics/harper/ui`
Serves HTML telemetry UI.

#### `POST /v1/metrics/login`, `POST /v1/metrics/logout`
Telemetry UI login with the service token (`HttpOnly` cookie) and logout.

## Agent surface summary

Although the agent route lives in the orchestrator runtime, it is conceptually its own file-oriented API surface.

Current characteristics:
- single endpoint: `POST /agent/code`
- file/path oriented
- code-action oriented
- not Harper-phase oriented
- uses gateway chat under the hood for compatible intents

## MCP informational surface

The orchestrator mounts MCP separately from REST.

Mount path:
- `/mcp`

Current exposed tools include:
- capability listing
- health
- model and profile listing
- route resolution
- Harper workflow explanation
- artifact explanation
- document reads
- plan reads
- REQ listing and retrieval
- kit preparation
- RAG search
- run listing and reading
- eval summary reading
- gate decision reading
- status reading

The orchestrator MCP is read-only and should not be treated as a writable or phase-executing API.
Phases, `eval_run` and `gate_check` are exposed by the VS Code extension MCP server (see `mcp.md`).
