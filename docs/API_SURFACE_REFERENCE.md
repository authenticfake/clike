# CLike — API Surface Reference

**Scope:** current API census for the CLike VS Code extension, Orchestrator, Gateway, RAG, Eval/Gate, Git, local-agent, and MCP surfaces.

---

## Authentication

All orchestrator and gateway endpoints except `GET /health` require
`Authorization: Bearer <CLIKE_API_TOKEN>`. Missing or wrong token → `401`; token not configured on
the server → `503`; unexpected `Host` header → `403`. No CORS headers are emitted. The gateway
telemetry API also accepts the `clike_token` cookie set by `POST /v1/metrics/login` (GET only).

## 1) Orchestrator HTTP APIs

### Health and metadata

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Basic orchestrator health. |
| `GET` | `/v1/harper/health` | Harper namespace health. |
| `GET` | `/v1/harper/version` | Harper route version metadata. |
| `GET` | `/v1/harper/models` | Models visible through orchestrator/gateway integration. |
| `GET` | `/v1/harper/models/defaults` | Default model/profile metadata. |
| `GET` | `/v1/harper/profiles` | Available model routing profiles. |
| `GET` | `/v1/harper/routing/resolve` | Resolve a routing request. |
| `GET` | `/v1/router/resolve` | Router compatibility endpoint. |
| `POST` | `/v1/harper/session/clear` | Clear a session scope. |
| `GET` | `/v1/harper/runs/{run_id}` | Read a run bundle or run metadata. |

### General chat/code actions

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/v1/models` | v1 model list compatibility route. |
| `GET` | `/v1/agents/opencode/config` | The catalog's local models as OpenCode configuration (passed to OpenCode each time it starts). |
| `POST` | `/v1/chat` | Chat route through orchestrator service layer. |
| `POST` | `/v1/generate` | Coding/file-generation route. |
| `POST` | `/agent/code` | Editor code actions: docstring, refactor, tests, fix errors, new file style actions. |

### Harper phases

Prefix `/v1/harper`.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/idea` | Generate/update `docs/harper/IDEA.md`. |
| `POST` | `/spec` | Generate/update `docs/harper/SPEC.md`. |
| `POST` | `/plan` | Generate/update `PLAN.md` and `plan.json`. |
| `POST` | `/kit` | Generate or harden REQ candidate artifacts; supports staged KIT phases and `kit.repair` (auto-eval / auto-gate). |
| `POST` | `/eval` | Harper eval pre-pass / local-agent diagnostic package route. |
| `POST` | `/extend` | `/extend` (append REQs) and `/idea --extend` (release cascade: IDEA/SPEC/TECH_CONSTRAINTS merged, PLAN delta). |
| `POST` | `/finalize` | Generate final release/PR artifacts, the solution eval profile and the developer report; verification repair. |
| `POST` | `/local-agent/complete` | Normalize local-agent execution result and returned candidate artifacts. |

### Canonical eval/gate

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/eval/run` | Run canonical eval and produce normalized eval evidence. |
| `GET` | `/v1/eval/roots` | Folders eval may read and where the stack runs from. |
| `POST` | `/v1/eval/lock` | Resolve a KIT manifest's lockfile in the sandbox (for a local agent with no network). |
| `GET` | `/v1/eval/progress` | Live progress of the REQ's eval or gate in flight (phase, checks n/N, regression REQs). |
| `POST` | `/v1/gate/check` | Apply gate policy and produce gate decisions. |
| `POST` | `/v1/gate/override` | Audited developer override of a gate. |
| `POST` | `/v1/acceptance/lock` | Lock the acceptance tests and eval profile (acceptance-first KIT). |
| `POST` | `/v1/acceptance/amend` | Govern acceptance files a local agent changed. |
| `POST` | `/v1/acceptance/accept` | Accept the developer's audited edits (or an added test-runner hook) into the lock. |
| `GET` | `/v1/eval/tools` | Eval tools catalog, installed tools and versions, approvals. |
| `POST` | `/v1/eval/tools/check`, `/install`, `/update`, `/restore` | Find, install, update or restore eval tools. |

### RAG

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/rag/index` | Index provided files or workspace path content into RAG. |
| `POST` | `/v1/rag/reindex` | Reindex workspace/project content. |
| `POST` | `/v1/rag/search` | Semantic search (keyword search with `CLIKE_VECTOR_STORE=local`). |
| `POST` | `/v1/rag/fetch` | Fetch indexed docs by prefix/query constraints. |
| `POST` | `/v1/rag/fetch_by_paths` | Fetch indexed docs by explicit paths. |
| `POST` | `/v1/rag/purge` | Purge indexed RAG content. |
| `POST` | `/v1/rag/sources` | List indexed paths with their chunk counts (Memory panel). |

