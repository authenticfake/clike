# ${project.name} — Harper Vibe Coding (CLike)

## ✨ What is Harper

**Clike** is 
- Harper-governed
- RAG-grounded
- Eval-driven
- Human-in-the-loop
- Multi-model / agent-agnostic
- Cloud + local agent compatible

**Clike** is not just an agent that writes code; it is an AI-native pipeline / platform that orchestrates verifiable capabilities across specs, plans, code, tests, reviews, and release gates.

**CLike** is an AI-native platform that merges the **Harper-style** pipeline with the **Vibe Coding** philosophy and operationalizes it through:

- a VS Code extension;
- a FastAPI orchestrator;
- a FastAPI model gateway;
- RAG-backed context retrieval;
- cloud LLM execution;
- local coding-agent execution;
- Git-aware promotion;
- eval-driven governance;
- MCP surfaces for agent interoperability.

CLike is not just a chat panel. It is a governed software-generation pipeline.

The core workflow is:

```text
IDEA → SPEC → PLAN → KIT → EVAL → GATE → FINALIZE
```

The main operating principle is:

```text
The developer leads.
CLike governs.
Cloud models and local agents execute.
Eval and Gate decide.
```

Harper is an outcome-driven, AI-native workflow: IDEA → SPEC → PLAN → KIT → EVAL → GATE → FINALIZE.
- Human = orchestrator/validator. AI = executor.
- Core docs live in `docs/harper/` and are **always** part of the model context.

## How to use CLike in VS Code
- Open the **CLike Chat** panel. Use `/help` to see commands.
- Modes: *harper* (planning/generation), *coding* (implementation), *free* (Q&A).
- Commands:
  - `/idea`: generate/update IDEA from scratch/attachs.
  - `/idea --extend`: next release of a delivered project — put its requirements in `docs/inputs/v2/` (`v3/` for the one after) and background in `docs/reference/v2/` — no attachment needed, attach more files to add to them, an attachment is required only when `docs/inputs/v2/` is empty; IDEA/SPEC merged, new REQs typed ADDED / MODIFIED / REMOVED; then `/kit` `/eval` `/gate` the new REQs and `/finalize`.
  - `/spec`: generate/update SPEC from IDEA.
  - `/plan`: generate/update PLAN from SPEC.
  - `/kit`: implement & test in short loops.
  - Deprecated (kept for compatibility, cloud execution only; `/eval REQ --fix` and `/gate` cover them):
  - `/kit [REQ-ID] --integrity`: → runs `integrity_eval` on the latest candidate for that REQ.
  - `/kit [REQ-ID] --hardener`:→ runs `promotion_hardener` on the latest candidate for that REQ.
  - `/kit [REQ-ID] --promotion-eval`: → runs `promotion_eval` on the latest candidate for that REQ.
  - `/kit [REQ-ID] --phases=kit,integrity_eval,promotion_hardener,promotion_eval:` → runs a chained KIT pipeline explicitly.  
  - `/finalize`: the promoted solution running and configured (verified in the sandbox, REQ tests not run again) + `docs/harper/FINALIZE_REPORT.md`.
  - `/eval <REQ-ID>`: Performs an eval after kit phase for REQ-ID.
  - `/gate <REQ-ID>`: Performs a gate after kit phase for REQ-ID.
  - `/tools`: Native tools of the eval sandbox (catalog, installed, approved); `/tools add <tool>[@version]`, `/tools search <text>`, `/tools update`, `/tools remove <tool>`. CLike installs what an eval needs on its own, after asking.
  - `/rag <query>`: Searches the RAG (shows top results) (cross).
  - `/rag list`: Shows current attached files (inline+RAG) (cross).
  - `/rag +<N>`: Adds RAG result #N from the last search to the attached files (cross).
  - `/ragIndex [glob]`: Manually indexes into the RAG. Examples: /ragIndex docs.
  - `/ragSearch <query>`: Searches the RAG and shows the best results in the Texts panel.

