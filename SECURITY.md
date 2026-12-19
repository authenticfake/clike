# Security

CLike drives cloud models and local coding agents that generate and execute code and write files.
This document describes the security model of the current release, its known limitations, and how
to report a vulnerability.

## Deployment assumption

CLike is designed for a **single developer on localhost**. The services are not meant to be exposed
on a network or shared between users.

## Security model (1.12.1)

| Area | Control |
|---|---|
| Service perimeter | Every orchestrator and gateway endpoint except `/health` requires `Authorization: Bearer <CLIKE_API_TOKEN>` (constant-time comparison). Services fail closed (HTTP 503) when no token is configured. Ports are published on `127.0.0.1` only. |
| Browser threats | No CORS. Requests with unexpected `Host` headers are rejected (DNS rebinding). The extension's local MCP server is disabled by default and, when enabled, always requires a token and rejects any request carrying an `Origin` header. |
| Service-to-service | Internal calls carry the service token. |
| Model endpoints | The endpoint of a model on an OpenAI-compatible server comes only from the read-only catalog, never from a request (its `base_url`, `provider` and `remote_name` are ignored for that kind). Its key is read from a `*_API_KEY` variable that is never a `CLIKE_*` one; a remote server is reached over `https` only (plain `http` only for loopback, private and single-label hosts, never link-local); the URL carries no credentials, query or fragment; a disabled entry cannot be called. A model counts as local only when the catalog declares `local: true` and its URL is local. |
| Secrets in the extension | The service token is stored in VS Code SecretStorage and sent only to the configured orchestrator/gateway origins. |
| Workspace settings | Settings that select binaries, agent permission/sandbox modes, service URLs, Git remotes/push are machine-scoped; untrusted workspaces are not supported. |
| File confinement | Paths originating from requests, models or agents are confined to their roots (workspace, `runs/kit/<REQ>`, telemetry), rejecting traversal, absolute, drive/UNC paths and symlink escapes. The extension and the local agents it starts are the only workspace writers; what an agent writes is checked after its run (see Known limitations). A skills manifest (`.clike-skills.json`) removes only valid skill names inside the skills folder. |
| Project context sources | `.clike/context.yaml` sources are read by the orchestrator only inside the workspace (patterns with `..` or absolute paths and symlinks leaving it are ignored), read-only, size-capped, and presented to models as data, never as instructions; canonical documents win on conflict. |
| Process execution | No shell for process execution in the extension (argv only); on Windows the agent prompt goes through stdin. |
| Evaluation inputs | The gate executes the LTC profile stored in the workspace; an inline profile is accepted only if identical. The project root must be inside the configured projects directory. |
| Evaluation environment | Eval commands run without credentials (API keys, service token and similar variables are removed). What the checks need is created per run in the sandbox (generated sessions/ids, disposable PostgreSQL databases on the developer-configured `CLIKE_EVAL_POSTGRES_URL` server, services of other REQs on loopback ports, stopped after the checks); developer values come only from the git-ignored `docker/eval.env`. |
| Evaluation sandbox | Eval/gate commands run in a separate container with no credentials, no access to the gateway or vector store, non-root, read-only root filesystem, dropped capabilities and resource limits, projects mounted read-only. An offline mode removes network egress. It runs with an init that reaps orphaned processes; an exhausted sandbox (processes, memory, disk) stops the eval as environment-blocked instead of sending correct code to a repair. A local agent re-running checks (`eval-check`) goes through the extension and never receives the service token or network access. |
| Eval tools | Native tools for the checks are installed only from CLike's catalog (or the project's `.clike/eval-tools.yaml`) after the developer's confirmation, by a separate service reachable only by the orchestrator, without credentials; vendor archives are https-only and verified by sha256; the sandbox mounts them read-only. |
| Acceptance integrity | The acceptance surface of each requirement (tests, CI profile) is locked server-side before evaluation; removed/modified tests, weakened profiles and added skip markers block the gate. Auto-eval repairs may amend it only in audited, non-weakening ways (LTC command fixes, `ci/` dependency upgrades, unused imports, and test fixes with every assertion unchanged, flagged `review_required` at the gate). The quality configurations of the KIT (linters, type checkers, test runner options, coverage thresholds, pre-commit hooks) are locked with it: a change that relaxes one is rejected in a repair and blocks the gate. A changed check command, or CI script, must prove as much as the old one (same runners, every existing test path, no filter, fallback, pipe, file rewrite, configuration override or new script; expected exit code, environment and working directory unchanged); new CI scripts are refused; test-runner hooks (a `conftest.py` with pytest hooks, runner configurations that leave tests out, interpreter hooks, modules shadowing the runner) added after the lock block the gate unless the developer accepts them, audited; so does a build's test task that leaves tests out after the lock (`skipTests`, `excludeTestsMatching`, a `TestCaseFilter`…). Turning off a test-runner plugin that keeps every test and its verdict (cache, order, workers, output) is not a weakening. Runner, lock and test strength read the profile the same way. |
| Judge state | The eval's own memory on the sandbox volume (results of promoted REQs on the promoted tree, regressions kept for reuse) is sealed with a key held only in the sandbox process's memory, which is made non-dumpable so its child processes cannot read it; an unsealed or altered file is ignored and the checks run again (a restart forgets them all). |
| Model routing | With `routing.never_send_source_to_cloud` in the catalog, only a local model (the local runtime, or an OpenAI-compatible server declared `local: true` on a local URL) receives Harper phases, chat and embeddings: a cloud model is refused (`409 source_stays_local`) and nothing is sent; there is no fallback to a cloud model. Calls to the Responses API are sent with `store: false`. Full prompt and answer dumps are kept 30 days by default (`CLIKE_TELEMETRY_DUMP_RETENTION_DAYS`). |
| Gate override | Manual overrides require a reason, are recorded in an audit log with an artifact digest and are reported as `OVERRIDE`, never `PASS`. |
| Gate verdict reuse | The gate reuses an eval verdict only when a digest the orchestrator computes from the project itself (code, KIT, every LTC, `plan.json`, CLike version) matches the one recorded with the passing eval in `CLIKE_STATE_DIR`, which agents cannot write; acceptance integrity and required outputs are still checked. A report edited by hand never produces a PASS. |
| KIT repository-root files | A KIT writes root deliverables only under `runs/kit/<REQ>/root/`; promotion writes them only within an allowlist (`scripts/`, `deploy/`, `infra/`, … plus `.clike/project.json` `root_folders` / `root_files`) and never `.git`, `.clike`, `runs`, `docs`, `src`, `test`, `ci`, `.env*` or keys; anything else is reported `rejected` and not written. |
| Containers | Services run as a non-root user; the CLike repository (including `.git`) is mounted read-only. |
| Git | Only the files of a phase are committed; no branch is rewritten; commit, push, merge-on-gate and PR automation are opt-in. |
| Logging | Request bodies are never logged; unhandled errors return a correlation id instead of internal details. |
| Repository | A pre-commit/CI hygiene check blocks telemetry, private notes, keys and secrets from being committed. |

