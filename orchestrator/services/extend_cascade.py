"""`/idea --extend`: the release cascade of the extend phase (IDEA → SPEC → PLAN delta).

`/extend` (plan mode) appends REQs to the plan. `/idea --extend` (cascade mode) evolves a project to
its next release: the release inputs are merged into IDEA, SPEC and TECH_CONSTRAINTS, and the
PLAN receives the delta — new REQs typed ADDED / MODIFIED / REMOVED — while every delivered REQ
stays read-only. The rules live here once, for the cloud prompt and the local-agent package; the
extension checks the result deterministically (extensions/vscode/extend-guard.js).
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional

CHANGE_TYPES = ("ADDED", "MODIFIED", "REMOVED")
CASCADE_EXTRA_WRITE_ROOTS = ["docs/harper/TECH_CONSTRAINTS.yaml"]
# /adopt also writes the project's run guide and integrates the root README (every existing section kept)
ADOPT_EXTRA_WRITE_ROOTS = ["README.md", "docs/harper/HOWTO_RUN.md"]


def extra_write_roots(cascade: Optional[Dict[str, Any]]) -> List[str]:
    if not cascade:
        return []
    adopt = str(cascade.get("mode") or "").lower() == "adopt"
    return CASCADE_EXTRA_WRITE_ROOTS + (ADOPT_EXTRA_WRITE_ROOTS if adopt else []) + delta_outputs(cascade)


PATCH_FILES = (
    "docs/harper/plan.patch.json",
    "docs/harper/PLAN.patch.md",
    "docs/harper/SPEC.patch.md",
    "docs/harper/IDEA.patch.md",
)


def patch_rules(*, local_agent: bool) -> List[str]:
    """How /extend, /idea --extend and /adopt change the documents that grow with each release (P7): by patch,
    merged by CLike (extensions/vscode/harper-patch.js). Written back whole, a large plan.json or PLAN.md is cut
    off by the model's output limit and loses REQs. One text for the cloud prompt and the local-agent package."""
    return [
        "Patches, never whole documents: IDEA.md, SPEC.md, PLAN.md and plan.json grow with every release and are "
        "never written back whole (a cut-off file loses REQs). Write only what is new or changes, in these files; "
        "CLike merges them into the documents after the run:",
        "docs/harper/plan.patch.json — a JSON object: {\"reqs\": [each new REQ, complete, in the plan.json shape], "
        "\"set\": {top-level fields whose value changes, e.g. \"release\"}, \"append\": {top-level list fields: "
        "[the entries to add]}}. Never repeat an existing REQ. CLike recounts the snapshot.",
        "docs/harper/PLAN.patch.md, docs/harper/SPEC.patch.md, docs/harper/IDEA.patch.md — only what is new, each "
        "line under the heading of the section it belongs to, as the document writes it: under a heading the "
        "document has, your lines are added to that section (lines it already has are skipped; table rows go after "
        "its last row); sub-headings below it are merged the same way; a new heading goes at the end of its parent "
        "section, or of the document. Give the parent heading when a heading repeats in the document (e.g. "
        "## Use Cases, then ### UC-07 — …). Nothing is replaced or deleted: a statement that changes gets a new line "
        "(e.g. `superseded in vN: <new statement>`). CLike rewrites PLAN.md's snapshot and REQ-IDs table from "
        "plan.json.",
        "A document that does not exist yet: its patch is the whole document.",
        *(["You may instead edit IDEA.md, SPEC.md, PLAN.md and plan.json in place with your edit tool; never rewrite "
           "one whole with a write."] if local_agent else []),
    ]


def extend_options(payload: Dict[str, Any]) -> Dict[str, Any]:
    opts = payload.get("extend") if isinstance(payload.get("extend"), dict) else {}
    return dict(opts or {})


