# Local Agents

## Overview

The current extension supports a local-agent execution path for compatible
Harper flows **and** for the standalone CLike chat modes (Free Q&A and Coding).
Across all CLike modes, a request can run via the local agent (Claude Code, GPT Codex or
`opencode`) instead of the cloud, governed by the Execution preference.

This path is implemented in:
- `extensions/vscode/local-agent-executors.js`
- `extensions/vscode/agent-registry.js` (the agents, declared once), `opencode-catalog.js` (OpenCode's
  models and permissions), `login-path.js` (the login shell's PATH), `ext-phases.js`
- `extensions/vscode/utility.js`
- `extensions/vscode/extension.js`
- `orchestrator/services/local_agent/` (the packages and prompts of every phase; OpenCode's configuration,
  served at `GET /v1/agents/opencode/config`)
- `orchestrator/routes/v1.py` (free/coding local-execution package)
- `gateway/providers_availability.py` and `gateway/routes/models.py` (provider/key availability)

## Supported local executors

Current supported executor IDs:
- `claude_code`
- `gpt_codex`
- `opencode`

Display labels used by the extension:
- `Claude Code`
- `GPT Codex`
- `OpenCode`

The agents are declared once, in `extensions/vscode/agent-registry.js`: id, chat alias (`claude`, `codex`,
`opencode`), label, badge, `clike.*` setting keys, default command and model, install and login commands. The
executor module, the chat commands and their completion, the Cockpit, the autopilot and the messages read them
from there; what an agent does differently (its command line, its output, its sandbox and write policy) stays in
its own code. `test/agent-registry.test.js` fails when a setting, the orchestrator's executor list, the
benchmark's choices or the autopilot scripts drift from the registry.

## Execution preference model

### Current normalized execution preferences
- `cloud_only`
- `prefer_local_agent`
- `local_agent_only` (default of `clike.execution.defaultPreference`)

### Backward compatibility normalization
The extension normalizes legacy values:
- `prefer_claude_code` → `prefer_local_agent`
- `claude_code_only` → `local_agent_only`
- `auto` → `cloud_only`
- `hybrid` → `prefer_local_agent`

## Executor selection model

Executor selection is resolved in this order:
1. explicit executor in state, if any
2. configured preferred executor
3. available executor fallback order

Current fallback order adds all three:
- `claude_code`
- `gpt_codex`
- `opencode`

The extension checks:
- whether the executor is enabled
- whether the command exists on the machine
- whether the phase is supported

## Current settings

### Common local-agent settings
- `clike.localAgent.enabled`
- `clike.localAgent.preferredExecutor`
- `clike.localAgent.allowEval`
- `clike.localAgent.restrictToKitPhases`
- `clike.localAgent.timeoutMinutes`

### Timeouts
- A run uses the executor's own timeout (`clike.claudeCode.timeoutMinutes`,
  `clike.localAgent.codex.timeoutMinutes`, `clike.opencode.timeoutMinutes`) when you set it, otherwise
  `clike.localAgent.timeoutMinutes` (default 30). A repair that re-runs eval checks gets
  extra time for each check it may run.
- A timeout is a time budget, not a verdict. CLike stops the agent and checks the files it
  wrote: if the phase's required outputs are there, the run continues like a finished one
  (orchestrator normalization, then eval decides the quality) and the chat says the agent
  timed out. If they are not, the error says so and names the setting to raise; the files
  stay on disk for the next run.

### Model of the local agent
- `clike.claudeCode.model` (default `opus`), `clike.localAgent.codex.model` and `clike.opencode.model` are
  passed as `--model` to every run, chat and Harper phases alike.
- `/agent-model list` lists the models you can set: Codex's from your Codex login, Claude Code's aliases and catalog ids, OpenCode's as `opencode models` lists them; `(cloud too)` marks those the cloud selector has as well. Agent and cloud models are chosen separately.
- From the chat, in any mode: `/agent-model` shows the execution preference, the default agent and the models in use;
  `/agent-model claude sonnet` (or `opus`, `haiku`, an exact id) and
  `/agent-model codex <model-id>` and `/agent-model opencode <provider/model>` change them (workspace settings).
- `/agent-default claude|codex|opencode|auto` chooses which agent runs, when the Execution selector is on agent
  (with Execution on cloud the cloud model answers, and CLike says so).

### Claude Code settings
- `clike.claudeCode.enabled`
- `clike.claudeCode.command`
- `clike.claudeCode.model`
- `clike.claudeCode.printModeFlag`
- `clike.claudeCode.timeoutMinutes`
- `clike.claudeCode.permissionMode`

