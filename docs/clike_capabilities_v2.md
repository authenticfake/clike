# CLike Capabilities

## Purpose

CLike is an AI-native software generation pipeline for repository-aware, eval-driven development.

It combines:

- VS Code extension UX;
- FastAPI orchestration;
- cloud model gateway;
- local coding agents;
- RAG;
- Git integration;
- Harper workflow governance;
- MCP-based agent interoperability.

The delivery loop is:

```text
IDEA → SPEC → PLAN → KIT → EVAL → GATE → FINALIZE
```

and, for the next release of a delivered project, `/idea --extend` → KIT → EVAL → GATE → FINALIZE.

## VS Code Extension Capabilities

The VS Code extension is the operational frontend of CLike.

### Chat and Command Surface

Supported Harper commands:

```text
/init
/idea
/idea --extend [--from attachment] [--release vN] [--dry-run]
/spec
/plan
/extend
/kit <REQ-ID>
/eval <REQ-ID> [--fix ["hint"]]
/gate <REQ-ID> [--fix ["hint"]]
/tools [search <text> | add <tool[@version]> | update [tool…] | remove <tool>]
/finalize
/ragIndex <glob>
/ragSearch <query>
/agent-default claude|codex|opencode|auto
/agent-model [claude|codex|opencode] [model|list]
/agent-session [new|new all]
```

The extension manages:

- command parsing;
- mode selection;
- model selection;
- execution preference;
- chat output;
- command state;
- response rendering.

### Workspace Awareness

The extension can access the active local workspace.

It can:

- read project files;
- write generated artifacts;
- collect candidate files;
- collect RAG items;
- inspect Git repository metadata;
- resolve workspace root;
- pass repository context to the orchestrator.

### Local File Generation

For cloud KIT responses, the extension writes files returned by the orchestrator.

For local-agent KIT/EVAL flows, the extension writes orchestrator package files and lets the agent write candidate artifacts under:

```text
runs/kit/<REQ-ID>/src
runs/kit/<REQ-ID>/test
runs/kit/<REQ-ID>/ci
runs/kit/<REQ-ID>/docs
runs/kit/<REQ-ID>/root      # repository-root deliverables (KIT)
runs/kit/<REQ-ID>/reports   # eval pre-pass only
```

### Local Agent Actuator

The extension physically executes local agents.

Supported executor families:

- Claude Code;
- GPT Codex / Codex CLI-style workflows;
- OpenCode (any model its configuration lists, a local one included).

The extension handles:

- CLI availability detection;
- command resolution;
- prompt transport;
- stdout collection;
- stderr collection;
- exit-code collection;
- artifact collection;
- result submission to the orchestrator.

The extension is the actuator, not the workflow brain.

### Git Integration

The extension owns local Git operations.

It can:

- detect repository state;
- collect branch and remote metadata;
- support gate and promotion workflows;
- integrate Git actions after CLike phases.

Local agents must not run Git commands. It is in charge to Clike.

### RAG Collection

The extension can collect and index local files.

Typical commands:

```text
/ragIndex docs/**/*
/ragIndex runs/kit/<REQ-ID>/**/*
/ragSearch <query>
```

Indexable material includes:

- docs;
- source;
- tests;
- CI contracts;
- reports;
- markdown documentation.

### Extension MCP Operational Server

The extension exposes a local MCP-compatible operational server for Model 2.

Tools include:

- `clike_extension_status`;
- `harper_next_action`;
- `harper_run_phase`;
- `harper_run_status`;
- `harper_init`;
- `cancel_run`;
- `harper_autopilot`;
- `eval_run` (optionally `fix`);
- `gate_check`;
- `harper_kit_next`;
- `harper_continue_loop`;
- `rag_reindex`;
- `rag_docs_status`;
- `rag_docs_reindex_if_empty`.

This server runs normal slash commands through the existing, governed CLike flow and returns
their outcome; no overrides, promotion choices or Git from MCP.

## Orchestrator Capabilities

The orchestrator is the workflow brain.

### Harper Workflow Governance

The orchestrator owns:

- IDEA semantics;
- SPEC semantics;
- PLAN semantics;
- KIT strategy;
- EVAL strategy;
- GATE decisions;
- FINALIZE flow.

It defines:

- phase behavior;
- execution policy;
- local-agent eligibility;
- artifact contracts;
- output contracts;
- eval/gate rules.

### Execution Policy

The orchestrator decides whether a phase should use:

- cloud execution;
- local-agent package;
- canonical eval;
- fallback strategy.

