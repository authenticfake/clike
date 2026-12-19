# CLike VS Code Extension

![CLike logo](https://raw.githubusercontent.com/authenticfake/clike/main/extensions/vscode/images/clike_64x64.png)

**[CLike at a glance](https://github.com/authenticfake/clike/blob/main/docs/clike-at-a-glance.md)** — what CLike does, area by area.

> AI-native software engineering assistant for day-to-day coding and Harper-style solutioning inside VS Code.
> Works with the **CLike Orchestrator** and **CLike Gateway** across multiple providers and model families.

>**CLike** is not just an agent that writes code; it is an AI-native platform that orchestrates verifiable capabilities across specs, plans, code, tests, reviews, and release gates.

**Clike** is 
- Harper-governed
- RAG-grounded
- Eval-driven
- Human-in-the-loop
- Multi-model / agent-agnostic
- Cloud + local agent compatible


> Install and first steps: [docs/INSTALL.md](https://github.com/authenticfake/clike/blob/main/docs/INSTALL.md) · [docs/GET_STARTED.md](https://github.com/authenticfake/clike/blob/main/docs/GET_STARTED.md)

## What the extension does today

The extension currently supports three main interactive modes inside the chat panel:

- **Free** — general Q&A and contextual assistance (cloud or local agent).
- **Coding** — code generation and patch-oriented workflows with files, diffs, and apply flows (cloud or local agent).
- **Harper** — structured solutioning workflow built around:
  - `IDEA`
  - `SPEC`
  - `PLAN`
  - `KIT`
  - `EVAL`
  - `GATE`
  - `FINALIZE`

It is designed to work with every model of the Gateway's catalog:

- the cloud providers' models
- any server that speaks the OpenAI chat API — a hosted open-weight API, a model router, a local
  inference server — added as a catalog entry, not code
- a [local open-weight model](https://github.com/authenticfake/clike/blob/main/docs/local-model.md) on your machine
- three local agents: Claude Code, GPT Codex and OpenCode

The extension is **provider-aware**, **model-aware**, and keeps a persistent chat timeline per model/history scope.

---

## Current highlights

### Chat modes

- **Free**
  - general questions
  - architecture discussion
  - lightweight contextual assistance

- **Coding**
  - generation results rendered in:
    - **Text**
    - **Diffs**
    - **Files**
  - hardened apply flow
  - explicit file writing / patch review workflow

- **Harper**
  - workspace-oriented delivery flow
  - document-driven generation
  - REQ-based implementation flow
  - integration with SPEC / PLAN / plan.json / KIT candidates

### Execution: cloud or local agent

Every chat mode can run via the cloud or via a local agent (Claude Code, GPT Codex
or OpenCode), selected with the **Execution** preference in the chat header.
There are three canonical modes:

- **`cloud only`** — never use a local agent; always route to the Gateway/cloud.
- **`prefer agent`** — try a valid, available local agent first, then fall back to
  cloud if no local executor can run the request.
- **`agent only`** — use only an available local agent; **never** fall back to
  cloud (a clear, deterministic error is shown if none is available).

The default is **`agent only`**. Legacy values are normalized automatically at
runtime, so older persisted settings keep working: `auto → cloud_only`,
`hybrid → prefer_local_agent`, `prefer_claude_code → prefer_local_agent`,
`claude_code_only → local_agent_only`.

- Local-agent execution covers **all Harper phases** (`/idea`, `/spec`, `/plan`,
  `/kit`, `/eval`, `/finalize`, `/extend`) as well as the standalone
  **Free (Q&A)** and **Coding** modes.
- An installed **Claude Code** CLI is treated as a first-class local executor by
  default (`clike.claudeCode.enabled` defaults to `true`); set it to `false` to
  disable Claude locally. GPT Codex stays available when its CLI is installed, and
  OpenCode when `opencode` is on the PATH (`clike.opencode.enabled`). CLike reads the
  login shell's PATH at start-up, so an agent the terminal finds is found however VS
  Code was started.
- **Model selection per agent.** On every local run CLike pins the model via the
  CLI `--model` flag, using `clike.claudeCode.model` (default `opus`) and
  `clike.localAgent.codex.model` (default `gpt-5.5`). For Claude, tier
  aliases like `opus`/`sonnet` always resolve to the latest model of that tier;
  leave a setting empty to use the CLI's own default. Codex exposes no
  model-list command, so set the exact model id your Codex login supports.
  OpenCode uses `clike.opencode.model`, a `provider/model` as `opencode models`
  lists them; CLike's local catalog models appear there as `clike/<catalog name>`
  (CLike passes them to OpenCode each time it starts it: nothing to write in
  OpenCode's own files). A model OpenCode does not list stops the run before it
  starts, naming the closest one.
- **Model actually used is captured.** Claude is invoked with
  `--output-format json`, so CLike reads back the real model from the result
  envelope (also reflecting any fallback model); for GPT Codex the used model is the
  one pinned via `--model`; for OpenCode the model, tokens and cost are read from
  its run. The model is logged to the **Clike** output channel (`model_used=…`),
  shown in the live bubble badge (e.g. `agent-claude · <model>`), and persisted
  alongside the message.
- **Answers in your language.** Every model and agent answers in the language of
  your latest message, whatever the language of the instructions, the context or
  earlier turns.
- In **Free**, the local agent answers read-only; a short execution synthesis
  appears in the **Text** panel and the answer is persisted in the per-model
  history (like the cloud path), so it survives reload.
- In **Coding**, the local agent writes the generated files under
  `generated/<id>/` in the workspace root; the bubble shows the agent badge plus
  the file list, and the files are clickable in the **Files** tab.
- OpenCode answers Free and Coding too, one session per mode, with the mode's
  governance as its permissions: Free reads only; Coding writes only under the
  output root, runs no command and fetches nothing.
- When the chosen agent cannot answer, the chat says which one answers instead;
  when none can, it names each agent with its reason (turned off, not found).
- **Agents run under CLike's rules.** Only the agent flags CLike knows are used (a
  wider permission only from your settings), and the worktree is compared before
  and after every agent run of a Harper phase: a write to a path that runs code
  later (git hooks, CI workflows, agent settings, MCP server lists…) fails the run;
  other files outside the phase are listed and never committed by CLike.
- Local agents authenticate through their own CLI session — **no cloud API key is
  required or forwarded**.
- Provider availability is computed at the Gateway from configured API keys: when
  no cloud key is set, the cloud Execution options are disabled and the model list
  hides cloud models; selecting a model whose provider key is missing surfaces a
  clear message in the **Text** panel.
- Keeping source code local is the catalog's `routing.never_send_source_to_cloud`,
  enforced by the Gateway: a cloud model is refused (`409 source_stays_local`) for
  Harper phases, chat and embeddings, and nothing is sent.

### Multi-model / multi-provider chat

The chat header supports:

- **mode selection**
- **model selection**
- **history scope selection**
  - current model only
  - all models

The extension preserves model selection better than older revisions and avoids unnecessary resets when reopening chat.

### Bubble timeline

The chat keeps a persistent bubble timeline with:

- user messages
- assistant messages
- system messages
- timestamps

### RAG support

The extension supports manual RAG flows:

- explicit indexing
- explicit search
- attaching RAG hits to the current conversation

### Attachments

The chat supports:

- inline attachments
- RAG attachments

These are used across Free / Coding / Harper flows.

### Layouts

`clike.chat.theme` (also the **Layout** selector in the chat):

- `cockpit` (default): chat on the left, the project on the right (mode and execution, agent and
  model, methodology, release and phases, REQs, next action, last eval), a run card for the
  command in flight
- `classic`, `pro`, `studio`, `paper`: the same features in a single column (agent and its model in the
  toolbar)

What each area shows and the settings that change the UI: [docs/chat-ui.md](https://github.com/authenticfake/clike/blob/main/docs/chat-ui.md).

---

## Quick start

### 1. Backend

Start the CLike stack (see the [main README](https://github.com/authenticfake/clike/blob/main/README.md#install)). The services listen on
loopback and require a service token:

- **Orchestrator**: `http://localhost:8080`
- **Gateway**: `http://localhost:8000`

### 2. Extension

Install the packaged extension:

```bash
./build_ext_vs.sh        # npm ci, lint, tests, vsce package, install
```

Open windows keep the version they loaded: reload them ("Developer: Reload Window"). A window still
running the previous version says so at its next run, with a Reload Window button.

or develop it:

```bash
npm ci
npm run check            # ESLint + node:test
```

then press **F5** to launch an Extension Development Host.

### 3. Service token

Run **CLike: Set Service Token** and paste the `CLIKE_API_TOKEN` of the stack (stored in VS Code
SecretStorage, sent only to the configured orchestrator/gateway URLs). Then run
**CLike: Chat (Q&A / Harper / Coding)**.

### Defaults worth knowing

- Git automation (auto-commit, push, merge-on-gate, PRs) is **off**; enable it explicitly in the
  `clike.git.*` settings. When on, only the files of each phase are committed.
- The extension's operational MCP server is **off**; when enabled it is token-protected
  (*CLike: Copy Extension MCP Token*).
- Untrusted workspaces are not supported; security-relevant settings are machine-scoped.

### 4. Use the chat header

Select:

- mode
- model
- history scope

Then start working in Free, Coding, or Harper mode.

---

## Slash commands

Type commands directly in the chat input.

### General

- **`/help`** — shows the quick help overlay
- **`/status`** — mode, execution, agent and its model, cloud model, history scope
- **`/where`** — shows current workspace / doc-root path
- **`/switch <name|path>`** — opens another project: a path, or the name of a folder beside this one
  (VS Code reloads the window on it)
- **`/agent-default claude|codex|opencode|auto`** — the local agent CLike prefers; says when the agent
  is not installed, with the command that installs it, and when Execution is cloud (the agent answers only
  with Execution on agent)
- **`/agent-model [claude|codex|opencode] [model]`** — show or set the local agent's model;
  `/agent-model list` lists the models you can set

### Harper workspace

- **`/init <name> [--path <abs>] [--force]`**
  - initializes a Harper project/workspace scaffold
  - creates core Harper files and support structure

- **`/adopt [--area <name>] [--dry-run]`**
  - brings an existing project into CLike: survey, baseline, project memory, then Harper documents
    and adopted REQs ([adopt](https://github.com/authenticfake/clike/blob/main/docs/adopt.md))

- **`/idea`**
  - formalizes or updates `IDEA.md`

- **`/idea --extend [--from attachment] [--release vN] [--dry-run]`**
  - the next release of a delivered project: new requirements in `docs/inputs/vN/` (background in
    `docs/reference/vN/`), plus any file you attach; with `docs/inputs/vN/` empty an attachment is
    required. Merged into IDEA, SPEC and TECH_CONSTRAINTS
  - PLAN delta: new REQs typed `ADDED` / `MODIFIED` (amends, supersedes) / `REMOVED` (retires);
    delivered REQs read-only; EXTEND report with CLike's verification; baseline tagged `harper/v<N-1>`
  - `--methodology bmad --agent analyst|pm|architect|ux` (default `pm`) guides the cascade
  - then `/kit`, `/eval --fix`, `/gate` for the new REQs and `/finalize`

- **`/spec [file|text]`**
  - generates or updates `SPEC.md` from IDEA/context

- **`/plan [spec_path]`**
  - generates or updates:
    - `PLAN.md`
    - `plan.json`
    - lane guides

### KIT flow

The extension currently supports a **base KIT run by default**, plus optional explicit follow-up phases.

- **`/kit`**
  - runs KIT on the next eligible REQ

- **`/kit REQ-001`**
  - runs base KIT for the selected REQ

- **Deprecated follow-up phases** (kept for compatibility, cloud execution only: a local agent runs base `/kit`
  only; `/eval REQ --fix` and `/gate` cover them):

- **`/kit REQ-001 --integrity`**
  - runs `integrity_eval`

- **`/kit REQ-001 --hardener`**
  - runs `promotion_hardener`

- **`/kit REQ-001 --promotion-eval`**
  - runs `promotion_eval`

- **`/kit REQ-001 --phases=kit,integrity_eval,promotion_hardener,promotion_eval`**
  - runs an explicit chained multi-phase KIT pipeline

### Eval / Gate

- **`/eval <REQ-ID>`**
  - evaluates the current KIT output for that REQ (plus, by default, the acceptance checks of the
    promoted REQs: `clike.eval.regression`)

- **`/eval <REQ-ID> --fix ["hint"]`**
  - auto-eval: on failure, asks for a KIT repair from the real failures and re-evaluates, up to
    `clike.autoEval.maxCycles` (default 2); tests stay locked. Re-run to continue. Set
    `clike.autoEval.afterKit` to run it after every `/kit`. See `docs/auto-eval.md`

- **`/eval <REQ-ID> --accept "reason"`**
  - accepts a deliberate edit of the REQ's locked tests or `ci/`, or a test-runner hook you added
    after the lock (`hook_added`); audited

- **`/eval <REQ-ID> --supersede REQ-x#<check | path::test> "reason"`**
  - declares a check or test of a delivered REQ this REQ changes on purpose (audited), then evaluates

- **`/gate <REQ-ID>`**
  - runs gate checks and promotion logic for that REQ

- **`/gate <REQ-ID> --fix ["hint"]`**
  - auto-gate: on a failing gate, the same KIT repair as `/eval --fix` (tests locked, same cycle
    limits), then a full gate again. The hint is optional: CLike adds its own diagnosis (failures
    that passed in earlier runs are flagged as nondeterministic) and writes what each repair
    received in `runs/<eval|gate>/<REQ>/repair_<REQ>_<ts>.md`. See `docs/auto-eval.md`

- **`/tools [search <text> | add <tool[@version]>… | remove <tool>…]`**
  - native tools of the eval sandbox (kcat, mysqldump, aws, kubectl, terraform, jdk@17…): CLike installs what an eval needs on its own, after asking (`clike.evalTools.install`). `/tools` lists the catalog
    and what is installed (with versions), `search` finds an entry by name or program, `add`
    installs and approves for this project (`.clike/eval-tools.yaml`), `update [tool…]` rebuilds
    them at the latest versions and shows what changed (versions are otherwise locked; reminder
    after 30 days), `remove` withdraws the approval. A library of your language (psycopg, ojdbc…)
    goes in the project manifest instead.
    See `docs/auto-eval.md`

- **`/autopilot [N] [--executor cloud|claude|codex|opencode] [--methodology bmad] | stop | status`**
  - the REQs of the plan unattended: `/kit` → `/eval --fix` → `/gate` each; a REQ that needs you is
    parked with its reason, and an interrupted run resumes where it was

### Finalization

- **`/finalize`**
  - brings the promoted solution to running and configured: CLike installs, builds, configures,
    starts and smoke-checks it in the sandbox (the REQ tests are not run again: the gates did) and
    repairs it until it passes
  - writes `docs/harper/FINALIZE_REPORT.md` (how to start and see it, configuration, missing
    information, what changed and why), a `README.md` marked as a CLike project (badges and a
    *Made with CLike* section linked to the CLike repository) and `scripts/setup_local` /
    `start_solution_local`; then
    offers to configure and start it on your machine (Docker, Podman or native; a host port already
    taken is replaced by a free one in the local configuration)

### RAG

- **`/rag <query>`**
  - searches in RAG and shows top results

- **`/rag +<N>`**
  - attaches result `N` from the last RAG search

- **`/rag list`**
  - shows current attached files / RAG references

- **`/rag clear`**
  - clears current attachments

- **`/ragIndex [glob]`**
  - manually indexes content into RAG
  - examples:
    - `/ragIndex docs/**/*.md`
    - `/ragIndex **/*`

- **`/ragSearch <query>`**
  - searches the RAG directly and returns top results

- **CLike: Memory** (🧠 Memory in the chat)
  - a separate panel to query the project memory and the CLike guide in natural language, in any language, and list what each holds ([docs/rag.md](https://github.com/authenticfake/clike/blob/main/docs/rag.md#memory-panel))

---

## Current Harper behavior

### `/init`

The workspace initializer creates the Harper scaffold and support files such as:

- `README.md`
- `.clike/`
- `.github/`
- `docs/harper/`
- `runs/`

### `/plan`

The plan flow is expected to produce promotion-grade planning artifacts, including:

- `docs/harper/PLAN.md`
- `docs/harper/plan.json`
- lane guides under `docs/harper/lane-guides/`

### `/kit`

The extension supports REQ-based KIT execution and explicit KIT follow-up phases.

At the UX level, the current direction is:

- **base KIT first**
- additional phases only when explicitly requested

This keeps the extension compatible with more selective and cost-aware workflows.

---

## Command Palette commands

The extension currently contributes these key VS Code commands.

### Chat / core

- **CLike: Chat (Q&A / Harper / Coding)**
- **CLike: Clear Chat Session (current model)**
- **CLike: Chat Session File (current model)**
- **Clike: Ping Service**
- **Clike: Check Services**
- **Clike: List Models (via Gateway)**

### Coding / patching

- **Clike: Code Action…**
- **Clike: Add Docstring (AI via Orchestrator)**
- **Clike: Refactor (AI via Orchestrator)**
- **Clike: Generate Tests (AI via Orchestrator)**
- **Clike: Fix Errors (AI via Orchestrator)**
- **Clike: Apply Unified Diff (Hardened)**
- **Clike: Apply Unified Diff**
- **Clike: Apply New Content**
- **Clike: Apply Last Patch**

### RAG

- **Clike: RAG Reindex (via Orchestrator)**
- **Clike: RAG Search (via Orchestrator)**

### Git / promotion

- **Clike: Git Create Branch**
- **Clike: Git Commit Patch**
- **Clike: Git Open PR**
- **Clike: Git Smart PR**
- **CLike: Promote source code**
- **CLike: Quick Promote source code**

### Harper / project

- **CLike: Harper Init…**
- **CLike: Memory (project RAG and CLike guide)**
- **CLike: Sync agent skills**
- **CLike: Publish release (tag vN and GitHub Release of the last /finalize)**

### Service authentication

- **CLike: Set Service Token**
- **CLike: Clear Service Token**
- **CLike: Copy Extension MCP Token**

---

## UI guide

### Header

The chat header contains:

- mode selector
- cloud model selector (dimmed when Execution is agent only: not used)
- execution selector (cloud only, prefer agent, agent only)
- agent selector and agent model selector (the models the chosen agent's CLI accepts; for `auto`, those of
  the agent it picks)
- history scope selector

In the cockpit layout they are in the side panel; in the other layouts in the toolbar.

### Prompt area

The prompt area supports:

- slash commands
- attachments
- help overlay
- Harper/Coding/Free workflows

### Panels / tabs

Generation output is rendered through tabs:

- **Text**
- **Diffs**
- **Files**

### Bubble timeline

The timeline keeps contextual continuity for each chat context and supports timestamped interaction traces.

---

## Settings

Current configuration keys exposed by the extension include:

### Chat / UI

- `clike.chat.theme`
  - values:
    - `cockpit` (default)
    - `classic`
    - `pro`
    - `studio`
    - `paper`
- `clike.chat.maxInMemoryMessages` — default `50`
- `clike.chat.persistDir` — default `.clike/sessions`
- `clike.chat.autoWriteGeneratedFiles` — default `true`
- `clike.agentChat.approvals` — default `auto` (no prompts; writes outside `generated/` reported after the run);
  `ask` asks before each edit or command. In the Harper phases with Claude Code, the writes a permission rule
  sends to a person (an organisation's policy on scripts, Dockerfile, lockfiles): `auto` allows them inside the
  phase's roots, `ask` asks

### Execution / local agent

- `clike.execution.defaultPreference`
  - values: `cloud_only`, `prefer_local_agent`, `local_agent_only`
  - default: `local_agent_only` (legacy `auto`/`hybrid` are normalized at runtime)
- `clike.localAgent.enabled`
- `clike.localAgent.preferredExecutor` — `auto` | `claude_code` | `gpt_codex` | `opencode` (default `gpt_codex`)
- `clike.localAgent.timeoutMinutes` — default `30`; for agents without their own time limit
- `clike.localAgent.resumeRepairs` — default `true`; a repair resumes the agent session that wrote the KIT
- `clike.localAgent.allowEval` — default `true`; the agent's eval pre-pass before CLike's eval
- `clike.agentSkills.autoSync` — default `true`; install the project's CLike skills as the agent's native skills before a phase
- `clike.claudeCode.enabled` — default `true`; treat an installed Claude CLI as a local executor
- `clike.claudeCode.command` — default `claude`
- `clike.claudeCode.effort`, `clike.claudeCode.permissionMode`, `clike.claudeCode.timeoutMinutes`
- `clike.claudeCode.model` — default `opus`; model pinned on every Claude run (`--model`), chat and Harper phases. Tier aliases (`opus`/`sonnet`) always use the latest of that tier; empty = CLI default. Change it from the chat with `/agent-model claude <model>`
- `clike.localAgent.codex.enabled`
- `clike.localAgent.codex.command` — default `codex`
- `clike.localAgent.codex.model` — default `gpt-5.5`; model pinned on every GPT Codex run (`--model`). Set the exact id your Codex login supports; empty = CLI default
- `clike.localAgent.codex.reasoningEffort` (default `high`), `clike.localAgent.codex.sandboxMode` (default `auto`; an explicit value wins over the orchestrator's package), `clike.localAgent.codex.timeoutMinutes`
- `clike.opencode.enabled` — default `true`; use OpenCode when `opencode` is on the PATH
- `clike.opencode.command` — default `opencode`
- `clike.opencode.model` — `provider/model`, as `opencode models` lists them (CLike's local catalog models as `clike/<catalog name>`); empty = its default. Change it from the chat with `/agent-model opencode <provider/model>`
- `clike.opencode.variant` — reasoning variant of the model on Harper phases (`--variant`): any variant name the model offers, as one word; empty = provider default
- `clike.opencode.timeoutMinutes` — unset = `clike.localAgent.timeoutMinutes`

### Eval / gate / auto-eval

- `clike.eval.regression` — default `true`; `/eval` and `/gate` also re-run the acceptance checks of the promoted REQs
- `clike.gate.strictWarnings` — default `false`; warnings (failed non-blocking checks) block the gate
- `clike.autoEval.maxCycles` — default `2`; repair cycles of `/eval REQ --fix` and `/gate REQ --fix`
- `clike.autoEval.extraCyclesOnProgress` — default `3`; extra cycles while every cycle reduces the failing checks
- `clike.autoEval.afterKit` — default `false`; run the auto-eval after every successful `/kit`
- `clike.kit.agentEvalChecks` (default `6`), `clike.autoEval.agentEvalChecks` (default `8`) — how many times a local agent may run its checks in the eval sandbox during a KIT or a repair
- `clike.gate.autoPromote` — default `merge`; how `/gate` promotes a passing REQ (`/gate --ask` or `--no-promote` for one run)
- `clike.finalize.verify` (default `true`), `clike.finalize.verifyMaxCycles` (default `3`) — the `/finalize` verification in the sandbox and its repair cycles
- `clike.finalize.localCheck` — `ask` (default) | `always` | `off`; the local check after `/finalize`, a machine setting a workspace cannot change; the script runs without your credentials and its time-out (`clike.finalize.localCheckTimeoutMinutes`, default `30`) stops everything it started
- `clike.autopilot.quotaWaitMinutes` (default `30`), `clike.autopilot.quotaRetries` (default `8`), `clike.autopilot.resumeOnStartup` (default `true`)
- `clike.plan.capacityProfile` — default `C2`; the unit of work `/plan` sizes REQs on
- `clike.evalTools.install` — default `ask`; native tools an eval needs (`environment.tools`,
  programs the code runs, a check that stopped on a missing program): `ask` before installing,
  `always` from the catalog without asking, `never`. Tools in `.clike/eval-tools.yaml` install
  without asking
- `clike.kit.acceptanceFirst` — default `false`; `/kit` first writes and locks the acceptance tests (from SPEC/PLAN), then the code against them

### Backend endpoints

- `clike.orchestratorUrl`
- `clike.gatewayUrl`
- `clike.stackDir` — the stack's docker folder (empty: the stack says where it runs from)
- `clike.mcp.extensionServerEnabled` (default `false`), `clike.mcp.extensionServerHost`, `clike.mcp.extensionServerPort` — the extension's operational MCP server

### Optimization / behavior

- `clike.optimizeFor`
  - values:
    - `latency`
    - `cost`
    - `capability`

- `clike.harperTimeout`

### Apply behavior

- `clike.apply.backup`
- `clike.apply.requireCleanGit`
- `clike.apply.dryRunPreview`

### Git integration

- `clike.git.autoCommit`
- `clike.git.gitMergeOnGate`
- `clike.git.gitDeleteBranchOnMerge`
- `clike.git.gitReturnToFeatureAfterMerge`
- `clike.git.remoteUrl`
- `clike.git.commitMessage`
- `clike.git.openPR`
- `clike.git.remote`
- `clike.git.defaultBranch`
- `clike.git.conventionalCommits`
- `clike.git.pushRebase`
- `clike.git.branchPrefix`
- `clike.git.tagPrefix`
- `clike.git.prPerReqDraft.enabled`
- `clike.git.prPerReqDraft.useGhCli`
- `clike.git.prBodyPath`

### Routes

- `clike.routes`
  - contains orchestrator and gateway route mapping overrides

---

## Typical flows

### Free mode

- ask questions
- attach small files inline
- use RAG for larger context

### Coding mode

- ask for code / patches
- review output in Text / Diffs / Files
- apply only after inspection

### Harper mode

Typical flow:

1. `/init <name> [--path <abs>] [--force]`
2. complete or refine `IDEA.md`
3. `/spec`
4. `/plan`
5. `/kit REQ-XXX`
6. optionally (deprecated, cloud execution only):
   - `/kit REQ-XXX --integrity`
   - `/kit REQ-XXX --hardener`
   - `/kit REQ-XXX --promotion-eval`
   - or explicit `--phases=...`
7. `/eval <REQ-ID>`
8. `/gate <REQ-ID>`
9. `/finalize`

---

## Troubleshooting

### Chat opens but something looks stale
Reload the VS Code window and reopen chat, especially after source changes in development mode.

### KIT target selection issues
If `/kit REQ-XXX` does not behave as expected, verify:

- slash parsing
- message bridge from webview to extension host
- REQ resolution logic in the extension
- plan state (`open`, `done`, dependencies)

### Provider/model issues
If a model/provider combination does not behave correctly:

- verify backend model catalog
- verify Gateway model availability
- verify routing configuration in backend settings

### RAG issues
If manual RAG commands do not return expected results:

- verify orchestrator RAG endpoints
- re-index the relevant content
- check attached RAG references

---

## Backend endpoints (reference)

### Orchestrator
- `POST /v1/chat`
- `POST /v1/generate`
- `POST /v1/harper/idea`, `/spec`, `/plan`, `/extend`, `/kit`, `/eval`, `/finalize`
- `POST /v1/harper/local-agent/complete`
- `POST /v1/eval/run`, `POST /v1/gate/check`
- `GET /v1/agents/opencode/config`
- `POST /v1/rag/index`
- `POST /v1/rag/search`

Full list: [API reference](https://github.com/authenticfake/clike/blob/main/docs/api-reference.md).

### Gateway
- `GET /v1/models`
- provider/model routed chat-completion compatible endpoints

---

## Current positioning

This extension is no longer just a simple chat panel.

Today it acts as a **VS Code front-end for an AI-native software delivery workflow**, combining:

- interactive chat
- coding assistance
- Harper document-driven delivery
- REQ-based KIT execution
- RAG-assisted context retrieval
- eval / gate flows
- git-aware promotion flows

---

## Changelog summary for the current state

Compared with earlier simpler revisions, the extension now includes or exposes:

- the cockpit layout (project, phases, REQs, next action, run card) and the other layouts of the chat
- stronger multi-model / multi-provider awareness
- history scope handling in the chat UI
- persistent bubble timeline with timestamps
- manual RAG indexing and attachment workflows
- richer Harper slash commands
- explicit KIT follow-up phases
- promote / quick-promote command palette actions
- expanded git-oriented settings and promotion behavior
- more configurable apply / backup / dry-run behavior
- streamlined Execution model: only `cloud_only` / `prefer_local_agent` /
  `local_agent_only`, with legacy `auto`/`hybrid` normalized at runtime
- Claude Code enabled as a first-class local executor by default
- availability-aware local routing (no unrunnable Codex package; `prefer agent`
  falls back to cloud, `agent only` fails deterministically)
- per-agent model selection via `--model` (`clike.claudeCode.model`,
  `clike.localAgent.codex.model`) and capture of the model actually used
- local-agent answers persisted in the per-model chat history (survive reload)
- OpenCode as a third local agent (`clike.opencode.*`, `/agent-default opencode`,
  `/agent-model opencode <provider/model>`), with the catalog's local models as its models;
  one registry of the agents, with one label and one order everywhere
- the chat in the language you write in
- the chat's handlers in their own modules (`ext-chat-*.js`), guarded by a golden trace of
  every message type

---

## Repo

Part of the **CLike** project family:
- VS Code extension
- Orchestrator
- Gateway

Use together for the full workflow.