### MCP

| Method | Path | Purpose |
|---|---|---|
| `MCP` | `/mcp` | Streamable HTTP MCP server mounted by the Orchestrator when enabled. |

---

## 2) Gateway HTTP APIs

### Health and models

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Gateway health. |
| `GET` | `/v1/models` | Model catalog. |
| `GET` | `/v1/models/validate` | Validate configured model catalog. |
| `GET` | `/v1/providers` | Configured providers. |

### Model IO

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/chat/completions` | OpenAI-compatible chat completions with provider routing. |
| `POST` | `/v1/embeddings` | Embeddings endpoint. |
| `POST` | `/v1/harper/run` | Gateway Harper run route: calls the provider with the `composed_messages` of the orchestrator (plus RAG and history). |
| `POST` | `/v1/harper/telemetry` | Record the telemetry of a local-agent run. |

### Telemetry

Prefix `/v1/metrics`.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/login`, `/logout` | Telemetry UI session (service token, `HttpOnly` cookie). |
| `GET` | `/harper/ui` | Telemetry UI. |
| `GET` | `/harper/files` | Harper telemetry files. |
| `GET` | `/harper/projects` | Harper projects telemetry. |
| `GET` | `/harper/aggregate` | Aggregate telemetry. |
| `GET` | `/harper/series` | Time-series telemetry. |
| `GET` | `/harper/top` | Top telemetry dimensions. |
| `GET` | `/harper/raw` | Raw telemetry. |
| `GET` | `/harper/aggregate_file` | File-backed aggregate telemetry. |
| `GET` | `/harper/series_file` | File-backed series telemetry. |
| `GET` | `/harper/top_file` | File-backed top telemetry. |
| `GET` | `/harper/raw_file` | File-backed raw telemetry. |
| `GET` | `/harper/reqs`, `/harper/reqs_file` | Per-REQ analytics, KPIs and estimate (project or file). |

---

## 3) VS Code Extension Commands

| Command | Purpose |
|---|---|
| `clike.openChat` | Open CLike chat. |
| `clike.harper.init` | Initialize Harper workspace docs/templates. |
| `clike.chat.clearSession` | Clear current model chat session. |
| `clike.chat.openSessionFile` | Open current model session JSONL. |
| `clike.ping` | Ping services. |
| `clike.codeAction` | Generic code action entrypoint. |
| `clike.addDocstring` | Generate docstring via Orchestrator. |
| `clike.refactor` | Refactor selected/current code. |
| `clike.generateTests` | Generate tests. |
| `clike.fixErrors` | Fix errors using AI. |
| `clike.applyUnifiedDiffHardened` | Apply unified diff with hardened path. |
| `clike.applyUnifiedDiff` | Apply unified diff. |
| `clike.applyNewContent` | Apply new content. |
| `clike.applyLastPatch` | Apply last patch. |
| `clike.setServiceToken` | Set (paste or generate) the service token used for Orchestrator/Gateway calls; stored in SecretStorage. |
| `clike.clearServiceToken` | Remove the stored service token. |
| `clike.copyExtensionMcpToken` | Copy the token of the extension's operational MCP server. |
| `clike.listModels` | List models through Gateway. |
| `clike.checkServices` | Check service connectivity. |
| `clike.ragReindex` | RAG reindex through Orchestrator. |
| `clike.ragSearch` | RAG search through Orchestrator. |
| `clike.gitCreateBranch` | Create Git branch. |
| `clike.gitCommitPatch` | Commit patch. |
| `clike.gitOpenPR` | Open PR. |
| `clike.gitSmartPR` | Smart PR helper. |
| `clike.promoteReqSources` | Promote REQ source code. |
| `clike.promoteReqSourcesQuick` | Quick promote REQ source code. |

---

## 4) Chat Slash Commands

| Slash command | Purpose |
|---|---|
| `/init` | Create a Harper project from the template. |
| `/idea` | Generate/update IDEA. |
| `/idea --extend [--from attachment] [--release vN] [--dry-run]` | Release cascade of a delivered project: IDEA/SPEC/TECH_CONSTRAINTS merged, PLAN delta (ADDED/MODIFIED/REMOVED REQs). |
| `/spec` | Generate/update SPEC. |
| `/plan` | Generate/update PLAN and plan JSON. |
| `/extend`, `/add-req` | Append REQs to the plan (plan-only). |
| `/kit [REQ-ID]` | Generate/harden candidate artifacts for a REQ. |
| `/eval [REQ-ID] [--fix ["hint"]]` | Run eval for a REQ; `--fix` runs the governed repair loop. |
| `/gate [REQ-ID] [--fix ["hint"]]` | Gate and promote (auto-merge) a REQ when evidence passes; `--fix` repairs a failing gate. |
| `/finalize` | Generate final release artifacts and verify the integrated solution. |
| `/tools [search|add|update|remove]` | Eval tools catalog of the sandbox. |
| `/ragIndex <glob-or-path>` | Index workspace content into RAG. |
| `/ragSearch <query>` | Search indexed RAG context. |
| `/agent-default codex|claude|opencode|auto` | Set preferred local-agent executor. |
| `/agent-model [claude|codex|opencode] [model|list]` | Show or set the local agent model. |
| `/agent-session [new|new all]` | Show or restart the agent chat sessions. |