### GPT Codex settings
- `clike.localAgent.codex.enabled`
- `clike.localAgent.codex.command`
- `clike.localAgent.codex.model`
- `clike.localAgent.codex.sandboxMode`
- `clike.localAgent.codex.timeoutMinutes`

`clike.localAgent.codex.sandboxMode` defaults to `auto`. In `auto`, CLike launches
Codex with `--sandbox workspace-write` for every Harper phase (they all write
files) and for Coding, and `--sandbox read-only` for Free (Q&A) chat. The supported
explicit values are `read-only`, `workspace-write`, and `danger-full-access`; an
explicit `read-only` is rejected for Harper phases (see below). Harper phases also
pass `--skip-git-repo-check`, so they work in a project that is not a git repository yet.

The agent's command line is CLike's. The orchestrator's package suggests how to run the agent, and
only the flags CLike knows pass from it (`-p`, `--permission-mode`, `exec`, `--sandbox`,
`--skip-git-repo-check`); anything else is dropped and reported in the chat
(`⚠ CLike ignored agent flags …`). A wider permission than CLike's default — Claude Code
`bypassPermissions`, Codex `danger-full-access` — is used only when you set it in
`clike.claudeCode.permissionMode` / `clike.localAgent.codex.sandboxMode`, and an explicit
`clike.localAgent.codex.sandboxMode` wins over the mode the package suggests.

The configured model is checked before the agent starts: `clike.localAgent.codex.model`
against the models of the Codex login (`~/.codex/models_cache.json`),
`clike.claudeCode.model` against the Claude aliases and `claude-*` ids. An invalid id
blocks the run with `LOCAL_AGENT_MODEL_INVALID` and the closest valid id. A failed run
reports `LOCAL_AGENT_EXITED_WITH_ERROR` with the agent's own error message. An agent that exits with an error **after**
writing files (the model at capacity, a rate limit, a crash mid-run) is `LOCAL_AGENT_INTERRUPTED`:
its files stay on disk but the phase has no result, nothing is committed or evaluated; run the
phase again to complete it. Claude Code's failed run is read from its result (`is_error`), Codex's
from its exit code and `turn.failed`. Under `/autopilot` a model at capacity waits and retries like
a rate limit.

Whoever writes it (cloud model, Codex, Claude Code, OpenCode), a KIT without `runs/kit/<REQ>/ci/LTC.json`
is incomplete (`KIT_INCOMPLETE`, or `LOCAL_AGENT_REQUIRED_OUTPUTS_MISSING` for an agent): `ci/`
also holds files CLike writes itself, so the directory alone does not prove the eval profile is there.

### The third local agent (`opencode`)

An open-source terminal agent that runs any model its configuration lists, a local one included
(an OpenAI-compatible server on this machine): the way to run the Harper phases on an open-weight
model with no cloud account. It runs every Harper phase (idea, spec, plan, KIT and its repairs, the
eval pre-pass, finalize, extend) with the same package, write guard, locked tests, eval checks,
eval and gate as the other two agents, and answers the Free and Coding chat with each mode's permissions.

- `clike.opencode.enabled` (`true`) — used when `opencode` is on the PATH.
- `clike.opencode.command` (`opencode`) — the executable.
- `clike.opencode.model` — `provider/model`, as `opencode models` lists them; empty = its default.
  The Agent model menu of the Cockpit lists them; a model OpenCode does not list stops the run with
  `LOCAL_AGENT_MODEL_INVALID` before it starts, with the closest one.
- `clike.opencode.variant` — the model's reasoning variant (`--variant`): any variant name the model offers, as one word (`minimal`, `high`, `max`, …).
- `clike.opencode.timeoutMinutes` — unset = `clike.localAgent.timeoutMinutes`.

Choose it with `/agent-default opencode`, the Agent selector of the chat, or for one autopilot run
`/autopilot --executor opencode`; `/agent-model opencode <provider/model>` sets its model. CLike starts
it as `opencode run --format json --model <model>` with the prompt on stdin, reads its tokens and cost
from the run's events, and an auto-eval repair resumes the KIT's session (`--session <id> --fork`).
Only `run` passes from the orchestrator's package; any other flag is dropped and reported.

**The catalog's local models are OpenCode models.** Each time CLike starts OpenCode (a phase, or to list its
models) it passes the catalog's enabled `local: true` entries in `OPENCODE_CONFIG_CONTENT`, from the
orchestrator (`GET /v1/agents/opencode/config`): they appear as `clike/<catalog name>`, with the catalog's
sampling and limits, and nothing is written in OpenCode's own files. A key is only named (`{env:NAME}`), never
copied; a remote entry stays on the cloud execution. A value of `OPENCODE_CONFIG_CONTENT` you export yourself is
kept, and your providers win on a clash. If OpenCode is not installed, `/agent-default opencode` and the Agent
model menu say so, with the command that installs it.