Execution preferences:

```text
cloud_only
prefer_local_agent
local_agent_only
```

(legacy values are normalized: `auto` → `cloud_only`, `hybrid` → `prefer_local_agent`).

The extension can request a preference, but the orchestrator decides valid behavior.

### Local-Agent Package Generation

For local-agent-capable phases, the orchestrator creates explicit packages.

For `/kit`:

```text
runs/kit/<REQ-ID>/docs/AGENT_EXECUTION_CONTEXT.json
runs/kit/<REQ-ID>/docs/AGENT_PROMPT.md
```

For `/eval`:

```text
runs/kit/<REQ-ID>/docs/AGENT_EVAL_CONTEXT.json
runs/kit/<REQ-ID>/docs/AGENT_EVAL_PROMPT.md
```

These packages define:

- workflow owner;
- agent role;
- allowed write roots;
- forbidden paths;
- required inputs;
- expected outputs;
- local runtime;
- dependency analysis rules;
- test double policy;
- hard rules.

### Result Normalization

The extension sends local-agent results to:

```text
/v1/harper/local-agent/complete
```

The orchestrator normalizes:

- phase;
- REQ-ID;
- stdout;
- stderr;
- exit code;
- generated files;
- required outputs (the same as a cloud KIT: `ci/LTC.json`, `ci/HOWTO.md`, `docs/ACCEPTANCE.json`,
  the README and KIT docs; checked against every path of the candidate);
- warnings;
- errors;
- execution metadata.

### Eval Ownership

CLike keeps eval ownership.

A local agent can run an eval pre-pass, but final validation remains canonical CLike eval.

Eval can use:

- `LTC.json`;
- `HOWTO.md`;
- candidate files;
- tests;
- reports;
- local-agent output.

### Gate Ownership

Gate remains CLike-owned.

Gate is responsible for:

- pass/fail decision;
- plan status updates;
- Git integration;
- promotion readiness;
- workflow consistency.

### Orchestrator MCP Service

The orchestrator exposes an MCP service surface for explanation and support.

It can:

- explain CLike architecture;
- describe Harper workflow;
- provide RAG docs status;
- reindex docs when workspace access exists;
- expose service-level context to agents.

It should not bypass the extension operational flow for phase execution.

## Gateway Capabilities

The gateway abstracts the model providers of the catalog.

### Model Routing

The gateway routes to:

- the cloud providers' models;
- any OpenAI-compatible server (`openai_compatible`: a hosted open-weight API, a model router, a
  local inference server), declared in the catalog;
- a local model served by Ollama.

With `routing.never_send_source_to_cloud` in the catalog, a cloud model is refused for Harper
phases, chat and embeddings (`409 source_stays_local`); only a local model receives the source.

It provides endpoints such as:

- `/v1/models`;
- `/v1/chat/completions`;
- `/v1/harper/run` (phase messages composed by the orchestrator);
- `/v1/embeddings`.

### Provider Normalization

The gateway hides provider-specific behavior from the orchestrator.

It normalizes:

- request shape;
- model IDs;
- generation parameters;
- response format;
- embedding access.

### Cloud vs Local Frontier

CLike has two execution frontiers:

```text
Cloud frontier:
Extension → Orchestrator → Gateway → cloud providers / OpenAI-compatible servers / local model

Local frontier:
Extension → Orchestrator → Agent package → Extension actuator → Claude Code / GPT Codex / OpenCode
```

The gateway owns the cloud frontier. The extension owns the local actuator frontier.

## RAG Capabilities

CLike uses RAG to ground generation and evaluation.

### Indexed Sources

RAG can include:

- Harper docs;
- IDEA/SPEC/PLAN;
- technology constraints;
- lane guides;
- candidate source;
- candidate tests;
- CI contracts;
- generated reports;
- repository documentation.

### RAG Goals

RAG helps:

- reduce hallucination;
- improve repository awareness;
- preserve dependency context;
- support eval and gate;
- provide context to agents;
- recover when documentation context is missing.

### Reindexing

RAG can be reindexed using:

```text
/ragIndex docs/**/*
```

Model 2 MCP tools can check whether docs are indexed and reindex when empty.

### Document store