---

## 5) Orchestrator MCP Tools

Mounted at `/mcp` when `CLIKE_MCP_SERVER_ENABLED=true`.

| Tool | Purpose |
|---|---|
| `clike_capabilities_list` | List Orchestrator MCP capabilities and non-exposed operations. |
| `clike_health_get` | Read orchestrator health/workspace roots. |
| `clike_models_list` | Read configured models. |
| `clike_profiles_list` | Read routing profiles. |
| `clike_routing_resolve` | Resolve model routing. |
| `clike_about` | Explain CLike. |
| `clike_harper_workflow_explain` | Explain Harper workflow. |
| `clike_artifacts_explain` | Explain canonical artifacts. |
| `harper_project_read_core` | Read core Harper docs. |
| `harper_doc_read` | Read a Harper doc. |
| `harper_plan_read` | Read plan JSON/plan state. |
| `harper_req_list` | List REQs. |
| `harper_req_get` | Get one REQ. |
| `harper_req_next` | Resolve next eligible REQ. |
| `harper_kit_prepare` | Prepare target contract, file requirements, and promotion manifests for a REQ. |
| `rag_search` | Search RAG. |
| `runs_list` | List run directories. |
| `runs_read` | Read a run bundle. |
| `eval_read_summary` | Read latest or selected eval summary. |
| `gate_read_decision` | Read latest or selected gate decision. |
| `harper_status_read` | Summarize Harper status. |
| `clike_operational_model_explain` | Explain Model 2: external agent interacts with extension MCP. |
| `rag_docs_status` | Check docs RAG availability. |
| `rag_reindex_docs` | Reindex docs into RAG. |
| `rag_reindex_docs_if_empty` | Reindex docs only if missing. |

---

## 6) Extension Operational MCP Tools

Default URL:

```text
http://127.0.0.1:55742/mcp
```

Supported JSON-RPC methods:

- `initialize`
- `notifications/initialized`
- `tools/list`
- `tools/call`

| Tool | Purpose |
|---|---|
| `clike_extension_status` | Read extension state, workspace, chat status, and next Harper action. |
| `harper_next_action` | Return next REQ or `finalize_only`. |
| `harper_run_phase` | Run `/idea`, `/spec`, `/plan`, `/kit`, `/eval`, `/gate`, or `/finalize` through the governed chat flow and return its outcome (waits up to `wait_seconds`). |
| `harper_init` | `/init` of the folder open in VS Code, in place (existing files are kept). |
| `harper_run_status` | Status and outcome of a run started by `harper_run_phase`, `eval_run` or `gate_check`. |
| `cancel_run` | Stop a run started over MCP (same as the chat's Cancel). |
| `eval_run` | Run `/eval` for a REQ, optionally `fix` (auto-eval) with a `hint`. |
| `gate_check` | Run `/gate` for a REQ. |
| `harper_kit_next` | Dispatch `/kit <next-REQ>`. |
| `harper_continue_loop` | Dispatch next `kit`, `eval`, or `gate`, or `/finalize` when all REQs are done. |
| `harper_autopilot` | `/autopilot`: `{action: start, max_reqs?, executor?: cloud|codex|claude|opencode, methodology?: bmad}` delivers every REQ unattended (kit → eval with fix → gate; returns at once), `status` (running, current step, promoted, parked with reasons, next), `stop` (after the current step). |
| `rag_reindex` | Reindex workspace files through extension collector. |
| `rag_docs_status` | Check docs RAG status. |
| `rag_docs_reindex_if_empty` | Reindex docs when missing. |

---

## 7) Security and Boundaries

- Orchestrator MCP is service/read-only and does not expose arbitrary shell, Git mutation, raw provider proxying, or direct phase execution.
- Extension MCP is operational but only dispatches normal CLike slash commands: no overrides, promotion choices or Git from MCP.
- Local agents are constrained by `AGENT_EXECUTION_CONTEXT.json`.
- Local agents must not run Git, promote files, or write outside allowed candidate roots.
- Canonical eval/gate remain CLike-owned.