A local model on this machine (any platform), with the scripts that download and serve it: [local model](local-model.md).

## Codex write mode

Every Harper local-agent run (document phases, EXTEND, KIT, eval repair/hardening,
finalize) is a write-required task. CLike must not launch Codex for those phases in `read-only` mode because
the agent is expected to create or patch controlled candidate artifacts.

For `/kit`, Codex may write only inside the CLike candidate tree for the active
REQ:
- `runs/kit/<REQ-ID>/src/**`
- `runs/kit/<REQ-ID>/test/**`
- `runs/kit/<REQ-ID>/ci/**`
- `runs/kit/<REQ-ID>/docs/**`

Canonical workspace roots remain forbidden local-agent outputs:
- `src/**`
- `test/**`
- `tests/**`
- `docs/harper/**`
- `.git/**`

`/finalize` writes the integrated solution instead: inside the write roots of its
package (`src/`, `scripts/`, `docs/harper/`, root manifests, `ci/SOLUTION_LTC.json`, …),
never `test/`, `tests/`, `runs/`, `.git` or a path the package forbids (`.env`, caches).

If the selected Codex sandbox mode is not write-capable for a write-required
phase, CLike aborts before launching Codex with
`LOCAL_AGENT_WRITE_MODE_UNAVAILABLE`. The diagnostic includes the phase, REQ,
executor, selected sandbox, and allowed write roots. This is intentionally a
fail-fast condition; a read-only Codex launch cannot produce a valid KIT
candidate.

After the agent exits, CLike validates the collected candidate artifacts before
submitting them to `/local-agent/complete`. For KIT, the extension rejects a result
without files under `src/`, `test/` and `ci/` (`test/` and `ci/` for the acceptance
stage) or without `ci/LTC.json` with `LOCAL_AGENT_REQUIRED_OUTPUTS_MISSING`. The
orchestrator then requires the same outputs as a cloud KIT: `ci/LTC.json`,
`ci/HOWTO.md`, `docs/ACCEPTANCE.json`, `docs/README_<REQ-ID>.md` and
`docs/KIT_<REQ-ID>.md` (only the profile and HOWTO for the acceptance stage),
checked against every path of the candidate, so a repair that returns only what it
changed is not refused; a result without them is refused
(`kit_required_outputs_missing`).

To diagnose a read-only launch, inspect the extension output line that starts
with `[CLike] [local-agent:gpt_codex]`. A valid write-required Codex KIT launch
shows an argument list containing `--sandbox` and `workspace-write`.

### What the agent wrote, wherever it wrote it

CLike reads back only the files of the phase, so it also compares the worktree
before and after every agent run of a Harper phase (every local agent):
`git status` of the worktree, a digest of each changed file, and the paths git
does not show. The cost is one `git status` per run.

- A write to a path that runs code later with nobody in front of it fails the run
  with `LOCAL_AGENT_SENSITIVE_WRITE`: `.git/hooks/**`, a `.git/config` line that
  runs a command (`hooksPath`, `fsmonitor`, `sshCommand`, an alias, a filter…; a
  remote or a branch added by `git push -u` is not one), `.git/info/attributes`,
  `.husky/**`, `.claude/hooks/**`, `.claude/settings*.json`, `.codex/**`,
  `.vscode/tasks.json`, `.mcp.json` and other MCP server lists,
  `.github/workflows/**`, `.envrc`, `.npmrc`, `.pypirc`, `.netrc`, `.yarnrc*`,
  `.pre-commit-config.yaml`, `.gitmodules`. So does a test-runner hook
  (`conftest.py`, `pytest.ini`, `jest`/`vitest`/`playwright` configurations…)
  written outside `runs/kit/<REQ-ID>/` by a KIT or a repair: the eval would load
  it. Git's own files are restored at once (git would run them); the error lists
  the others to review.
- Files that steer agents or the environment (`.claude/**`, `.agents/**`,
  `.clike/skills/**`, `.vscode/**`, `.github/**`, `.devcontainer/**`, `CLAUDE.md`,
  `AGENTS.md`, `.gitattributes`, `.env*`) and other files outside the phase
  (`runs/kit/<REQ-ID>/` for a KIT or a repair, `docs/` for a document phase) are
  listed in the chat (`⚠ … also changed files outside what /kit writes`) and never
  committed by CLike: you, or CLike itself, may write them during a long run too.
