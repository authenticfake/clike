# CLike — Governed AI-Native Delivery for Coding Agents

![CLike logo](images/icons/clike_128x128.png)

[![Made with Python](https://img.shields.io/badge/Made%20with-Python%203.12-3776AB?logo=python)](https://www.python.org/)
[![VS Code Extension](https://img.shields.io/badge/VS%20Code-Extension-007ACC?logo=visualstudiocode)](extensions/vscode)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.11.0-informational)](CHANGELOG.md)

> **From intent to impact.** CLike turns an idea into reviewed, tested and promotable software
> through a governed lifecycle in which cloud models and local coding agents execute, while
> deterministic evaluation and gates decide.

---

## Abstract

Coding agents, cloud models and open-weight models running on the developer's own machine can now produce
large amounts of code quickly.
The open problem is no longer *generation* but **governance**: keeping intent, requirements,
implementation, tests and promotion decisions aligned, auditable and safe when much of the work is
performed by autonomous agents.

CLike is an R&D platform that addresses this problem with three ideas:

1. **A structured lifecycle (Harper)** — `IDEA → SPEC → PLAN → KIT → EVAL → GATE → FINALIZE` —
   where every phase produces canonical, reviewable artifacts and each requirement (REQ) advances
   through short, verifiable loops.
2. **Agent-agnostic execution under one contract** — the same phase contract (inputs, expected
   outputs, allowed write roots, validation) is rendered either as a cloud prompt or as an execution
   package for a local agent, so the choice of executor never bypasses governance.
3. **Evidence-based promotion** — a deterministic eval runner produces evidence, and the gate, not a
   model, decides whether a candidate can be promoted.

```text
The developer leads.        CLike governs.
Models and agents execute.  Eval and Gate decide.
```

## Highlights

- **From idea to running solution** — `IDEA → SPEC → PLAN → (KIT → EVAL → GATE)* → FINALIZE`:
  every REQ is implemented, verified in a sandbox and promoted only through a gate; `/finalize`
  delivers the solution configured and started, with a report of everything it did.
- **Release after release** — `/idea --extend` evolves a delivered project: new needs in
  `docs/inputs/vN/` merged into IDEA and SPEC, new REQs typed ADDED / MODIFIED / REMOVED,
  delivered REQs protected by the regression.
- **Any executor, same rules** — cloud models, open-weight models on any OpenAI-compatible server and
  the three local agents (Claude Code, GPT Codex, OpenCode) receive the same context, the same KIT rules and
  the same contracts; BMAD roles can guide each phase.
- **Source that never leaves the machine** — a local open-weight model (`scripts/local-model.sh`) runs
  every Harper phase, in the cloud execution or through OpenCode; with `routing.never_send_source_to_cloud`
  a cloud model is refused, never used silently.
- **Governance that cannot be bypassed** — locked acceptance tests, regression of delivered REQs,
  evidence-based gate, 3-way promotion, audit; repairs from the real failures (`/eval --fix`) that can
  fix a check but never weaken it; test-runner hooks added after the lock block the gate; whatever a local
  agent writes, wherever it writes it, is seen.
- **Drivable by agents** — through MCP, Claude Code and GPT Codex can run a whole project from `/init`
  to `/finalize`, while CLike still governs every step.
- **Local and stack-agnostic** — Podman or Docker, any language and infrastructure.

**[CLike at a glance →](docs/clike-at-a-glance.md)** — the picture of the whole, area by area.

**[Estimating with CLike →](docs/estimation-example.md)** — a worked enterprise estimate (five services on an event broker): classic work breakdown and staffing against the same scenario with CLike, on measured pilots — about 7–9× on effort and 8–12× on calendar, up to 10× on building and verifying well-specified requirements.

**[The chat (UI) →](docs/chat-ui.md)** — what you see in VS Code: the chat, the cockpit (project, next action, REQs, methodology, last run), the run card and Stop.

## Status

| Version | Date | Milestone |
|---|---|---|
| 1.9.11 | 2026-11 | The failed tests read from the whole output: an already failing test with other values in its message is recognised in a real report. See [CHANGELOG](CHANGELOG.md). |
| 1.10.0 | 2026-11 | Where the time and the money go: the telemetry portal drills a phase down to its requirements, ranks the requirements by cost, time, repairs and failed evals, and gives KPIs and an estimate for the next ones. See [CHANGELOG](CHANGELOG.md). |
| 1.10.1 | 2026-11 | The eval after a good KIT: /plan keeps what the release declared (amended REQs, superseded checks, regression environment), a regression whose environment did not come up runs once more, a sandbox database slow under load is retried, a check run alone gets its setup, and an interrupted eval runs again. See [CHANGELOG](CHANGELOG.md). |
| 1.10.2 | 2026-11 | A promoted REQ reaches the default branch: the gate merge is retried when another git process holds the index for a moment, and /autopilot stops instead of building again a REQ promoted on a branch it is not on. See [CHANGELOG](CHANGELOG.md). |
| **1.11.0** | 2026-11 | Tests that verify the change: a test check that passes without the KIT's code is reported (test strength), and a repair can no longer relax a linter, a type checker, test options or a coverage threshold to pass. See [CHANGELOG](CHANGELOG.md). |

The last five versions; every version and change is in the [CHANGELOG](CHANGELOG.md).

**On `main`, not released yet** ([CHANGELOG — Unreleased](CHANGELOG.md#unreleased)): open-weight models on
any OpenAI-compatible server, a local one included; OpenCode as the third local agent; a gate that a repair
can no longer weaken (check commands, CI scripts, test-runner hooks, the judge's memory); the local agents'
writes watched wherever they land; "never send source to the cloud" that fails closed; project documents
kept whole with Qdrant optional; faster evals (shared package caches, static checks beside the tests); the
chat in the language you write in.

CLike is research software under active development. Interfaces may change between minor versions.

---

## Core concepts

### Harper lifecycle

| Phase | Purpose | Canonical output |
|---|---|---|
| `/idea` | Formalize the idea, scope and constraints | `docs/harper/IDEA.md` |
| `/spec` | Business and technical requirements | `docs/harper/SPEC.md` |
| `/plan` | Requirements (REQ) with acceptance criteria, lanes and dependencies | `docs/harper/PLAN.md`, `plan.json` |
| `/kit <REQ>` | Implement one REQ as a candidate: code, tests, docs, CI profile | `runs/kit/<REQ>/…` |
| `/eval <REQ>` | Run the REQ's checks and collect evidence | eval report |
| `/gate <REQ>` | Decide promotability from the evidence | gate report |
| `/idea --extend` | Next release of a delivered project: new needs from `docs/inputs/vN/` merged into IDEA/SPEC, PLAN delta of REQs typed ADDED / MODIFIED / REMOVED, delivered REQs read-only | IDEA/SPEC/PLAN merged, `docs/harper/EXTEND_*.md` |
| `/finalize` | Bring the promoted solution to running and configured (verified in the sandbox, REQ tests not run again) | `docs/harper/FINALIZE_REPORT.md`, `SOLUTION_EVAL.md`, `scripts/setup_local` / `start_solution_local` |

`/kit → /eval → /gate` is an iterative control loop per REQ, not a one-shot generation step.
Candidates live under `runs/kit/<REQ>/` and are promoted into canonical source roots only after a gate.

### Governance principles

- **Canonical artifacts win.** Methodology companions, skills and agent output are advisory.
- **Executors are interchangeable; contracts are not.** Cloud and local execution share the same
  phase contract and are normalized by the orchestrator.
- **Agents cannot promote.** Local agents write only to the roots allowed by the phase contract and
  never run Git or promotion.
- **The gate is deterministic.** Pass/fail comes from executed checks, not from a model's judgment.
- **The developer is the orchestrator.** No phase advances until its output is reviewed.

### Two agent operating models

- **Developer → CLike → agent.** The developer runs a phase; the orchestrator builds an execution
  package; the extension runs Claude Code, GPT Codex or OpenCode locally; results are normalized and continue
  through eval and gate. Free Q&A and Coding chat modes can run the same way.
- **Agent → CLike.** An external agent operates CLike through MCP, dispatching the same commands a
  developer would type, so it inherits the same governance.

Details: [docs/agent-operating-model.md](docs/agent-operating-model.md).

---

## Architecture

```text
                      trust boundary: loopback only · service token on every call
┌───────────────────────────┐      ┌───────────────────────────────┐      ┌───────────────────────────┐
│ VS CODE EXTENSION         │token │ ORCHESTRATOR (FastAPI)        │token │ MODEL GATEWAY (FastAPI)   │
│ the only workspace writer │─────▶│ Harper domain                 │─────▶│ provider abstraction      │ ──▶ cloud providers
│ • chat UI, slash commands │      │ • phase contracts & packages  │      │ • OpenAI / Anthropic      │
│ • confined file writes    │◀─────│ • execution policy            │◀─────│ • any OpenAI-compatible   │
│ • Git (non-destructive)   │      │ • gate & acceptance integrity │      │   server (hosted / local) │
│ • local agent actuator    │      │ • RAG API · document store    │      │ • embeddings, telemetry   │
│ • operational MCP (opt.)  │      │ • MCP server                  │      │                           │
└───────────────────────────┘      └───────────────────────────────┘      └───────────────────────────┘
              │                          │ evalnet               │
              ▼                          ▼                       ▼
┌───────────────────────────┐      ┌─────────────────────────┐  ┌──────────────┐
│ LOCAL CODING AGENTS       │      │ EVAL SANDBOX            │  │ Qdrant       │
│ Claude Code · GPT Codex · │      │ runs LTC checks;        │  │ semantic     │
│ OpenCode; own CLI session │      │ no secrets, non-root,   │  │ search       │
│ write roots from contract │      │ read-only, isolated net │  │ (optional)   │
└───────────────────────────┘      └─────────────────────────┘  └──────────────┘

optional, outside the stack: a local open-weight model on 127.0.0.1:8100 (docs/local-model.md),
reached by the gateway as a catalog entry and by OpenCode as one of its models
```

| Component | Path | Responsibility |
|---|---|---|
| VS Code extension | [`extensions/vscode/`](extensions/vscode) | UI, workspace access, confined writes, local agent execution (one registry of the agents), Git, RAG collection; the chat's handlers in `ext-chat-*.js` modules |
| Orchestrator | [`orchestrator/`](orchestrator) | Harper phase semantics and definitions (`phases/`), typed phase contract, cloud prompt composition, local-agent packages, eval/gate, RAG and the document store (SQLite; Qdrant optional), MCP |
| Gateway | [`gateway/`](gateway) | Model catalog and routing, provider calls (any OpenAI-compatible server included), RAG material and output extraction/validation for Harper runs, embeddings, telemetry |
| Configuration | [`configs/`](configs) | Model catalog (`models.yaml`: cloud, OpenAI-compatible and local entries, sampling), routing profiles |
| Runtime | [`docker/`](docker) | Local stack (Podman or Docker Compose) |
| Scripts | [`scripts/`](scripts) | Local open-weight model (`local-model.sh`, `local-model.ps1`), unattended `/autopilot` |

Further reading: [architecture](docs/architecture.md) · [Harper workflow](docs/harper-workflow.md) ·
[artifacts](docs/artifacts.md) · [context sources](docs/context-sources.md) · [RAG](docs/rag.md) · [Git and promotion](docs/git-and-promotion.md).

---

## Security model

CLike executes model-generated code and drives agents that write files, so security is part of the design:

- **Authenticated, loopback-only services.** Every endpoint except `/health` requires a service
  token; services fail closed without one, accept only loopback/service `Host` headers and expose
  no CORS.
- **Confinement.** Paths from models, agents or requests are confined to their roots (workspace,
  run directory, telemetry); the extension is the only component that writes the workspace.
- **Trusted, isolated evaluation.** The gate executes the profile stored in the workspace, never one
  supplied by the caller, in a sandbox without credentials or access to the other services; the
  acceptance surface is locked before evaluation and tampering blocks the gate; overrides are audited.
  A repair may fix a check's command or a CI script but never make it prove less, a test-runner hook
  added after the lock blocks the gate, and the results the judge keeps between runs are sealed.
- **Agents under CLike's rules.** Only the agent flags CLike knows are used (a wider permission only from
  the developer's settings); the worktree is compared before and after every agent run, and a write to a
  path that runs code later (git hooks, CI workflows, agent settings, MCP server lists…) fails the run.
- **Keys and source go only where the catalog says.** An OpenAI-compatible endpoint comes only from the
  catalog, its key from a named variable, over `https` unless local; `routing.never_send_source_to_cloud`
  refuses a cloud model for phases, chat and embeddings (`409 source_stays_local`) instead of falling back.
- **Least privilege at runtime.** Services run as a non-root user; the CLike repository is mounted
  read-only.
- **Non-destructive Git.** Only the files of a phase are committed; no branch is rewritten; commit,
  push, merge and PR automation are opt-in.

See [SECURITY.md](SECURITY.md) for the threat model, current limitations and how to report a vulnerability.

---

## Install

Requirements: VS Code 1.85+, Podman 5 with `podman-compose` (or Docker Compose v2) and a container
VM with at least 4 GB, provider API keys for cloud models, optionally the Claude Code, GPT Codex or OpenCode CLI
and a [local open-weight model](docs/local-model.md).

```bash
cp .env.example .env                      # provider keys + CLIKE_API_TOKEN=$(openssl rand -hex 32)
cp docker/.env.example docker/.env        # CLIKE_PROJECTS_DIR = host folder containing your projects
cd docker && podman-compose up -d --build # services on 127.0.0.1, wait until (healthy)
code --install-extension ../extensions/vscode/clike-1.11.0.vsix
```

In VS Code: **CLike: Set Service Token** (the `CLIKE_API_TOKEN` value). Full guide, local agents
and the MCP setup for Claude Code / GPT Codex: **[docs/INSTALL.md](docs/INSTALL.md)**.

## Get started

Open a project under `CLIKE_PROJECTS_DIR`, run **CLike: Chat (Q&A / Harper / Coding)**, Harper mode:

```text
/init → /idea → /spec → /plan → ( /kit REQ-xxx → /eval REQ-xxx --fix → /gate REQ-xxx )* → /finalize

next release:  /idea --extend → ( /kit → /eval --fix → /gate )* for the new REQs → /finalize

existing project (not built with CLike):  /init → /adopt → /idea --extend → …
```

**[Bringing an existing project into CLike →](docs/adopt.md)** — every step, from `/init` in place
to `/adopt` and the first `/idea --extend`; the team keeps its layout, commands and process.

`/autopilot` runs the `( /kit → /eval --fix → /gate )*` part unattended — from the chat, MCP or
`scripts/clike-autopilot.sh` — parks a REQ that needs you and resumes where it was after an
interruption ([commands](docs/commands.md#autopilot)).

![/autopilot](docs/images/autopilot.svg)

With execution = agent the chat is a continuing conversation with Claude Code, GPT Codex or OpenCode
(`/agent-model`, `/agent-session`), and Claude Code / GPT Codex can drive CLike through MCP.
Walkthrough, options and troubleshooting: **[docs/GET_STARTED.md](docs/GET_STARTED.md)**.

### Telemetry

Every phase run (cloud or local agent) is recorded per project: model, tokens (cached ones
included), duration and cost. Open **http://127.0.0.1:8000/v1/metrics/harper/ui** and log in with
`CLIKE_API_TOKEN`. Local-agent cost is the API-equivalent cost. Details:
[telemetry portal](docs/CLike_Harper_Telemetry_Portal.md).

---

## Extensibility

- **Capabilities** — project-local skills, packs and design profiles (`.clike/`) that PLAN selects
  per REQ and KIT/EVAL/GATE enforce. → [docs/CAPABILITIES.md](docs/CAPABILITIES.md)
- **Methodology profiles** — optional, advisory enrichment of phases, e.g. a profile compatible with
  BMad Method (analyst, PM, UX, architect, developer, QA, tech-writer roles), without a runtime
  dependency and without overriding Harper governance. → [docs/integrations/bmad](docs/integrations/bmad/README.md)
- **MCP** — a read-only informational server in the orchestrator and an opt-in operational server in
  the extension, both token-protected. → [docs/mcp.md](docs/mcp.md)
- **Models** — declarative catalog and routing in `configs/models.yaml`: any OpenAI-compatible server,
  hosted or local, is a catalog entry, not code. → [setup and runtime](docs/setup-and-runtime.md),
  [local model](docs/local-model.md)

---

## Engineering practice

| Practice | How |
|---|---|
| Reproducible builds | Python 3.12, per-service `pyproject.toml` + `uv.lock`; `npm ci` with lockfile |
| Behavioural safety net | Golden snapshots of the phase boundary (orchestrator → gateway → provider); a golden trace of the chat (every message type against a stand-in VS Code API) |
| Refactoring nets | Extension activation and command registration, module import contract, surface snapshot, chat-handler context contract; one registry of the local agents checked against settings, orchestrator and scripts |
| Security regression suites | Authentication, confinement, Git safety (tests on real repositories) |
| Static analysis | ESLint with a frozen baseline: existing debt can only shrink |
| Repository hygiene | Pre-commit and CI check: no telemetry, secrets or private notes in the public repo |
| Continuous integration | GitHub Actions: hygiene, orchestrator, gateway, extension (Linux, Windows) |

Developer guide: [docs/development.md](docs/development.md).

---

## Research context

CLike combines three lines of work and investigates how to make them governable in practice:

- **Harper-style iterative generation** — idea → spec → plan → kit in short, verifiable loops
  ([Harper Reed — LLM codegen workflow](https://harper.blog/posts/)).
- **Vibe coding** — intent- and outcome-level development with cognitive offloading to AI
  ([Gartner](https://www.gartner.com/document-reader/document/6494971?ref=pubsite)).
- **AI-native software engineering** — agentic workflows with human-in-the-loop governance, grounding
  and automated validation ([Gartner](https://www.gartner.com/document-reader/document/6076795?ref=pubsite)).

Open research questions the project works on:

1. How to keep acceptance criteria **independent** from the implementation produced by the same agent.
2. How to bound **autonomous KIT ⇄ EVAL repair loops** (iterations, cost, escalation) without losing control.
3. How to make the same governed lifecycle usable **from inside native coding agents** (skills, MCP, CI gates).
4. How to measure delivery outcomes (lead time, first-pass gate rate, cost per requirement) rather than code volume.

## Roadmap

| Horizon | Focus |
|---|---|
| **M2** | Gate in an isolated sandbox, acceptance lock with tamper detection and audited overrides (done); provider and functional fixes |
| **M3** | Typed, versioned phase contract; one definition per phase rendered for cloud and agents |
| **Done since** | Autonomous KIT ⇄ EVAL loops (`/autopilot`) · taking over projects not built with CLike (`/adopt`) · open-weight models and a third local agent · Harper driven by agents through MCP |
| **Next** | Native agent chat with streaming, inline approvals and runtime policy enforcement · Harper as a CI gate and from a command line · parallel REQs on Git worktrees · traceability and delivery metrics |

---

## Documentation

| Topic | Document |
|---|---|
| Overview and reading order | [CLike at a glance](docs/clike-at-a-glance.md), [docs/README.md](docs/README.md) |
| The chat UI (cockpit, run card) | [docs/chat-ui.md](docs/chat-ui.md) |
| Getting operational | [Bringing an existing project into CLike](docs/adopt.md), [HOWTO](docs/HOWTO.md), [Harper run walkthrough](docs/Clike%20HARPER%20RUN.md), [project via MCP](docs/howto-mcp-project.md), [/init → /finalize with BMAD from Claude Code](docs/howto-mcp-bmad-claude.md) |
| Concepts | [architecture](docs/architecture.md), [Harper workflow](docs/harper-workflow.md), [agent operating model](docs/agent-operating-model.md), [artifacts](docs/artifacts.md), [quality and granularity](docs/quality-and-granularity.md), [estimating with CLike](docs/estimation-example.md) |
| Reference | [commands](docs/commands.md), [API](docs/api-reference.md), [MCP](docs/mcp.md), [capabilities](docs/CAPABILITIES.md) |
| Execution | [local agents](docs/local-agents.md), [local open-weight model](docs/local-model.md), [eval and repairs](docs/auto-eval.md), [RAG](docs/rag.md) |
| Operations | [setup and runtime](docs/setup-and-runtime.md), [Git and promotion](docs/git-and-promotion.md), [telemetry portal](docs/CLike_Harper_Telemetry_Portal.md) |
| Development | [developer guide](docs/development.md), [CHANGELOG](CHANGELOG.md), [SECURITY](SECURITY.md) |
| Community | [CONTRIBUTING](CONTRIBUTING.md), [Code of Conduct](CODE_OF_CONDUCT.md), [SUPPORT](SUPPORT.md), [Discussions](https://github.com/authenticfake/clike/discussions) |

## Contributing

Issues, ideas and pull requests are welcome: start from [CONTRIBUTING.md](CONTRIBUTING.md).
Questions go to [Discussions](https://github.com/authenticfake/clike/discussions), security
problems are reported privately as described in [SECURITY.md](SECURITY.md).

## License

Apache License 2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE).

---

**CLike on, code on.**

<sub>BMad™ and BMad Method™ are trademarks of BMad Code, LLC; CLike is not affiliated with or endorsed by BMad Code, LLC.</sub>
