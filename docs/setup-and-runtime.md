# Setup and Runtime

## Default local topology

The inspected `docker/docker-compose.yml` defines these services:

- `gateway` on `127.0.0.1:8000`
- `orchestrator` on `127.0.0.1:8080`
- `qdrant` on `127.0.0.1:6333` — semantic search (see below)
- `eval-sandbox` — not published; executes eval/gate commands (see below)
- `eval-tools` — not published; installs native tools of the eval tools catalog into the volume the sandbox mounts read-only
- `ollama` on `127.0.0.1:11434` — optional, only with `--profile ollama`

All ports are published on loopback only. Set `CLIKE_PROJECTS_DIR` in `docker/.env`
(see `docker/.env.example`): it is mounted read-only at the same path and exposed as `DEV_FOLDER`.
The stack runs with Podman (`podman-compose`) or Docker Compose.

## Service startup model

### Gateway
Image command (Python 3.12, dependencies installed from `gateway/uv.lock`):
```bash
uvicorn main:app --host 0.0.0.0 --port 8000
```

### Orchestrator
Image command (Python 3.12, dependencies from `orchestrator/uv.lock`, plus the
`eval-toolchain` group used by KIT LTC commands while eval runs in this container):
```bash
uvicorn app:app --host 0.0.0.0 --port 8080
```

Both services have compose healthchecks; the orchestrator starts after the gateway is healthy.
Both run as the non-root user `clike` (uid 1000).

### Mounts
- orchestrator: the CLike repo read-only at `/workspace` (including `.git`), writable only
  `src/` and `tests/` (generated code), `docker/runs` at `/app/runs`, configs read-only,
  the projects dir read-only at its host path.
- gateway: `configs` read-only, `telemetry` read-write, the projects dir read-only.
There is no `--reload` in containers: rebuild the images after code changes.

### Eval sandbox
`eval-sandbox` runs the LTC commands of eval/gate (they are authored by models during `/kit`).
It holds no credentials (it refuses to start if any are present), lives only on the dedicated
`evalnet` network (it cannot reach the gateway or Qdrant), runs non-root on a read-only root
filesystem with a 1 GB tmpfs `/tmp` and its work dirs (venvs, `node_modules`, Playwright browsers) and the
package caches of every ecosystem (pip, uv, npm, Go, Maven, Gradle, NuGet, Cargo — shared by every eval and
regression; a value the KIT sets itself wins) on the `eval_work` volume (`CLIKE_EVAL_BASE_DIR=/var/clike-eval`), all capabilities dropped and resource limits, and sees the
projects directory read-only. Egress is allowed so that dependency installs work; for offline
evaluation (dependencies already available) start the stack with:

```bash
podman-compose -f docker-compose.yml -f compose.eval-offline.yml up -d
```

The sandbox runs with an init (`init: true`) that reaps the processes the checks orphan.

The results the judge keeps between runs on that volume (the "already failing" checks of the promoted tree,
the regressions kept for reuse) are sealed with a key that exists only in the sandbox process's memory: a
file it did not write is ignored and the checks run again. A restart of the sandbox forgets them, so the first
eval after it runs those checks again.