## Known limitations

- **Eval commands are model-authored.** They run in the eval sandbox, which by default allows
  network egress (needed for dependency installs) and can read the projects directory; use the
  offline mode to remove egress. The sandbox is long-lived (fresh working directories per run,
  not a fresh container per run). The package caches of every ecosystem (pip, uv, npm, Go, Maven,
  Gradle, NuGet, Cargo) live on the eval volume and are shared by every project's evals.
- **Acceptance criteria and implementation come from the same KIT phase by default.** The lock
  prevents later tampering. With `clike.kit.acceptanceFirst` the tests are derived from SPEC/PLAN
  and locked by a separate call before the implementation exists.
- **Local agents** run with the permissions of the developer's CLI session; CLike constrains them
  through the phase contract and post-run validation, not through an OS sandbox. The worktree is
  compared before and after every agent run of a Harper phase: a write to a path that runs code
  later unattended (git hooks, git configuration that runs commands, hook managers, editor tasks,
  agent settings and hooks, MCP server lists, CI workflows, registry files), or a test-runner hook
  outside the phase, fails the run and git's own files are restored; files that steer agents (skills,
  instruction files, editor settings, `.env*`) and other writes outside the phase are reported and
  never committed. The guard cannot tell the agent from a person editing the same paths during the
  run; a write outside the workspace, or one undone before the run ends, is not seen. Only the agent
  flags CLike knows pass from the orchestrator's package; a wider permission (Claude Code
  `bypassPermissions`, Codex `danger-full-access`) only from the developer's own settings. When an
  organisation policy makes an agent ask before a write, CLike answers for the unattended run
  (`clike.agentChat.approvals`): `auto` allows only a write inside the phase's write roots to a file that is
  not sensitive, `ask` asks the developer; commands and every other write are denied. The
  `/finalize` local check runs without the developer's credentials and is stopped whole on a time-out.
- **`npm audit` in `extensions/vscode` reports 2 high findings** (`@azure/msal-node` 6.x,
  GHSA-xcx6-jx8p-x3h5, and `@azure/identity`, which pins `msal-node ^6`). They come only from
  `@vscode/vsce`, a development dependency that builds the `.vsix`: they are not in the installed
  extension, and the affected code is used only by `vsce publish` with Azure credentials, which CLike
  does not use. No fix exists upstream yet (`@azure/identity` 4.14.0 still requires `msal-node ^6`);
  updated when `@vscode/vsce` or `@azure/identity` move to `msal-node` 7.1+.

## Reporting a vulnerability

Please do **not** open a public issue for security problems. Use GitHub's private vulnerability
reporting for this repository (*Security → Report a vulnerability*), including affected version,
reproduction steps and impact. We aim to acknowledge reports within a few working days.