def cascade_options(payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """The cascade options of an extend payload (a release cascade, or the adoption of an existing project:
    both write IDEA, SPEC, PLAN and TECH_CONSTRAINTS in one run), or None for the plan-only /extend."""
    opts = extend_options(payload)
    return opts if str(opts.get("mode") or "").lower() in ("cascade", "adopt") else None


def cascade_title(opts: Dict[str, Any]) -> str:
    return "Adoption of an existing project (/adopt)" if str(opts.get("mode") or "").lower() == "adopt" else "Release cascade (/idea --extend)"


def adopt_rules(opts: Dict[str, Any]) -> List[str]:
    """/adopt: the Harper documents of a project CLike did not create, as it is (docs/adopt.md)."""
    areas = opts.get("areas") if isinstance(opts.get("areas"), list) else []
    shown = "; ".join(
        f"{a.get('name')} (root {a.get('root')}, baseline {a.get('baseline_req')})" for a in areas if isinstance(a, dict)
    ) or "the repository root"
    survey = str(opts.get("survey_report") or "docs/harper/ADOPT_<date>.md")
    return [*_adopt_core_rules(shown, survey), *adopted_before_rules(opts)]


def adopted_before_rules(opts: Dict[str, Any]) -> List[str]:
    """/adopt --area of a second area: the documents already describe the areas adopted before."""
    earlier = [str(a) for a in (opts.get("adopted_before") or []) if str(a or "").strip()]
    if not earlier:
        return []
    names = ", ".join(earlier)
    return [
        f"Areas adopted before: {names}. docs/harper/ already describes them (IDEA, SPEC with its use cases, "
        "TECH_CONSTRAINTS, PLAN and plan.json with their REQs, their lane guides, HOWTO_RUN) and the README already "
        "carries CLike's sections: this run ADDS the new area to them — it never rewrites them from scratch.",
        f"Keep: every heading, every REQ and every statement about {names} stays as it is, with its label. "
        "Add: the new area's capabilities, interfaces, use cases, stack, REQs, lane guide and HOWTO_RUN section, "
        "next to the earlier ones. Replace only (a) a project-wide statement the new area makes wrong or "
        "incomplete (the areas, the architecture, the contracts between areas, a cross-area journey, the counts of "
        "the coverage tables) and (b) an (open) or (declared) point the new area's code now answers — relabel it "
        "(observed) with the file that shows it. Never drop an earlier statement: when the new code contradicts one, "
        "keep it and add a note. TECH_CONSTRAINTS changes only by addition.",
        "README: CLike's own sections (badges, summary, Areas, Architecture, Requirements Coverage, Known Limitations, "
        "Next Steps, Made with CLike) are updated in place for the new area; every line of the team's own README "
        "stays word for word.",
        "Report: in the EXTEND report add a section 'Changes to the earlier adoption' listing each statement replaced "
        "or relabelled (file, before → after, why) — empty when nothing was replaced.",
    ]


def _adopt_core_rules(shown: str, survey: str) -> List[str]:
    return [
        "Adoption: write the Harper documents of this project AS IT IS — nothing is designed, nothing is invented. "
        "The truth of what exists is the code, its tests and git; documents (README, docs/, ADRs, howtos, tutorials, "
        "the API/event/tool contracts, CHANGELOGs, AGENTS.md / CLAUDE.md, backlogs and decision records in docs/inputs/) "
        "are declarations to reconcile with the code.",
        f"Areas (from .clike/project.json): {shown}. The survey, the baseline (the tests each area already runs, "
        f"and their result in the eval sandbox) and the git history per area are in {survey}: read it first.",
        "Sources, in this order: (1) docs/harper/CODEMAP.md — the complete inventory CLike extracted from the code, "
        "per area: modules and public symbols, entry points, routes, calls to other areas, contracts, configuration, "
        "tests; a capability it does not show is not in the code; (2) the code itself — the key files given (or the "
        "repository, for a local agent) and the project memory, which holds the code and the documentation by path; "
        "(3) git — features and fixes per area: what was built and when, observed only when the code map or the tests "
        "show it; (4) the documents. Without git, the code and the documents; without documents, the code alone.",
        "Interactions: from the routes, the calls to other areas (client, method, path), the references between areas "
        "and the contracts, write who calls whom, on which protocol and interface, and each area's role and "
        "responsibilities — in SPEC (interfaces) and in the README (architecture).",
        "Label every statement you derive: (observed) found in code or tests, (declared) written in a document and not "
        "verified in code, (open) unknown or undecided — a question for the owner. Never turn an open point into a default.",
        "IDEA.md: vision, users, outcomes and scope as the documents state them; decisions already taken (decision "
        "records) under Decisions; what nobody wrote stays open.",
        "SPEC.md: the canonical SPEC sections with what exists — capabilities per area, interfaces (the contracts between "
        "areas), data, security, operations, non-functional requirements — and ## Use Cases: the end-to-end journeys "
        "the howtos, tutorials and tests show (UC-nn with numbered steps UC-nn.n, errors, prerequisites), across areas "
        "when they cross them.",
        "TECH_CONSTRAINTS.yaml: the stacks, runtime versions, frameworks, infrastructure and conventions observed per area.",
        "plan.json and PLAN.md: the baseline REQs exist already (one per area, status done, origin adopted: its LTC runs "
        "the area's own checks) — keep them unchanged. Add one REQ per capability per area (not per file, no history): "
        "\"area\": the area name, \"origin\": \"adopted\", acceptance in (observed) terms; status \"done\" with "
        "\"covered_by\": the area's baseline REQ when the capability is in the code and the area's tests cover it, "
        "status \"open\" when it is documented or planned but not found, or found without tests. Work still to do in "
        "a backlog becomes open REQs with \"origin\": \"import:backlog:<id>\", its acceptance and its blockers as "
        "readiness questions. A journey across areas is a REQ with the areas it touches. Every REQ lists in "
        "\"covers\" the use-case steps of the SPEC it realizes (UC-nn.n), so that every step is in a REQ.",
        "Lane guides: one docs/harper/lane-guides/<area>.md per area from its AGENTS.md / CLAUDE.md and its observed "
        "conventions (layout, commands, tests, style), so every KIT follows them.",
        "Report: the EXTEND report file is the adoption analysis — the capability → files → tests map per area, the "
        "reconciliation (declared and found; declared and not found; found and not declared), the open questions, the "
        "risks. CLike appends its own verification.",
        "docs/harper/HOWTO_RUN.md: how to set up, run and test the project as it is, area by area — prerequisites and "
        "runtime versions, the setup / run / test / lint commands from its Makefile, scripts, manifests and CI (each "
        "with the area folder it runs in), configuration files and environment variables by name only, the local "
        "services it needs. Only commands backed by a file of the repository; what cannot be run locally is said so.",
        "README.md (repository root): integrate the existing README, never replace it — every existing heading stays, "
        "with its content, in its order, and every existing line stays word for word (where the code contradicts a "
        "line, keep it and add a note right after it, and say so in the report; a README that loses a line is put "
        "back). Add CLike's "
        "release-grade presentation as finalize does: a badge row after the H1 (status adopted, the CLike badge linked "
        "to https://github.com/authenticfake/clike, the Harper badge \"adopt\" linked to "
        f"{survey}), a short summary blockquote, and the sections it lacks — Project Overview, Areas (a table: area, "
        "root, stack, runtime, commands), Architecture (the areas and the contracts between them), Requirements "
        "Coverage (the baseline REQs and the capability REQs, done / open), How to Run and How to Test (pointing to "
        "docs/harper/HOWTO_RUN.md), Known Limitations, Next Steps, and last Made with CLike (adopted with CLike, "
        "evolving through the Harper process; links to docs/harper/ and the reports). No badge claims eval or gate "
        "results the baseline did not produce. No README of an area is changed.",
        "Write only docs/harper/ (the files above) and the root README.md. Never change the project's code, tests, "
        "scripts, CI, the areas' README files or docs/.",
    ]


def context_phases(payload: Dict[str, Any], phase: str) -> List[str]:
    """Phases whose context sources this run reads: the cascade does the work of idea, spec and plan."""
    return [phase, "idea", "spec", "plan"] if phase == "extend" and cascade_options(payload) else [phase]


def cascade_rules(opts: Dict[str, Any]) -> List[str]:
    if str(opts.get("mode") or "").lower() == "adopt":
        return adopt_rules(opts)
    release = str(opts.get("release") or "the next release")
    baseline = str(opts.get("baseline") or "the current release")
    report = "docs/harper/EXTEND_<YYYY-MM-DD>_<FIRST_REQ>_<LAST_REQ>.md"
    return [
        f"Release cascade: evolve the project from {baseline} (everything IDEA, SPEC, PLAN and plan.json "
        f"say now, delivered and verified) to {release}. Continuity first: what {baseline} delivers keeps "
        "working unless the input explicitly changes it.",
        f"Inputs: the attachments and the context sources marked `release {release}` are the new needs. "
        "Sources of earlier releases are history: they explain what exists, they are never new requirements. "
        "Read the source code of the areas the new needs touch (read-only) when you can, so the delta is "
        "grounded in the code that exists.",
        "Merge, never regenerate. IDEA.md, SPEC.md and TECH_CONSTRAINTS.yaml keep every section and "
        f"statement of earlier releases. Add {release} content inside the canonical sections it belongs to, "
        f"marked `({release})`, plus one section `## Release {release}` with goals, scope, out of scope and "
        "the decisions the input states. A statement the input changes stays, marked "
        f"`superseded in {release}: <new statement>`. TECH_CONSTRAINTS.yaml changes only by addition.",
        f"SPEC.md: new capabilities, interfaces, data, integrations, non-functional requirements and "
        f"acceptance of {release} merged into the relevant sections (no appended 'Extension Scope'); the "
        "acceptance of delivered REQs is unchanged.",
        f"SPEC.md `## Use Cases` (as /spec writes them): every journey {release} adds or changes is a use case "
        "`### UC-nn — <name>` with numbered steps `UC-nn.1`, `UC-nn.2`… (actor action → system response, "
        "interface, data read/written; sign-in, expiry, denials, empty states, retries included), alternate and "
        "error flows, the data path, postconditions and Prerequisites. A changed journey updates its use case "
        f"(steps marked `({release})`, replaced steps `superseded in {release}`); a new one continues the UC "
        "numbering. A SPEC without the section gets it, with at least the journeys this release touches. "
        f"Every step of a {release} use case is covered by a {release} REQ (`covers: [\"UC-nn.n\" | \"UC-nn\"]` "
        "in plan.json) or by a delivered REQ that already does it.",
        "plan.json: existing REQs are read-only (CLike restores any change). New REQs continue the ID "
        f"sequence, status `open`, and carry `release: \"{release}\"`, `change` (ADDED | MODIFIED | "
        f"REMOVED) and `origin: \"extend:<report file name>\"`. Prefer ADDED REQs that extend an existing "
        "seam (a new adapter behind a port, a new step in an existing flow) over MODIFIED ones.",
        "MODIFIED (changes behavior a delivered REQ verifies): `amends: [\"REQ-x\"]`; acceptance restates in "
        "full every criterion it changes; `supersedes: [{\"check\": \"REQ-x#<check id from "
        "runs/kit/REQ-x/ci/LTC.json, or test id>\", \"reason\": \"...\"}]` names exactly the checks that stop "
        "holding — always with the REQ prefix, a test too (e.g. `REQ-016#test/v2/login.test.tsx::restores the "
        "workspace`). A delivered test that pins a complete list or the latest item the new REQ extends (the "
        "last migration or schema version, the set of routes, services, files or menu entries) stops holding "
        "too: name it, and the REQ that extends it is MODIFIED. `unchanged: [...]` names what REQ-x keeps doing. "
        "A MODIFIED REQ that changes a default behind a setting and keeps the old behavior selectable (a new "
        "default UI theme, the old one by configuration) declares `regression_env: {\"SETTING\": \"old value\"}`: "
        "the delivered REQs' unchanged tests run under it in the regression, and the REQ's own checks prove the "
        "new default (plain settings only, never credentials). "
        "REMOVED (retires a capability): "
        "`retires: [\"REQ-x\"]` with acceptance proving the removal. A REQ that is `in_progress` is never amended.",
        f"PLAN.md: keep every existing REQ section; add a `## Release {release}` section with the new REQs in "
        "the same per-REQ format. The sections that index every REQ (REQ-IDs table, dependency graph, test "
        "strategy, KIT readiness, milestones) list the new REQs too, appended after the delivered ones. "
        "snapshot counts match the REQs. Bounded, testable REQs; new REQs may depend on delivered ones.",
        "Shared files (composition roots, test runner configs, compose files, manifests, .env.example) are "
        "extended by new REQs, never rewritten: say so in their acceptance where relevant.",
        "Open questions: a decision the input leaves open that a REQ needs (provider, licensing, privacy, "
        "credentials, budget) is listed in the report with the REQs it blocks; never invent a default the "
        "input does not state.",
        f"Report {report}: release and baseline; input sources by role; IDEA, SPEC and TECH_CONSTRAINTS "
        "changes (sections added or changed, and why); the delta table (REQ, change, title, amends / retires "
        "/ supersedes, dependsOn); impact on delivered REQs (areas and files touched); behaviors that stay "
        "unchanged; open questions; risks. CLike appends its own verification section.",
        *release_inputs_rules(opts),
        *companion_rules(opts),
        *area_rules(opts),
    ]


INPUT_DELTA_SECTIONS = ("Requirements", "Edge cases", "Journeys", "Test scenarios", "Decisions", "Coverage")


def release_inputs_rules(opts: Dict[str, Any]) -> List[str]:
    """The release's delta of the project inputs /idea wrote (docs/harper/inputs/): /spec, /plan and the next
    cascades read them first, so a release they do not list is invisible to them. One delta file per release —
    the base files stay as /idea wrote them, and the delta fits the output of every executor."""
    path = str(opts.get("inputs_delta") or "").strip()
    if not path:
        return []
    release = str(opts.get("release") or "the release")
    sections = ", ".join(f"`## {name}`" for name in INPUT_DELTA_SECTIONS)
    return [
        f"Project inputs: write `{path}`, the {release} delta of the structured inputs in docs/harper/inputs/ (the "
        f"base files and the RELEASE_v*.md of earlier releases stay unchanged). Sections, in this order: {sections}; "
        "a section with nothing for this release says `No change`. Same rules as /idea: tables, one testable "
        "statement per requirement with its rule, values and source (file § section); edge cases derived per area "
        "with concrete observable results; open decisions never turned into defaults.",
        "IDs: a new item continues the numbering after the highest ID of its kind in docs/harper/inputs/ (base files "
        "and earlier releases; never reuse one). A changed item keeps its ID, with `changed in "
        f"{release}: <new statement>`; a removed one is `withdrawn in {release}`. `## Coverage` maps every section of "
        f"the {release} sources to the IDs that cover it. The {release} REQs and SPEC statements cite these IDs.",
    ]


def companion_rules(opts: Dict[str, Any]) -> List[str]:
    """A project with BMAD/UX companions (docs/harper/bmad/, docs/harper/ux/): every later phase still reads
    them — the KIT too, ux/ as its UI reference — so a release that leaves them as they were builds on the
    previous release's product, architecture and screens. The release writes their delta, one file per
    companion folder, never a rewrite of the companions (they can be far larger than one output)."""
    deltas = [d for d in (opts.get("companions") or []) if isinstance(d, dict) and d.get("delta") and d.get("files")]
    if not deltas:
        return []
    release = str(opts.get("release") or "the release")
    lines = [
        f"Companion documents (BMAD/UX): for each delta below write the file with one `## <companion path>` "
        f"section per listed companion, holding what {release} adds or changes in that document, in the "
        "document's own form (new or changed epics, stories and their acceptance, decisions, components and "
        "boundaries, screens, states, journeys), citing the new REQ IDs; `No change: <why>` when the release does "
        "not touch it. Never repeat unchanged content and never edit the companions themselves.",
    ]
    for delta in deltas:
        files = []
        for item in delta["files"]:
            if not isinstance(item, dict) or not item.get("path"):
                continue
            outline = [str(h) for h in (item.get("outline") or []) if str(h).strip()][:30]
            files.append(f"{item['path']}" + (f" (sections: {'; '.join(outline)})" if outline else ""))
        if files:
            lines.append(f"`{delta['delta']}` covers: " + " | ".join(files))
    return lines if len(lines) > 1 else []


def delta_outputs(opts: Optional[Dict[str, Any]]) -> List[str]:
    """The delta files a cascade writes besides IDEA, SPEC, PLAN and the report."""
    if not opts:
        return []
    out = [str(opts.get("inputs_delta") or "").strip()]
    out += [str(d.get("delta") or "").strip() for d in (opts.get("companions") or []) if isinstance(d, dict)]
    return [p for p in out if p]


def area_rules(opts: Dict[str, Any]) -> List[str]:
    """A project of areas (.clike/project.json): every new REQ names its area; a new module is declared once.
    A project without areas gets no rule (the cascade is as before)."""
    areas = [a for a in (opts.get("areas") or []) if isinstance(a, dict) and a.get("name")]
    if not areas:
        return []
    shown = "; ".join(f"{a.get('name')} (root {a.get('root')})" for a in areas)
    return [
        f"Areas of the project (.clike/project.json): {shown}. Every new REQ names the area it changes: "
        "`\"area\": \"<name>\"`, or `\"areas\": [\"<a>\", \"<b>\"]` for a journey across areas. An input that extends "
        "an existing module works in its area, through its existing seams and contracts; the interfaces between "
        "areas it changes are in SPEC (interfaces) and in the REQs of both areas.",
        "A new module is a new area: its folder at the repository root (a sibling of the others, never inside "
        "one), the stack and conventions of the closest existing area unless the input says otherwise. The first "
        "REQ of the new area declares it once: `\"area\": \"<name>\"`, `\"new_area\": {\"root\": \"<folder>\", "
        "\"source\": [\"<folder>/src\"], \"tests\": [\"<folder>/tests\"], \"commands\": {\"setup\": \"...\", "
        "\"check\": \"...\", \"test\": \"...\"}}` (the commands the area's own Makefile or manifest will run, as the "
        "other areas do); its scaffold — manifest, check command, tests, CI workflow when the others have one — is "
        "part of that REQ's acceptance. CLike registers the new area in .clike/project.json.",
        "SPEC and the lane guides: a new area gets its section in SPEC (capabilities, interfaces with the other "
        "areas) and, when its conventions differ, docs/harper/lane-guides/<area>.md.",
    ]


def cloud_extend_section(payload: Dict[str, Any]) -> str:
    """The extend options for the cloud prompt (plan mode and cascade)."""
    opts = extend_options(payload)
    if not opts:
        return ""
    cascade = cascade_options(payload)
    lines = ["## EXTEND REQUEST"]
    for key, label in (("anchorReq", "anchor"), ("explicitReq", "requested REQ id"), ("rawInput", "request"),
                       ("release", "target release"), ("baseline", "baseline release")):
        value = str(opts.get(key) or "").strip()
        if value:
            lines.append(f"- {label}: {value}")
    if opts.get("fromAttachment"):
        lines.append("- source: the attachments of this run")
    if cascade:
        lines += ["", f"### {cascade_title(cascade)}", *[f"- {rule}" for rule in cascade_rules(cascade)]]
        deltas = delta_outputs(cascade)
        lines += ["- Return the patches docs/harper/IDEA.patch.md, docs/harper/SPEC.patch.md, docs/harper/PLAN.patch.md "
                  "and docs/harper/plan.patch.json (rules below), the EXTEND report complete, and "
                  "docs/harper/TECH_CONSTRAINTS.yaml complete when it changes."
                  + (f" Also the release deltas: {', '.join(deltas)}." if deltas else "")
                  + (" Also docs/harper/TECH_CONSTRAINTS.yaml, docs/harper/HOWTO_RUN.md, the lane guides and the root "
                     "README.md (the existing one, integrated), each complete." if str(cascade.get("mode") or "").lower() == "adopt" else "")]
        lines += adopt_documents(cascade)
    lines += ["", "### Document patches", *[f"- {rule}" for rule in patch_rules(local_agent=False)]]
    return "\n".join(lines)


def adopt_documents(opts: Dict[str, Any], limit: int = 400000) -> List[str]:
    """/adopt on cloud: the survey report, the agent context files and the READMEs the extension read (a local
    agent reads the repository itself); the rest of the documentation is in the project memory."""
    if str(opts.get("mode") or "").lower() != "adopt":
        return []
    docs = [d for d in (opts.get("documents") or []) if isinstance(d, dict) and str(d.get("text") or "").strip()]
    # the README and the run guide are returned integrated: given whole, before the budget counts the rest
    whole = [d for d in docs if d.get("integrate")]
    head: List[str] = []
    for d in whole:
        head += ["", f"### Document to integrate: {str(d.get('path') or '').strip()}", "", str(d.get("text")).rstrip()]
    if head:
        head = ["", "### Documents to integrate (return each whole: every existing line kept, CLike's sections added "
                "or updated)"] + head
    out: List[str] = []
    used = 0
    for d in [d for d in docs if not d.get("integrate")]:
        text = str(d.get("text"))
        if used + len(text) > limit:
            break
        used += len(text)
        out += ["", f"### Project document: {str(d.get('path') or '').strip()}", "", text.rstrip()]
    return head + ((["", "### Project documents (read-only: describe them, never rewrite them)"] + out) if out else [])