## Project layout
```
docs/harper/
  PLAYBOOK.md   # how to fill IDEA/SPEC, gates & commands
  IDEA.md       # business/tech idea (human+assistant)
  SPEC.md       # system specification (human+assistant)
  ux/           # UI references: HTML prototypes, CSS, mockups, screenshots, Figma exports
docs/inputs/    # requirement documents (docx, pdf, xlsx, pptx, md) — the Figma link too
docs/reference/ # background for /idea, /spec, /plan (the KIT does not read it)
runs/           # manifests, diffs, test logs
.clike/         # project config & policy
```

UI material goes in `docs/harper/ux/`: `/spec`, `/plan` and every `/kit` reproduce it. A Figma file can be
read live by the local agents through the Figma MCP server (add it to the agent and sign in once, from a
terminal); keep an export of its main frames in `docs/harper/ux/` as well (HTML for a cloud model, which reads only the
names of images).

## CLike Capability System

This workspace includes a project-local capability system under `.clike/`.

```text
.clike/
  skills/
    eval-contract-writer/        proof contract of every KIT
    journey-*/                   scenario catalogs (identity, data, UI, jobs, integration, files,
                                 industrial, API, runtime config, tenancy, AI, mobile, ML,
                                 notifications, payments)
    e2e-slice-runnability/  backend-contract-boundary/  web-e2e-harness/  …
    vendor/                      pinned third-party skills (VENDORED.json) and BMAD
  packs/
    enterprise-onprem/
    industrial-manufacturing/
    consumer-saas/
  design-profiles/
    enterprise-console/
    industrial-control-room/
```
Capabilities are project-specific, agent-agnostic, model-agnostic, language-agnostic, and domain-aware.

They help Harper phases generate better SPEC, PLAN, KIT, EVAL, and GATE outputs without turning CLike into a vendor-specific coding agent.

CLike is not just an agent that writes code; it is an AI-native platform that orchestrates verifiable capabilities across specs, plans, code, tests, reviews, and release gates.

## GitHub workflow (recommended)
1. `git init`; first commit (bootstrap).
2. Create a repo on GitHub, then:
   `git remote add origin <your-repo-url>`
   `git push -u origin main`
3. SPEC approved (Gate G0) → tag/annotate.
4. PLAN approved (Gate G1) → feature branches, PRs, CI checks.
5. KIT cycles → PR with tests and quality gates.
6. FINALIZE → solution running and configured + `docs/harper/FINALIZE_REPORT.md` (how to start it, configuration, missing information, what changed and why); then tag a release (e.g., `v0.1.0`).
7. Next release → requirements in `docs/inputs/v2/`, `/idea --extend`, review the EXTEND report, then steps 5–6 for the new REQs.

## Next steps

### Prerequisite Steps for using Git:

- brew install gh
- gh auth login
- gh auth setup-git

Init ${project.name} git repository

The GitHub repository must exist before the first push ("Repository not found" otherwise).
Replace `<owner>` with your GitHub user or organization.

1. git init
2. git add .
3. git commit -m "chore(init): bootstrap Harper workspace from CLike template"
4. git branch -M main
5. gh repo create <owner>/${project.name} --private --source . --remote origin --push

Without gh: create the empty repository on github.com (no README, no license), then

    git remote add origin https://github.com/<owner>/${project.name}.git
    git push -u origin main

If `origin` already points to the right URL, skip `git remote add`; `git ls-remote origin`
checks that it is reachable.

Start ${project.name} harper approach

1. Open `docs/harper/IDEA.md` and complete it.
2. Run `/spec` to generate `SPEC.md`.
3. Review SPEC, then run `/plan`.
4. Start `/kit` /`/build` cycles, verify gates, iterate.

> Attachments in CLike are **supportive** only. Core docs from `docs/harper/` are **always** included in context.