Indexed documents are kept whole in one SQLite file in the orchestrator's state directory: a read
by path (a dependency's sources for a KIT, the attachments of a phase) returns the document exactly.
Qdrant adds semantic search and is optional: with `CLIKE_VECTOR_STORE=local` CLike searches by
keywords, with no embeddings.

## Local Agent Capabilities

CLike supports local software generation agents.

### Claude Code

Claude Code can execute every local Harper phase package (IDEA … FINALIZE, `/extend`,
`/idea --extend`), the EVAL pre-pass and auto-eval repairs, and the agent chat.

It receives orchestrator-owned prompts and context files.

### GPT Codex

GPT Codex can execute the same local packages, typically through a non-interactive CLI flow
(`codex exec`; the agent chat with approvals uses `codex app-server`).

It may receive prompts through stdin or another configured prompt transport.

### OpenCode

OpenCode can execute the same local packages (`opencode run --format json`, prompt on stdin) on any
model its configuration lists, CLike's local catalog models included, and answers the Free and Coding
chat with each mode's permissions (no per-edit approvals: it is refused outside the output root).
The catalog's local models reach OpenCode from the orchestrator (`GET /v1/agents/opencode/config`)
each time it starts, with their sampling and limits; nothing is written in OpenCode's own files.

### Agent Restrictions

Agents must not:

- write canonical `src/`, `test/`, or `tests/`;
- modify `docs/harper/PLAN.md` or `docs/harper/plan.json` outside the phases that own them (PLAN,
  `/extend`, `/idea --extend`; delivered REQs stay read-only);
- run Git commands;
- write git hooks, CI workflows, agent settings or MCP server lists (the worktree is compared
  before and after every run, and such a write fails it);
- promote files;
- decide final eval/gate pass status;
- bypass the orchestrator.

Agents may:

- generate candidate code;
- generate candidate tests;
- create CI contracts;
- create docs;
- run local checks when allowed;
- repair candidate artifacts during eval pre-pass;
- report environment-blocked checks.

## Harper Phase Capabilities

### IDEA

Creates structured product intent.

### SPEC

Creates testable requirements and acceptance criteria.

### PLAN

Creates REQ-IDs, dependencies, source/test roots, and implementation order.

### KIT

Generates candidate implementation through cloud or local-agent execution.

### EVAL

Validates candidate implementation in the eval sandbox, with the regression of the promoted REQs.
Can include local-agent pre-pass, but canonical eval remains final. `--fix` runs the governed
repair loop (tests locked).

### GATE

Decides promotability, promotes by 3-way auto-merge and coordinates Git state (merge-on-gate).
`--fix` repairs a failing gate.

### FINALIZE

Produces release and handoff documentation (`FINALIZE_REPORT.md`, local setup and start scripts)
and verifies the integrated solution in the sandbox (`ci/SOLUTION_LTC.json`), repairing it while
it fails.

### EXTEND

`/extend` appends REQs to the plan. `/idea --extend` evolves a delivered project to its next
release: release inputs (`docs/inputs/vN/`, `docs/reference/vN/`) merged into IDEA, SPEC and
TECH_CONSTRAINTS, new REQs typed ADDED / MODIFIED / REMOVED, baseline tagged `harper/v<N-1>`.

## Model 2 Agent Capabilities

Through MCP, an agent can ask the extension to:

- report current CLike state;
- identify the next open REQ;
- run `/kit`;
- run `/eval` (optionally with the `--fix` loop);
- run `/gate`;
- run `/finalize`;
- trigger RAG reindex;
- check RAG docs status.

The next REQ policy is intentionally simple:

```text
first REQ in plan.json with status = open
```

If no open REQ exists but one is in progress, CLike can continue it.

If no open or in-progress REQ exists, CLike reports:

```text
finalize_only
```

## Capability Boundaries

### CLike Should

- govern the workflow;
- route execution;
- generate contracts;
- normalize outputs;
- run eval/gate;
- preserve Git and RAG discipline;
- keep humans in strategic control.

### Agents Should

- request actions;
- execute packages;
- generate candidate artifacts;
- harden tests;
- report results.

### Agents Should Not

- bypass CLike;
- mutate canonical roots directly;
- own gate decisions;
- own Git promotion;
- invent unsupported routes;
- duplicate Harper logic.

## Operational Summary

```text
Extension:
  UX, workspace, local actuator, Git, operational MCP.

Orchestrator:
  Harper workflow brain, execution policy, contracts, eval/gate, service MCP.

Gateway:
  cloud model and embeddings abstraction.

RAG:
  grounding and repository-aware context.

Local Agents:
  constrained executors for code generation and hardening.

MCP:
  controlled interface for agents to operate and understand CLike.
```

The result is a governed agentic loop:

```text
Agent requests.
CLike decides.
Executor acts.
Eval verifies.
Gate promotes.
Developer remains in control.
```