### Eval tools
`eval-tools` installs the native tools an eval needs (`orchestrator/eval_tools_catalog.yaml`:
database and messaging clients, cloud and IaC CLIs, toolchains — conda-forge) into the
`eval_tools` volume, after the developer's confirmation in VS Code (see `auto-eval.md`). Only the
orchestrator reaches it (`toolsnet`), it holds no credentials, runs non-root on a read-only root
filesystem and installs catalog entries only: conda-forge packages, `pip` CLIs and `download`
vendor archives (https, verified by sha256). The sandbox mounts the volume read-only and
appends `/opt/clike-tools/bin` to the PATH of the checks. Each tool has its own environment
(`/opt/clike-tools/envs/<tool>`); the exact versions are locked in `docker/runs/state/eval-tools/lock.json`,
from which `./rebuild.sh` restores a new volume. `./rebuild.sh --update-tools` also updates every
tool (and the image's PostgreSQL client) to its latest version and prints the changes; without it
versions do not change. The offline overlay
(`compose.eval-offline.yml`) cuts the sandbox egress only: tools can still be installed.

Gate integrity state (acceptance locks, override audit log) lives in `docker/runs/state`.

### Ollama (optional)
Started only with `podman-compose --profile ollama up -d`; an init container ensures `nomic-embed-text` is present.
A local chat model can also run outside the stack, on any platform: [local model](local-model.md).

### Documents and Qdrant
The orchestrator keeps the indexed documents whole in `CLIKE_STATE_DIR/rag/documents.sqlite`: reads by
path come from there, exactly as indexed. Qdrant is the vector store for semantic search (embeddings
through the gateway's embedding model); it starts with the stack, and its existing volume is kept and read
for documents indexed before. `CLIKE_VECTOR_STORE=local` in the root `.env` turns it off (keyword search,
no embeddings).

## Main environment variables

### Shared (root `.env`, loaded by both services)
- `CLIKE_API_TOKEN` — **required** service token (`openssl rand -hex 32`); every endpoint except
  `/health` requires `Authorization: Bearer <token>`. Without it the services answer `503`.
- `CLIKE_ALLOWED_HOSTS` — optional override of accepted `Host` names
  (default `localhost,127.0.0.1,::1,gateway,orchestrator`).
- provider keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, …, and the `*_API_KEY` an OpenAI-compatible
  catalog entry names).
- `CLIKE_VECTOR_STORE` — `local` runs without Qdrant (documents kept whole, keyword search).
- `CLIKE_TELEMETRY_DUMP_RETENTION_DAYS` — full prompts, raw provider answers and rejected artifacts
  (`prompt_debug/`, `llm_provider_raw/`, `clike_raw/`, `rejected/`): kept for 30 days by default;
  `0` keeps them (read by the gateway).

### Compose (`docker/.env`)
- `CLIKE_PROJECTS_DIR` — host folder containing your projects; mounted read-only at the same path
  and exposed to the services as `DEV_FOLDER`. Eval/gate only operate on projects under it, or on a
  project mounted by `docker/mount-project.sh` (read-only, that folder only; `CLIKE_EVAL_ALLOWED_ROOTS`
  in the git-ignored `docker/compose.projects.yml`). The extension offers it on confirmation.

### Eval / gate (orchestrator)
- `DEV_FOLDER` — allowed root for eval/gate project roots (set from `CLIKE_PROJECTS_DIR`).
- `CLIKE_EVAL_SANDBOX_URL` — eval sandbox endpoint (compose: `http://eval-sandbox:8090`; unset = in-process).
- `CLIKE_EVAL_TOOLS_URL` — eval tools service (compose: `http://eval-tools:8091`; unset = tools cannot be installed).
- `CLIKE_EVAL_KEEP_REQS` (3), `CLIKE_EVAL_MIN_FREE_GB` (10), `CLIKE_EVAL_PROJECT_RETENTION_DAYS` (7) — eval
  disk pruning in the sandbox volume (see [auto-eval, Eval disk](auto-eval.md#eval-disk)).
- `CLIKE_DISK_WARN_PERCENT` (80) — `docker/rebuild.sh` warns when the Podman machine disk is fuller.
- `CLIKE_EVAL_TOOLS_STALE_DAYS` (30) — after how many days `/tools` and `rebuild.sh` remind you to update the eval tools; `CLIKE_EVAL_TOOLS_MAX_DOWNLOAD_MB` (1500) — size limit of a vendor archive.
- `CLIKE_STATE_DIR` — gate integrity state (compose: `/app/runs/state`).
- `CLIKE_EVAL_ALLOWED_ROOTS` — additional allowed roots (path-separator list).
- `CLIKE_ALLOW_INLINE_LTC` — `1` to accept inline-only LTC profiles (default: the workspace profile
  file is authoritative).
- `CLIKE_EVAL_REGRESSION_WORKERS` (`auto`: what the sandbox's memory and CPUs sustain, at most 4; a number up
  to 8) and `CLIKE_EVAL_PARALLEL_STATIC` (2, `0` = in sequence) — promoted REQs regressed at the same time,
  and the REQ's static checks run beside its tests.

### Orchestrator
- `CLIKE_CLOUD_MAX_PROMPT_CHARS` — largest cloud prompt CLike sends (default `600000` chars, about
  150k tokens); a larger one is refused with its size (`cloud_context_too_large`) instead of
  overflowing the model. Raise it for a model with a larger context.
Important environment variables in compose:
- `GATEWAY_URL=http://gateway:8000`
- `RUNS_DIR=/app/runs`
- `WORKSPACE_ROOT=/workspace/`
- `CODE_ROOT_BASE=src`
- `TEST_ROOT_BASE=tests`
- `GENERATED_ROOT=generated` (workspace-relative folder for coding-mode files)
- `RAG_BASE_URL=http://localhost:8080/v1/rag`
- `RAG_TOP_K=12`
- `INLINE_MAX_FILE_KB=64`
- `INLINE_MAX_TOTAL_KB=256`
- `RAG_SIZE_THRESHOLD_KB=64`
- `EMBEDDING_DIM=1536`, `RAG_EMBED_MODEL=openai:text-embedding-3-small`, `RAG_SCORE_THRESHOLD=0.30`
- `RAG_EMBED_BATCH_SIZE` (64), `RAG_EMBED_CONCURRENCY` (4) — batched, incremental indexing
- `CLIKE_MCP_SERVER_ENABLED=true`

### Gateway
Important environment variables in compose:
- `MODELS_CONFIG=/workspace/configs/models.yaml`
- `HARPER_TELEMETRY_DIR=/workspace/telemetry`
- `CLIKE_TELEMETRY_RETENTION_DAYS` — delete every telemetry file, cost records included, older than N
  days; unset or `0` keeps the cost records (default).
- `GATEWAY_DUMP_DIR=/app/runs/gateway_dumps`
- `RAG_BASE_URL=http://orchestrator:8080/v1/rag`
- `RAG_TOP_K=12`
- `RAG_EMBED_MODEL=openai:text-embedding-3-small`

RAG storage, the embedding dimension and the score threshold belong to the orchestrator
(`EMBEDDING_DIM`, `RAG_SCORE_THRESHOLD`): the gateway is a client of `/v1/rag`.

## Model catalog

The current model catalog is stored in:
- `configs/models.yaml`

It defines:
- defaults
- models
- profiles
- routing
- scoring weights

Calls to the Responses API are sent with `store: false`: the provider does not keep the request and its
answer for later retrieval (CLike never reuses a stored response).

### Open-weight models (OpenAI-compatible servers)

Any server that speaks the OpenAI chat API — a hosted open-weight API, a model router, a local inference
server — is one catalog entry of kind `openai_compatible`:

```yaml
  - id: host:open-coder            # what the extension and the profiles select
    name: open-coder
    provider: openai_compatible
    base_url: https://llm.example.com/v1
    api_key_env: MODEL_HOST_API_KEY   # set in the root .env
    remote_name: open-coder-v4       # the model name the server expects
    modality: chat
    enabled: true
    context_window: 131072
    max_output_tokens: 32768
    pricing:                         # from the server's price list
      input_per_1k: <input price>
      output_per_1k: <output price>
    license: apache-2.0              # read the model's license before using it for a customer
```

The gateway reads the endpoint only from this file, never from a request. The rules, checked by the catalog
validator at start-up and on every call:

- `api_key_env` names a provider key: `*_API_KEY`, never a `CLIKE_*` variable. It is required for a remote
  server; a local server without a key gets the placeholder `EMPTY`.
- A remote `base_url` uses `https`. Plain `http` is accepted only for a local server: loopback, a private
  address, `localhost`, `host.containers.internal`, `host.docker.internal`, or a single-label host such as a compose service
  (`http://inference:8000/v1`). Link-local addresses are never local.
- The URL carries no credentials, query or fragment.
- Only an entry with `enabled: true` can be called; keep templates disabled.
- For `never_send_source_to_cloud` and `prefer_local_for_codegen`, a model is local only when its entry says
  `local: true` and its `base_url` is local.
- `sampling` (optional) sets the values the model's makers recommend: `temperature`, `top_p`, `top_k`, `min_p`,
  `repetition_penalty`, `presence_penalty`, `frequency_penalty`, numbers only; anything else is a catalog error.
  They replace the phase's temperature: many open-weight models repeat themselves at low temperatures until the
  output limit runs out. Example: `sampling: { temperature: 0.7, top_p: 0.8, top_k: 20 }`.

An enabled `local: true` entry is also a model of the OpenCode agent (`clike/<name>`): CLike passes it to OpenCode,
with its sampling and limits, each time it starts it ([local agents](local-agents.md#the-third-local-agent-opencode)).

Two older provider names the catalog validator already accepted are aliases of the same kind. Calls use the
chat API with `max_tokens`; the file contract travels in the prompt (no `response_format`), as for the other
tool-oriented providers. `GET /v1/models` reports each entry's availability and, when it is not available, why
(`missing <KEY>`).

- `configs/models.yaml` ships two disabled templates, a remote server and a local one: copy one, fill in the
  server's values and its price list, then enable it.
- Reasoning models that write their reasoning inline, in a leading `<think>` block, are read without it: only
  the answer reaches the file parser, so a draft inside the reasoning never becomes a file.
- An answer cut at the output limit or the context window is never written (`output_truncated`, as for every
  provider): raise `max_output_tokens` within what the server allows, or choose a model with a larger limit.
- To compare models on the same projects, run the Harper benchmark with `--models` (`benchmark/README.md`).
- A model on this machine, with the scripts that download and serve it: [local model](local-model.md).

### Default model choices
Current defaults:
- `chat_model: gpt-5.4-mini`
- `embedding_model: openai:text-embedding-3-small`

### Example profile routing
Current examples include:
- `plan.fast`
- `code.strict`
- `chat.cheap`
- `local.codegen`
- `cloud.codegen`

With `routing.never_send_source_to_cloud: true`, only a local model (Ollama, or an OpenAI-compatible entry with
`local: true` on a local `base_url`) receives Harper phases, chat and embeddings; a cloud model, chosen or
routed, is refused with `409 source_stays_local` and nothing is sent.

Current routing map includes:
- `idea -> plan.fast`
- `spec -> plan.fast`
- `plan -> plan.fast`
- `kit -> code.strict`
- `build -> code.strict`
- `finalize -> local.codegen`
- `chat -> chat.cheap`

## VS Code extension runtime settings

Current extension settings include:

### Core service URLs
- `clike.orchestratorUrl`
- `clike.gatewayUrl`

### Harper and chat
- `clike.harperTimeout`
- `clike.optimizeFor`
- `clike.chat.persistDir`
- `clike.chat.autoWriteGeneratedFiles`

### Execution
- `clike.execution.defaultPreference`
- `clike.agentChat.approvals` (`auto`) — approvals of the agent chat's edits and commands: `auto` asks nothing and
  checks the writes after the run, `ask` asks before each one. In the Harper phases with Claude Code it answers
  what a permission rule sends to a person (an organisation's `ask` rules on scripts, Dockerfile, lockfiles):
  `auto` allows the writes inside the phase's roots, `ask` asks

### Eval, gate, finalize
- `clike.eval.regression` (`true`), `clike.gate.strictWarnings` (`false`), `clike.gate.autoPromote` (`merge`)
- `clike.autoEval.maxCycles`, `clike.autoEval.extraCyclesOnProgress`, `clike.autoEval.afterKit`,
  `clike.autoEval.agentEvalChecks` (see [auto-eval.md](auto-eval.md))
- `clike.evalTools.install` (`ask` | `always` | `never`)
- `clike.kit.acceptanceFirst` (`false`)
- `clike.finalize.verify`, `clike.finalize.verifyMaxCycles` — `/finalize` solution verification
- `clike.finalize.localCheck` (`ask` | `always` | `off`, machine), `clike.finalize.localCheckTimeoutMinutes`
  (30) — the local check `/finalize` writes, run on this machine without your credentials; the time-out stops
  everything it started

### Local agents
- `clike.localAgent.enabled`
- `clike.localAgent.preferredExecutor`
- `clike.localAgent.allowEval`
- `clike.localAgent.restrictToKitPhases`
- `clike.localAgent.timeoutMinutes` — used by executors without their own timeout set (see [local-agents.md](local-agents.md#timeouts))
- `clike.localAgent.phaseMcpServers` — the MCP servers an agent may load in a Harper run (default `["figma"]`; see [local-agents.md](local-agents.md#frontend-from-figma-framework-agnostic))

### Claude Code
- `clike.claudeCode.enabled`
- `clike.claudeCode.command`
- `clike.claudeCode.model`
- `clike.claudeCode.printModeFlag`
- `clike.claudeCode.permissionMode`

### GPT Codex
- `clike.localAgent.codex.enabled`
- `clike.localAgent.codex.command`
- `clike.localAgent.codex.model`
- `clike.localAgent.codex.sandboxMode`

### OpenCode
- `clike.opencode.enabled`
- `clike.opencode.command`
- `clike.opencode.model`
- `clike.opencode.variant`
- `clike.opencode.timeoutMinutes`

### Git
Automation is **off by default** (see [git-and-promotion.md](git-and-promotion.md)):
- `clike.git.autoCommit` (`false`) — commit only the files of each phase
- `clike.git.autoPush` (`false`, machine) — push commits, tags and gate merges
- `clike.git.gitMergeOnGate` (`false`) — merge the REQ branch after a PASS gate
- `clike.git.openPR` (`false`) — open a PR on `/finalize`
- `clike.git.pushRebase` (`false`)
- `clike.git.gitDeleteBranchOnMerge`, `clike.git.gitReturnToFeatureAfterMerge`
- `clike.git.remote`, `clike.git.remoteUrl`, `clike.git.defaultBranch`, `clike.git.branchPrefix`,
  `clike.git.tagPrefix`, `clike.git.conventionalCommits`, `clike.git.prBodyPath`

### Service authentication
- the service token is not a setting: run **CLike: Set Service Token** (stored in SecretStorage)

### MCP (extension operational server)
- `clike.mcp.extensionServerEnabled` (`false`)
- `clike.mcp.extensionServerHost` (`127.0.0.1`), `clike.mcp.extensionServerPort` (`55742`)
- `clike.mcp.extensionServerToken` — optional legacy override; by default a generated token in
  SecretStorage (*CLike: Copy Extension MCP Token*)

Security-relevant settings (service URLs, agent binaries/flags/permission and sandbox modes, MCP
server, Git remote/push/auto-commit, the `/finalize` local check) are **machine-scoped**: a workspace cannot override them.

## Local workspace assumptions

The current source tree assumes:
- repository root mounted read-only under `/workspace` (only `src/` and `tests/` writable)
- run artifacts under `/runs`
- docs under `docs/harper`
- source roots normally under `src`
- test roots normally under `tests`

The extension also expects:
- `.clike/project.json` for project metadata where present
- session persistence under `.clike/sessions` by default

## Health endpoints

Useful runtime checks:
- gateway: `GET /health`
- orchestrator: `GET /health`
- orchestrator Harper namespace: `GET /v1/harper/health`

## Startup guidance

A normal local startup sequence is:
1. configure `.env` (provider keys, `CLIKE_API_TOKEN`) and `docker/.env` (`CLIKE_PROJECTS_DIR`)
2. `cd docker && podman-compose up -d --build` (Qdrant, gateway, then orchestrator once the gateway
   is healthy; add `--profile ollama` for the Ollama runtime; a local chat model can run outside the
   stack: [local model](local-model.md))
3. in VS Code run *CLike: Set Service Token*
4. open the CLike chat, fetch models and verify health from the extension
5. initialize or switch the Harper project if needed

After code changes: `cd docker && ./rebuild.sh` (cached build, recreated containers, health and
image check, eval tools restored from their lock).

## Operational cautions

- Projects live under `CLIKE_PROJECTS_DIR` or are mounted by `docker/mount-project.sh`: eval/gate refuse other project roots (`403`).
- Candidate artifacts are stored under `runs/kit/<REQ-ID>/...`; do not confuse them with promoted canonical roots.
- MCP is optional and mounted only when orchestrator-side enablement is active.