- `/finalize` writes the canonical tree: only the paths above are checked.
- A chat with the agent (Free, Coding) is your own session and is not checked.

The skills and instruction blocks CLike installs itself are written before the
run starts, so they never count as the agent's writes.

## Current phase support

Execution-agent (local-agent) support now covers the early Harper document
phases as well as the existing actuator phases:
- `/idea`
- `/spec`
- `/plan`
- `/kit`
- `/eval`
- `/finalize`
- `/extend` and `/idea --extend`

All phases share the same architecture: orchestrator execution policy,
`run_phase` dispatch, the local-agent package envelope, the
`/local-agent/complete` normalization step, the extension actuator, and the
phase-aware write policy. Cloud and local execution remain semantically
equivalent; CLike governance stays canonical and validates every result. The
agent performs bounded work; CLike validates and governs.

### Early document phases (`/idea`, `/spec`, `/plan`)
These phases produce only their canonical Harper documents. The write policy is
narrow:
- `/idea` local agent writes `docs/harper/IDEA.md`.
- `/spec` local agent writes `docs/harper/SPEC.md`.
- `/plan` local agent writes `docs/harper/PLAN.md` and `docs/harper/plan.json`
  (plus `docs/harper/lane-guides/<lane>.md` for each detected lane).

`docs/harper/` remains protected: any other `docs/harper/` path (except the BMAD
companion documents of the selected BMAD agent), and all of `src/`, `test/`,
`tests/`, and `.git/`, stay forbidden for these phases.
Methodology/BMAD context is passed through when enabled, but BMAD is never
mandatory and the canonical Harper outputs above are always required.

The project context sources (`.clike/context.yaml`, see `context-sources.md`) reach
the agent as a list of files to read in place; office and PDF documents are converted
to text under `runs/context/<phase>/`.

### EXTEND (`/extend`, `/idea --extend`)
The agent may write `docs/harper/IDEA.md`, `SPEC.md`, `PLAN.md`, `plan.json`, lane
guides and the dated `docs/harper/EXTEND_<date>_<first>_<last>.md` report;
`TECH_CONSTRAINTS.yaml` only in the release cascade (`/idea --extend`, by addition).
The extension then checks the result: existing REQs are restored if changed, IDEA/SPEC
sections of the earlier release are restored if dropped, the delta rules
(ADDED/MODIFIED/REMOVED, `release`, `amends`/`supersedes`/`retires`) are verified, and a
*CLike verification* section is appended to the EXTEND report. `/extend` gets
`TECH_CONSTRAINTS.yaml` restored.

#### Attachments and run tracking

For document phases the orchestrator **materializes the current-run attachments**
into a workspace-local, run-scoped folder so the agent reads them from its cwd
without any external-path Read approval. Everything is tracked under
`runs/<phase>/` (e.g. `runs/idea/`):

- `runs/<phase>/docs/AGENT_<TITLE>_CONTEXT.json` — the package the agent must
  treat as the source of truth (mission, required reads, allowed writes,
  attachment manifest).
- `runs/<phase>/docs/AGENT_<TITLE>_PROMPT.md` — the rendered execution prompt.
- `runs/<phase>/attachments/<name>` — one materialized copy per attachment.

Attachment rules:
- Multiple files are supported; each file up to **10 MB** is inlined by the
  extension and written to `runs/<phase>/attachments/`. Files over 10 MB are
  referenced by path only and are **not** materialized (a warning is shown).
- The attachment **manifest** (inside `AGENT_*_CONTEXT.json` and the prompt)
  exposes `name`, `workspace_path` (the run-local copy the agent reads),
  `original_path` (metadata only — never read), `mime`, and `size`.
- `/idea` requires at least one attachment; `/spec` and `/plan` do not.
- **PDF** attachments are read for their text; **image** attachments are
  described via vision and used as evidence (native multimodal Read of the
  Claude Code executor; with GPT Codex or OpenCode, image/PDF understanding
  depends on the CLI and the model and may be limited).
- Non-text binaries are excluded from RAG indexing; only their materialized copy
  reaches the agent.

### Frontend from Figma (framework-agnostic)

CLike can generate a web frontend from Harper SPEC pages and an optional Figma
design. The model is intentionally **stack-neutral**: the concrete framework
(React, Next.js, Angular, Svelte/SvelteKit, Vue, or plain HTML) comes from
`docs/harper/TECH_CONSTRAINTS.yaml` (`project_definition.framework`,
`technology_stack.*`), not from the capabilities.

Capabilities are shipped by `/init` from the template under
`.clike/{skills,packs,design-profiles}` and composed per FE REQ in `/plan`:
- skill **`figma-fidelity`** — fidelity to the Figma source by mode (mcp | attachment
  | none); governs design fidelity only.
- skill **`design-tokens-sync`** — Figma Variables → project tokens (advisory).
- skill **`journey-ui-states`** — explicit loading/empty/error/success
  states and accessibility (reused, not duplicated).
- a UI **design profile** appropriate to the product (e.g. `startup-product-app`,
  `enterprise-console`, `developer-tooling-console`, `mobile-operator-app`).

Figma source modes (the attachment and none modes work with every executor):
- **mcp** — remote Figma MCP at `https://mcp.figma.com/mcp`: highest fidelity
  (node tree, Auto Layout, components, Variables), always the current file. Local agents
  only: a cloud KIT (one generation call) cannot query it and uses the attachment mode.
  Set it up once per machine, as below.
- **attachment** — a Figma export (HTML > PDF > image fidelity; a cloud model reads HTML and
  PDF text, and only the name of an image). An export in
  `docs/harper/ux/` is read by `/spec`, `/plan` and every `/kit` as `ui_reference`
  ([design-systems.md](design-systems.md#ui-references)); a file attached to one request is
  materialized under `runs/<phase>/attachments/` and serves that run only.
- **none** — no Figma source: CLike still generates a coherent, accessible
  default-styled UI from the SPEC and records the applied style as an assumption.

The two sources combine: with the Figma link in the inputs, keep an export of the main frames
in `docs/harper/ux/` too. A cloud run, or an agent whose Figma sign-in has expired, still has
the design, and the eval has a picture to compare the pages against.

**Setting up the mcp mode (once per machine, from a terminal).** A Harper run is unattended:
it cannot open a browser to sign in, and a server that is not signed in gives the agent no
Figma tools. Add the server to each agent you run phases with and sign in before the first
run: CLike starts the agent as your user, with that configuration.

```text
# Claude Code: the server goes in your user configuration (~/.claude.json)
claude mcp add --scope user --transport http figma https://mcp.figma.com/mcp
claude            # then /mcp → figma → Authenticate (the browser opens)

# GPT Codex
codex mcp add figma --url https://mcp.figma.com/mcp
codex mcp login figma
```

OpenCode: add a remote server named `figma` with that URL to its configuration and sign in
with its CLI. A design server connected to your account in the desktop or web app is not
part of the agent's configuration: CLike passes on the servers of `~/.claude.json`, the
project's `.mcp.json` and Codex's `config.toml`, so add the server as above.

A Harper run loads only the MCP servers of `clike.localAgent.phaseMcpServers` (default
`["figma"]`; an entry matches a server's name or a word of its URL's host): the run is
unattended, and a slow or broken server would stall it. Every other server of the user's
or the project's configuration is left out, CLike's own included (the eval checks go
through the file bridge). Each agent in its own terms: Claude Code `--mcp-config` with the
allowed servers plus `--strict-mcp-config`; Codex `-c mcp_servers.<name>.enabled=false`
for the others (as `codex mcp list` names them); OpenCode `mcp.<name>.enabled = false` in
the configuration CLike passes. OpenCode's Harper runs also read the project's skills from
`.agents/skills` only (`OPENCODE_DISABLE_CLAUDE_CODE_SKILLS`): `.claude/skills` holds the
same ones, and the user's own `~/.claude/skills` do not belong to a phase. The chat keeps
every agent's own servers and skills.

Fallback / gating policy (from `figma-fidelity`):
- Missing Figma evidence does **not** block generation or promotion; default-styled
  output is acceptable (the `none` mode is explicitly warn-only).
- When a Figma source **is** provided, the gate blocks promotion if a page has no
  frame mapping or omits its frame's primary components.
- Stack/quality checks come from the declared stack and reused FE skills: the declared
  build/typecheck/lint must pass and every SPEC page REQ must have a page/view plus a
  functional test (see `journey-ui-states`).

Typical flow: declare the stack and the design system in `TECH_CONSTRAINTS.yaml` → put
the Figma link (file and main frames) in a document of `docs/inputs/` and the exports in
`docs/harper/ux/`, so `/idea` and `/spec` carry them → declare page functionalities in `/spec` → bind a UI
design profile + `figma-fidelity` + `journey-ui-states` (+ `design-tokens-sync`)
per FE REQ in `/plan` → generate sources in `/kit` → verify in `/eval` and `/gate`.

### KIT
All three local executors support:
- base `kit`
- the acceptance-first stages (`clike.kit.acceptanceFirst`): the acceptance stage writes only
  `test/`, `ci/` and `docs/ACCEPTANCE_<REQ>.md`; the code stage implements against the locked tests
- the auto-eval / auto-gate repair (`/eval REQ --fix`, `/gate REQ --fix`): the package states the
  repair task, the failed checks (with their errors) and the rules in the prompt itself
  (`repair_context.auto_eval` in the context); the agent can re-run the failed checks in the real
  eval sandbox with `node .clike/bin/eval-check.mjs <check>…` (served by the extension,
  `clike.autoEval.agentEvalChecks`), without the token or network access; the setup checks the LTC
  runs before the selected ones (dependencies, install, virtualenv) run with them
- verify before finish: a base KIT (and the code stage of acceptance-first) runs all its checks in
  the real eval sandbox before it finishes, with `node .clike/bin/eval-check.mjs` and no arguments
  (databases, browsers and registry installs its own sandbox may lack; up to
  `clike.kit.agentEvalChecks` runs, 0 = off), and writes `ACCEPTANCE.json` from that run, so the
  first eval passes instead of starting a repair. The full eval, with the regression, still decides.

Governance with agents: the agent writes directly, so the extension snapshots `test/` and `ci/`
(and the KIT's quality configurations: `pyproject.toml`, `tsconfig*.json`, ESLint, pre-commit…,
see [auto-eval](auto-eval.md#what-the-repair-may-change-governance)) before a repair or a code-only
KIT, submits what changed to `POST /v1/acceptance/amend` and
restores what is rejected (and any deleted file), before the phase commit. Safe mechanical lint fixes (e.g. import order)
computed by the orchestrator come back as `format_fixes` and are written before the first eval.

Every KIT prompt ends with an eval-readiness self-check (checks the LTC runs, files asserted by
tests, behaviour over internals, real library APIs, time-bounded tests, read-only project root).

### Telemetry of agent runs
Claude Code runs with `--output-format stream-json --verbose`, GPT Codex with `--json`, OpenCode with
`--format json` (its events also carry its tokens and cost): all three stream events, so the chat's run card shows what the agent is doing (the tool it uses, the file it edits,
the command it runs) while it works. For Claude, CLike keeps only the final `result` event of the
stream as the run's output — the same envelope `--output-format json` prints — so the checks of a
blocked, failed or interrupted run never read the tools' outputs. CLike records usage, the
API-equivalent cost (subscription runs are not billed per token), the model, the number of turns
and the duration, in `.clike/telemetry/` and in the gateway telemetry portal
(`execution: local_agent`), and adds them to the cost of the run and of the session in the chat.
The eval pre-pass is recorded too.

### EVAL
All three local executors can participate in:
- local eval pre-pass when `clike.localAgent.allowEval=true`

### Follow-up KIT phases
`clike.localAgent.restrictToKitPhases` and `clike.claudeCode.restrictToKitPhases` are still
declared and read, but no phase is currently restricted by them. Follow-up KIT stages work on
the current candidate: once the tests are locked, their changes to `test/` and `ci/` are
governed like a repair.

The eval verdict is never the agent's: `/eval` and `/gate` always end with the canonical eval
in the CLike sandbox.

## Standalone Free (Q&A) and Coding local execution

Beyond the Harper pipeline, the local agent also serves the standalone CLike
chat modes. These flows are intentionally separate from the Harper machinery:
there is no REQ binding, no `runs/kit/<REQ-ID>/` tree, and no Harper output
validation.

The architecture mirrors Harper: the orchestrator (`/v1/chat` and `/v1/generate`)
assembles the prompt and context and returns a local-execution package
(`{ local_execution: true, mode, prompt, executor_hint, output_root? }`) instead
of calling the gateway; the extension is the only component that spawns the CLI.

Every agent (and the cloud model) is asked to reply in the language of the user's latest message, whatever the
language of the instructions, the context or earlier turns; after the user's turn, an agent's prompt names that
language when its common words make it clear (Italian, English, Spanish, French, German, Portuguese).

OpenCode answers the Free and Coding chat too, one session per mode (`opencode run --format json`, then
`--session <id>`). On a model served on this machine (the `local`, `clike`, `ollama`, `lmstudio`, `mlx`,
`vllm` providers) Coding and Harper free text do not resume the session: each message writes in a new folder,
and a smaller model resumed with the earlier turns went on in the previous folder, rewriting the same files.
It gets the earlier turns as context (what was asked, which files were written) and the latest message as
the request. What it may do is its permission configuration, set by CLike for the mode and passed with the
catalog's models: Free reads only; Coding and Harper free text write only under `generated/` (this message's
folder, or an earlier message's files when the request goes on with them); no command and no web fetch in any mode. CLike's permissions replace any the user or the
project sets, so a project `opencode.json` cannot widen them. OpenCode does not ask before each edit (the
`ask` approvals of Claude Code and Codex): it writes under the output root and is refused everywhere else. The
path rule needs the workspace to be a Git repository; elsewhere every write is refused.

### Free chat (Q&A)
- Invocation is **read-only** (Claude Code in print mode; GPT Codex `exec`; OpenCode with a read-only
  permission configuration).
- **Harper free text** (Harper mode, not a slash command) is a conversation with
  the agent that may also create files: the orchestrator returns a `harper`
  package with an `output_root` (`generated/<id>`), the agent writes only there
  (same sandbox and approvals as Coding) and the chat shows the answer plus the
  files in the **Files** tab. The Harper artifacts change only through the phase
  commands.
- The agent answer (stdout) is rendered as a normal chat bubble, badged with the
  agent used — `agent-claude`, `agent-codex` or `agent-opencode` — the way the cloud path shows the
  model name.
- A short execution synthesis is shown in the **Text** panel.

### Coding
- Invocation is **write-capable**; the agent writes the requested artifacts
  (documentation, code, images, etc.) under `generated/<id>/` in the workspace (it may also edit the files
  an earlier message wrote elsewhere under `generated/`; the chat lists the files of the run, wherever they are)
  root, mirroring the cloud generation layout.
- The chat bubble shows the agent badge plus the generated-file list; the files
  are already on disk and are clickable in the **Files** tab (no Apply step).
- **Approvals** (`clike.agentChat.approvals`, default `auto`): with `auto` the agent works without asking
  (Claude Code in acceptEdits, Codex in its sandbox) and, after the run, CLike checks what it wrote as in the
  Harper phases: files changed outside `generated/` are reported in the chat, sensitive ones (git hooks,
  agent settings and hooks, CI workflows) fail the run. With `ask`, each edit and
  command waits for **Allow** / **Allow all this turn** / **Deny** in VS Code
  (closing the dialog denies); writes outside `generated/` are denied
  without asking. Claude Code runs with `--permission-mode default` and
  `--permission-prompt-tool`, answered by a local MCP server that lives for one
  turn (`http://localhost:<random port>`, random token). Codex runs through
  `codex app-server` (`workspace-write` sandbox, `untrusted` approval policy)
  and keeps the same session as `codex exec`. `auto`: no questions (Claude
  `acceptEdits`, Codex sandbox).
- **Approvals in the Harper phases** (Claude Code): a permission rule that asks a person — on a managed
  machine, an organisation's `ask` rules on `*.sh`, `*.ps1`, `Dockerfile`, CI workflows or lockfiles — used to
  deny the write, since nobody answers in an agent run, and `/finalize` stopped short of its scripts. Every
  phase run of Claude Code now has CLike's approval tool (`--permission-prompt-tool`, the same one-run local
  MCP server), which receives only those writes. With `auto` (the default) CLike allows a write inside the
  phase's write roots; with `ask` it asks **Allow** / **Allow all this turn** / **Deny**. A write outside the
  roots, a sensitive one (git hooks, agent settings, CI workflows) and any command are denied in both modes;
  `deny` rules never reach CLike. Every decision is a `🔐` line in the chat, and a write still denied is
  named when the phase ends. Codex and OpenCode are unchanged: their sandbox decides.

### Authentication
Local agents authenticate through their own CLI session. No cloud API key is
required or forwarded for the local path; cloud provider keys are stripped from
the spawned process environment by default.

## How CLike finds the agents

An agent is used when its command is found (`clike.claudeCode.command`, `clike.localAgent.codex.command`,
`clike.opencode.command`, or an absolute path there). Started from the Dock or a launcher, VS Code gives the
extensions a bare PATH; CLike therefore reads the PATH of your login shell once at start-up and adds the entries
it lacks, so an agent installed by a package or version manager, or in `~/.local/bin`, is found as in the terminal (macOS and
Linux; Windows resolves commands its own way). When no agent can answer, the chat names each one with its reason.

## Provider availability and executor gating

Provider availability is computed once at the gateway, which is the only process
that holds the cloud API keys:

- Cloud providers (`openai`, `anthropic`) are available when their API
  key env var is set to a non-empty value.
- Local providers (`ollama`, through its OpenAI-compatible API) are available when their base URL responds.
- OpenAI-compatible entries (`openai_compatible`) are available each on its own: when the entry is enabled,
  its endpoint is valid and its key is set (`missing <KEY>` otherwise); a remote one counts as a cloud
  provider, a local one as local.

`GET /v1/providers` exposes this snapshot and `GET /v1/models` annotates each
model with `available` / `unavailable_reason`. The orchestrator hides models whose
provider is unavailable and forwards the `providers` summary to the extension.

The extension uses this to gate the Execution selector:
- When at least one cloud key is configured, all Execution options are available
  and `agent only` (`local_agent_only`) is the default.
- When no cloud key is configured, the cloud-dependent options are disabled and
  only `agent only` remains selectable.

Profile/routing resolution is unchanged. If a request resolves to a provider
whose key is not configured (for example, an OpenAI model while only an Anthropic
key is set), the orchestrator returns a clean message that the extension renders
in the chat **Text** panel instead of letting the gateway raise a raw 401.

## `AGENT_EXECUTION_CONTEXT.json`

Before invoking a local agent, the extension writes:
- `runs/kit/<REQ-ID>/docs/AGENT_EXECUTION_CONTEXT.json`

This file is the primary local execution contract.

Content the package also writes as its own file is referenced by path instead of repeated
(`context_envelope.clike_capabilities.context_markdown_path` / `context_json_path`,
`file_requirements.path`): the agent re-reads its context on every turn.

### For KIT
The contract includes:
- requested phases
- required reads
- allowed write roots
- forbidden paths
- expected outputs
- generation rules
- project metadata
- repository root assumptions

### For EVAL
The contract includes:
- `eval_contract`
- tools
- commands
- reports
- gate policy
- constraints applied
- evaluation rules

## Local KIT prompt model

The orchestrator builds the local KIT prompt (`orchestrator/services/local_agent/kit.py`) and sends it in
the package; it instructs the executor to:
- read `.clike/project.json`
- read plan and core Harper docs
- follow `AGENT_EXECUTION_CONTEXT.json`
- write only under candidate roots
- not modify canonical plan files
- not perform Git actions
- generate real source, tests, and docs

Required candidate outputs explicitly listed by the prompt:
- `runs/kit/<REQ-ID>/src/...`
- `runs/kit/<REQ-ID>/test/...`
- `runs/kit/<REQ-ID>/ci/LTC.json`
- `runs/kit/<REQ-ID>/ci/HOWTO.md`
- `runs/kit/<REQ-ID>/ci/requirements.txt` (only for Python KITs)
- `runs/kit/<REQ-ID>/docs/ACCEPTANCE.json`
- `runs/kit/<REQ-ID>/docs/README_<REQ-ID>.md`
- `runs/kit/<REQ-ID>/docs/KIT_<REQ-ID>.md`

The KIT rules in it (the format of `ACCEPTANCE.json`, MODIFIED/supersedes, where test support goes, free
ports, the eval sandbox's runtimes) are one text with the cloud prompt's "KIT rules"; a test keeps them equal.

## Local eval prompt model

The orchestrator builds the local eval pre-pass prompt (`AGENT_EVAL_PROMPT.md`); it instructs the executor to:
- read `LTC.json`
- read `AGENT_EXECUTION_CONTEXT.json`
- read `HOWTO.md`
- operate only inside candidate roots
- run checks and limited remediation
- avoid canonical workspace roots
- avoid Git operations
- return a concise stdout summary

## Fallback behavior

If local-agent execution is requested but no suitable executor is available:
- the extension logs availability
- `local_agent_only` fails hard
- other compatible preferences fall back to the cloud path; with the catalog's
  `routing.never_send_source_to_cloud`, only a local catalog model can take it,
  and a cloud model is refused (`409 source_stays_local`) with nothing sent

If local KIT fails:
- `local_agent_only` fails hard
- otherwise the extension falls back to current CLike cloud path

If local eval pre-pass fails:
- canonical eval still runs unless the flow is explicitly blocked by `local_agent_only`

## What should be documented as current truth

### Current truth
- Local agent execution exists
- GPT Codex, Claude Code and OpenCode are supported
- Local-agent execution covers all Harper phases (`/idea`, `/spec`, `/plan`, `/kit`, `/eval`, `/finalize`, `/extend`)
- Standalone Free (Q&A) and Coding chat modes can run via the local agent
- EVAL pre-pass exists
- `AGENT_EXECUTION_CONTEXT.json` is part of the Harper execution contract
- Provider/key availability gates the model list and the Execution selector

### Not stable enough to document as unrestricted capability
- local agents as canonical eval or gate authority
