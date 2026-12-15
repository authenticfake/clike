# Phase services (SPEC/PLAN/KIT) orchestrating prompts, evals and runs.
# Iterations: each call may update documents and re-run gates.
# Branching (future): for KIT change-requests, create feature branches per request.
# Phase services (SPEC/PLAN/KIT/BUILD) orchestrating routing and gateway calls.
from __future__ import annotations

from typing import Dict, Any, Optional, List
import json
import os
import logging
import time
import uuid
import re
from pathlib import Path

import httpx
import yaml

from config import runs_dir, settings
from services.utils import GATEWAY_URL
from services.llm_contracts import resolve_llm_selection

from services.repository_manifest import (
    build_req_promotion_manifest,
    build_repo_access_manifest,
    build_repo_structure_evidence,
    build_repo_composition_manifest,
)
from services.capabilities import (
    build_capability_context,
    build_capability_coverage,
    build_capability_metadata_map,
    build_selected_capability_context,
    enrich_plan_json_text,
)
from services.context_envelope import build_context_envelope
from services.extend_cascade import cascade_options, context_phases, extend_options
from services.execution_policy import (
    normalize_execution_preference,
    resolve_execution_policy,
)
from services.quality_context import build_quality_context
from services.context_sources import (
    append_context_sources_to_messages,
    attach_context_sources_to_local_package,
    resolve_context_sources,
)
from services.local_agent_package import (
    build_document_phase_local_agent_package,
    build_eval_local_agent_package,
    build_extend_local_agent_package,
    build_finalize_local_agent_package,
    build_kit_local_agent_package,
    resolve_local_executor,
)
from services.methodologies import ensure_bmad_skill_context, resolve_methodology_context
from services.methodologies.errors import ClikeSelectedCapabilitiesMissingError
from services.methodologies.active_output_contract import (
    build_active_output_contract as build_orchestrator_active_output_contract,
)
from services.methodologies.companion_collector import (
    CompanionArtifactCollector,
    companion_core_blob_key,
)
from utils.namespace_paths import (
    is_python_runtime_context,
    materialize_repo_path,
    namespace_materialization_context,
    python_module_boundary_to_package_path,
)
from services import gateway_http
from services.phase_context import PhaseContext
from services.cloud_prompt.messages import compose_phase_messages
from utils.safe_paths import resolve_within, validate_req_id
from services import gate_integrity, quality_configs
from services.kit_format import autofix_kit_files
from services.methodologies.quality_contracts import (
    evaluate_lane_guide_structure,
    evaluate_plan_json_structure,
    evaluate_spec_quality,
)
log = logging.getLogger("service.router")

_KIT_PHASE_SEQUENCE: List[str] = [
    # acceptance-first KIT: tests + eval profile from SPEC/PLAN, locked before any code
    "acceptance",
    "kit",
    "integrity_eval",
    "promotion_hardener",
    "promotion_eval",
]


class GatewayUpstreamError(RuntimeError):
    """Non-2xx answer from the gateway. The message keeps the historical format
    ("Gateway upstream error <status>: <detail>"); ``status``/``code``/``detail`` let the app map it."""

    def __init__(self, status: int, detail: str, code: str | None = None):
        super().__init__(f"Gateway upstream error {status}: {detail}")
        self.status = status
        self.detail = detail
        self.code = code


# The gateway's own model-call timeout per phase (gateway routes/harper.py): the orchestrator waits a
# little longer, never less (a /idea or a KIT stopped here kept running and billing there).
_GATEWAY_PHASE_TIMEOUT_S = {"idea": 1800.0, "kit": 1800.0, "acceptance": 1800.0, "spec": 1000.0, "plan": 1000.0, "finalize": 1000.0}


def gateway_timeout_s(phase: Any) -> float:
    """Seconds the orchestrator waits for the gateway: TIMEOUT, at least the phase's own budget + 60 s."""
    base = float(os.environ.get("TIMEOUT", 980.0))
    own = _GATEWAY_PHASE_TIMEOUT_S.get(str(phase or "").strip().lower())
    return max(base, own + 60.0) if own else base


async def _post_json(path: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    base_url = str(GATEWAY_URL or "").rstrip("/")
    rel_path = "/" + str(path or "").lstrip("/")
    url = f"{base_url}{rel_path}"

    start_time = time.time()

    log.info(
        "POST %s phase=%s core=%d atts=%d",
        url,
        payload.get("phase"),
        len(payload.get("core") or []),
        len(payload.get("attachments") or []),
    )
    if rel_path == "/v1/harper/run":
        # WP8.4: the wire core_blobs are produced by the typed PhaseContext (identical bytes and
        # order); malformed blobs fail here instead of as a gateway 422.
        payload = {**payload, "core_blobs": PhaseContext.from_payload(payload).to_core_blobs()}
    TIMEOUT = gateway_timeout_s(payload.get("phase"))
    # Shared pooled client with connect retries (WP7.12).
    r = await gateway_http.post(url, json=payload, timeout=TIMEOUT)
    elapsed_time = time.time() - start_time
    log.info("POST phase=%s elapsed=%.3fs", payload.get("phase"), elapsed_time)
    try:
        r.raise_for_status()
    except httpx.HTTPStatusError as exc:
        body_text = ""
        structured_body: Dict[str, Any] | None = None
        try:
            body_text = r.text
        except Exception:
            body_text = "<unavailable>"
        try:
            parsed = r.json()
            if isinstance(parsed, dict):
                structured_body = parsed
                detail = parsed.get("detail")
                if isinstance(detail, dict):
                    structured_body = detail
        except Exception:
            structured_body = None

        if (
            isinstance(structured_body, dict)
            and structured_body.get("error_code") == "invalid_canonical_artifact"
        ):
            log.warning(
                "Gateway returned structured validation failure status=%s url=%s",
                r.status_code,
                url,
            )
            structured_body.setdefault("ok", False)
            structured_body.setdefault("phase", payload.get("phase"))
            structured_body.setdefault("files", [])
            structured_body.setdefault("partial_files", [])
            structured_body.setdefault("diagnostic_files", structured_body.get("partial_files") or [])
            structured_body.setdefault("warnings", [])
            structured_body.setdefault("errors", [])
            structured_body.setdefault("runId", payload.get("runId"))
            return structured_body

        log.error(
            "Gateway error status=%s url=%s body=%s",
            r.status_code,
            url,
            body_text[:2000],
        )

        detail = body_text[:2000] if body_text else str(exc)
        code = None
        if isinstance(structured_body, dict):
            code = structured_body.get("code")
            if structured_body.get("message"):
                detail = str(structured_body["message"])
        raise GatewayUpstreamError(r.status_code, detail, code) from None

    return r.json()  
async def _post_phase_run(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Run a phase on the gateway with the messages composed here (WP8.7).

    The Harper domain (phase system prompt, context selection, output checklist) is composed by
    the orchestrator; the gateway adds RAG material and chat history and calls the provider.
    """
    composed = compose_phase_messages(payload)
    # Project context sources (.clike/context.yaml) of this phase; not for its sub-runs
    # (integrity eval, hardener, promotion eval), which carry another phase name.
    context_sources = payload.get("context_sources") or {}
    run_phase_name = str(payload.get("phase") or "").lower()
    # the acceptance stage of an acceptance-first KIT is the KIT's own work: it reads the KIT's sources
    if context_sources.get("phase") == run_phase_name or (run_phase_name == "acceptance" and context_sources.get("phase") == "kit"):
        composed = append_context_sources_to_messages(composed, context_sources)
    _check_cloud_budget(payload, composed)
    body = {k: v for k, v in payload.items() if k != "context_sources"}
    return await _post_json("/v1/harper/run", {**body, "composed_messages": composed})


def _check_cloud_budget(payload: Dict[str, Any], composed: List[Dict[str, Any]]) -> None:
    """Refuse, with sizes, a cloud run that cannot fit, instead of overflowing the model silently.

    Prompt: CLIKE_CLOUD_MAX_PROMPT_CHARS (default 600k chars, ~150k tokens). A release cascade
    returns IDEA, SPEC, PLAN and plan.json whole: CLIKE_CLOUD_MAX_OUTPUT_CHARS (default 240k chars,
    ~60k tokens) bounds what it must write back."""
    prompt_chars = sum(len(str(msg.get("content") or "")) for msg in composed)
    max_prompt = int(os.getenv("CLIKE_CLOUD_MAX_PROMPT_CHARS", "600000") or 600000)
    phase = str(payload.get("phase") or "")
    if prompt_chars > max_prompt:
        raise GatewayUpstreamError(
            413,
            f"the {phase} context is {prompt_chars} chars (~{prompt_chars // 4} tokens), over the cloud budget of "
            f"{max_prompt} chars: run it with a local agent (Codex / Claude Code / OpenCode), which reads the workspace "
            "instead of receiving it, or raise CLIKE_CLOUD_MAX_PROMPT_CHARS for a model with a larger context.",
            "cloud_context_too_large",
        )
    if phase == "extend" and cascade_options(payload):
        docs = payload.get("core_blobs") or {}
        output_chars = sum(len(str(v or "")) for k, v in docs.items()
                           if str(k).rsplit("/", 1)[-1] in {"IDEA.md", "SPEC.md", "PLAN.md", "plan.json"})
        max_output = int(os.getenv("CLIKE_CLOUD_MAX_OUTPUT_CHARS", "240000") or 240000)
        if output_chars > max_output:
            raise GatewayUpstreamError(
                413,
                f"/idea --extend must return IDEA, SPEC, PLAN and plan.json whole ({output_chars} chars, ~{output_chars // 4} "
                f"tokens), over what a cloud model can write back ({max_output} chars): run it with a local agent "
                "(Codex / Claude Code), which edits the files in place.",
                "cloud_context_too_large",
            )


async def _normalize_message(msg: Dict[str, Any]) -> Dict[str, Any]:
    # --- Messages normalization ---
    raw_msgs = msg.get("messages") or []
    norm_msgs = []
    for m in raw_msgs:
        if m is None:
            continue
        # Supports: Pydantic model, object with .dict(), or already a dict
        if hasattr(m, "model_dump"):
            d = m.model_dump()
        elif hasattr(m, "dict"):
            d = m.dict()
        elif isinstance(m, dict):
            d = m
        else:
            # ignore non-conforming elements
            continue

        role = d.get("role")
        content = d.get("content")
        if isinstance(role, str) and isinstance(content, str):
            norm_msgs.append({"role": role, "content": content})

    if norm_msgs:
        msg["messages"] = norm_msgs
    else:
        # if empty, remove it to let the gateway compose the default
        msg.pop("messages", None)
    return dict(msg)


def _normalize_requested_kit_phases(kit_options: Dict[str, Any]) -> List[str]:
    raw = list((kit_options or {}).get("phases") or [])
    if not raw:
        return ["kit"]

    normalized: List[str] = []
    seen = set()

    for item in raw:
        phase_name = str(item or "").strip().lower()
        if not phase_name:
            continue
        if phase_name not in _KIT_PHASE_SEQUENCE:
            raise ValueError(
                f"Unsupported /kit phase '{phase_name}'. Allowed: {', '.join(_KIT_PHASE_SEQUENCE)}"
            )
        if phase_name not in seen:
            normalized.append(phase_name)
            seen.add(phase_name)

    if not normalized:
        return ["kit"]

    if "acceptance" in seen and len(seen) > 1:
        raise ValueError("The /kit 'acceptance' stage runs alone: lock its tests, then run the code KIT.")

    # Always execute in canonical order, regardless of input order.
    ordered = [p for p in _KIT_PHASE_SEQUENCE if p in seen]
    return ordered or ["kit"]


def _load_existing_req_candidate_artifacts(req_id: str) -> List[Dict[str, Any]]:
    existing = _collect_existing_req_candidate_files(req_id)
    artifacts: List[Dict[str, Any]] = []

    for path in sorted(existing.keys()):
        artifacts.append(
            {
                "path": path,
                "content": existing[path],
                "encoding": "utf-8",
            }
        )

    return artifacts

def _collect_existing_req_candidate_files(req_id: str) -> Dict[str, str]:
    runs: Path = runs_dir()
    base = runs / "kit" / req_id
    log.info("collecting files from %s,  exists=%s, is_dir=%s", base, base.exists(), base.is_dir())
    if not base.exists() or not base.is_dir():
        return {}
    
    out: Dict[str, str] = {}
    for sub in ("src", "test", "docs", "ci"):
        root = base / sub
        if not root.exists() or not root.is_dir():
            continue

        for path in root.rglob("*"):
            if not path.is_file():
                continue
            rel = path.as_posix()
            try:
                out[rel] = path.read_text(encoding="utf-8")
            except Exception:
                # Skip unreadable files; normalization should remain best-effort on text artifacts.
                continue

    return out

def _detect_req_path_mismatch(
    req_id: str,
    files: List[Dict[str, Any]],
) -> List[str]:
    expected_prefix = f"runs/kit/{req_id}/"
    blockers: List[str] = []

    for item in files or []:
        path = str(item.get("path") or "").strip()
        if not path:
            continue
        if not path.startswith(expected_prefix):
            blockers.append(
                f"REQ {req_id} received out-of-target file path: {path}"
            )

    return blockers

def _collect_candidate_file_artifacts_from_output(out: Dict[str, Any], req_id: str) -> List[Dict[str, Any]]:
    files = out.get("files") or []
    target_prefix = f"runs/kit/{req_id}/"
    collected: List[Dict[str, Any]] = []

    for item in files:
        path = str(item.get("path") or "").strip()
        if not path:
            continue
        if not path.startswith(target_prefix):
            continue
        collected.append(dict(item))

    return collected

def _filter_req_stage_files(files: List[Dict[str, Any]], req_id: str) -> List[Dict[str, Any]]:
    target_prefix = f"runs/kit/{req_id}/"
    out: List[Dict[str, Any]] = []

    for item in files or []:
        path = str(item.get("path") or "").strip()
        if not path.startswith(target_prefix):
            continue
        out.append(dict(item))

    return out


def _load_plan_json_from_core_blobs(core_blobs: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if not core_blobs:
        return None

    for name, content in core_blobs.items():
        key = str(name or "").strip().lower()
        if not key.endswith("plan.json"):
            continue
        try:
            data = json.loads(str(content or ""))
        except Exception as exc:
            log.warning("failed to parse plan.json from core_blobs[%s]: %s", name, exc)
            return None
        if isinstance(data, dict):
            return data
        return None

    return None

def _slugify_text(value: str) -> str:
    text = str(value or "").strip().lower()
    text = re.sub(r"[^a-z0-9]+", "_", text)
    text = re.sub(r"_+", "_", text).strip("_")
    return text or "req_slice"


_REPO_PATH_RE = re.compile(r"\b(?:src|test|tests)/[A-Za-z0-9_./-]+")


def _extract_repo_path_mentions(
    value: Any,
    allowed_prefixes: tuple[str, ...] = ("src/", "test/", "tests/"),
) -> List[str]:
    """
    Extract clean repository paths from natural-language PLAN fields.

    Example:
    "src/backend/modules/bandi with supporting UI in src/frontend/features/bandi"
    becomes:
    ["src/backend/modules/bandi", "src/frontend/features/bandi"]
    """
    text = str(value or "").replace("\\", "/")
    paths: List[str] = []

    for match in _REPO_PATH_RE.findall(text):
        candidate = match.strip().strip(".,;:()[]{}")
        candidate = candidate.rstrip("/")
        if not candidate:
            continue
        if allowed_prefixes and not candidate.startswith(allowed_prefixes):
            continue
        if candidate not in paths:
            paths.append(candidate)

    return paths


def _normalize_repo_path_list(
    values: Any,
    allowed_prefixes: tuple[str, ...] = ("src/", "test/", "tests/"),
) -> List[str]:
    normalized: List[str] = []

    raw_values = values if isinstance(values, list) else [values]
    for raw in raw_values or []:
        extracted = _extract_repo_path_mentions(raw, allowed_prefixes)
        if extracted:
            for path in extracted:
                if path not in normalized:
                    normalized.append(path)
            continue

        candidate = str(raw or "").strip().replace("\\", "/").strip("/")
        if candidate and candidate.startswith(allowed_prefixes) and candidate not in normalized:
            normalized.append(candidate)

    return normalized


def _infer_contract_paths(contract_like: Dict[str, Any]) -> Dict[str, Any]:
    """
    Best-effort path inference when plan.json does not provide explicit structured paths.

    Priority:
    1. explicit plan paths
    2. create_under / must_reuse
    3. architecture-aware fallback for known families
    4. otherwise let the model decide later
    """
    paths = dict(contract_like.get("paths") or {})

    raw_canonical_family = _module_identifier(paths.get("canonical_module_family"))
    raw_expected_source_roots = list(paths.get("expected_source_roots") or [])
    raw_expected_test_roots = list(paths.get("expected_test_roots") or [])
    raw_create_under = list(paths.get("create_under") or [])
    raw_must_reuse = list(paths.get("must_reuse") or [])

    title = str(contract_like.get("title") or "").strip()
    primary_outcome = str(contract_like.get("primary_outcome") or "").strip()
    lane = str(contract_like.get("lane") or "").strip().lower()
    runtime_profile = str(contract_like.get("runtime_profile") or contract_like.get("runtimeProfile") or "").strip().lower()
    track = str(contract_like.get("track") or "").strip().lower()
    acceptance_blob = " ".join(str(x) for x in (contract_like.get("acceptance") or []))
    blob = f"{title} {primary_outcome} {acceptance_blob}".lower()
    ecosystem = "python" if is_python_runtime_context(lane=lane, runtime_profile=runtime_profile, text=blob) else None

    canonical_candidates = _extract_repo_path_mentions(raw_canonical_family, ("src/",))
    canonical_family = canonical_candidates[0] if canonical_candidates else raw_canonical_family
    if canonical_family and ecosystem == "python":
        if not canonical_family.startswith("src/") and "/" not in canonical_family:
            canonical_family = "src/" + python_module_boundary_to_package_path(canonical_family)
        else:
            canonical_family = materialize_repo_path(canonical_family, ecosystem=ecosystem)

    expected_source_roots = [
        materialize_repo_path(path, ecosystem=ecosystem)
        for path in _normalize_repo_path_list(raw_expected_source_roots, ("src/",))
    ]
    expected_test_roots = [
        materialize_repo_path(path, ecosystem=ecosystem)
        for path in _normalize_repo_path_list(raw_expected_test_roots, ("test/", "tests/"))
    ]
    create_under = [
        materialize_repo_path(path, ecosystem=ecosystem)
        for path in _normalize_repo_path_list(raw_create_under, ("src/", "test/", "tests/"))
    ]
    must_reuse = [
        materialize_repo_path(path, ecosystem=ecosystem)
        for path in _normalize_repo_path_list(raw_must_reuse, ("src/",))
    ]

    # 1) Explicit path hints from create_under / must_reuse
    if not canonical_family:
        for candidate in create_under + must_reuse:
            c = str(candidate or "").strip()
            if c.startswith("src/"):
                canonical_family = c
                break

    if not expected_source_roots:
        expected_source_roots = [str(x).strip() for x in create_under if str(x).strip().startswith("src/")]

    if not expected_test_roots:
        expected_test_roots = [str(x).strip() for x in create_under if str(x).strip().startswith(("test/", "tests/"))]

    # 2) Architecture-aware fallback only when the plan strongly implies the family.
    if not canonical_family:
        if any(k in blob for k in ["adapter", "profile", "provider", "parity", "runtime mode", "runtime profile"]):
            canonical_family = "src/shared/adapters"
        elif lane == "sql" or any(k in blob for k in ["schema", "migration", "backbone", "lifecycle", "postgres", "table"]):
            canonical_family = "src/data/schema"
        elif lane == "node" or track == "frontend":
            canonical_family = f"src/frontend/features/{_slugify_text(title)}"

    if not expected_source_roots and canonical_family:
        if canonical_family == "src/shared/adapters":
            expected_source_roots = ["src/shared/adapters"]
        elif canonical_family == "src/data/schema":
            expected_source_roots = ["src/data/schema", "src/data/migrations"]
        else:
            expected_source_roots = [canonical_family]

    if not expected_test_roots and canonical_family:
        if canonical_family == "src/shared/adapters":
            expected_test_roots = ["test/shared/adapters"]
        elif canonical_family == "src/data/schema":
            expected_test_roots = ["test/data/schema"]
        elif canonical_family.startswith("src/frontend/"):
            expected_test_roots = ["test/frontend"]
        elif canonical_family.startswith("src/"):
            expected_test_roots = ["test/" + canonical_family[len("src/"):].strip("/")]

    # Backfill create_under from inferred roots when the plan did not provide explicit path directives.
    if not create_under:
        create_under = [x for x in (expected_source_roots + expected_test_roots) if str(x).strip()]

    # Backfill must_reuse from canonical family when no explicit reuse root is declared.
    if not must_reuse and canonical_family:
        must_reuse = [canonical_family]

    return {
        "create_under": create_under,
        "must_reuse": must_reuse,
        "forbidden": list(paths.get("forbidden") or []),
        "canonical_module_family": canonical_family,
        "expected_source_roots": expected_source_roots,
        "expected_test_roots": expected_test_roots,
        "namespace_materialization": namespace_materialization_context(
            main_module_boundary=contract_like.get("main_module_boundary"),
            ecosystem=ecosystem,
        ),
        "new_modules_allowed": bool(paths.get("new_modules_allowed") or paths.get("newModulesAllowed") or False),
    }

def _extract_target_contract(
    core_blobs: Dict[str, Any],
    req_id: str,
) -> Optional[Dict[str, Any]]:
    plan_data = _load_plan_json_from_core_blobs(core_blobs)
    if not plan_data:
        return None

    reqs = plan_data.get("reqs") or plan_data.get("req") or plan_data.get("requirements") or []
    target = None
    for item in reqs:
        if str(item.get("id") or "").strip() == req_id:
            target = item
            break

    if not target:
        return None

    raw_paths = dict(target.get("paths") or {})
    mandatory_tests = dict(target.get("mandatoryTests") or target.get("mandatory_tests") or {})
    kit_minimum = dict(target.get("kitMinimumDeliverable") or target.get("kit_minimum_deliverable") or {})
    main_module_boundary = str(
        target.get("main_module_boundary")
        or target.get("mainModuleBoundary")
        or ""
    ).strip()
    nested_capabilities = target.get("capabilities") if isinstance(target.get("capabilities"), dict) else {}

    def _capability_list(*keys: str, nested_key: str) -> List[str]:
        for key in keys:
            values = target.get(key)
            if isinstance(values, list) and values:
                return list(values)
        nested_keys = [nested_key]
        if nested_key == "design_profiles":
            nested_keys.append("designProfiles")
        for key in nested_keys:
            nested_values = nested_capabilities.get(key)
            if isinstance(nested_values, list):
                return list(nested_values)
        return []

    contract = {
        "version": "1.0.0",
        "req_id": req_id,
        "title": str(target.get("title") or "").strip(),
        "functional_scope": str(target.get("functional_scope") or target.get("functionalScope") or "").strip(),
        "technical_scope": str(target.get("technical_scope") or target.get("technicalScope") or "").strip(),
        "lane": str(target.get("lane") or "").strip(),
        "track": str(target.get("track") or "").strip(),
        "domain": str(target.get("domain") or "").strip(),
        "runtime_profile": str(target.get("runtime_profile") or target.get("runtimeProfile") or "").strip(),
        "packs": _capability_list("packs", nested_key="packs"),
        "skills": _capability_list("skills", nested_key="skills"),
        "design_profiles": _capability_list("design_profiles", "designProfiles", nested_key="design_profiles"),
        "gate_expectations": list(target.get("gate_expectations") or target.get("gateExpectations") or []),
        "main_module_boundary": main_module_boundary,
        "future_compatibility_notes": list(
            target.get("future_compatibility_notes")
            or target.get("futureCompatibilityNotes")
            or []
        ),
        "primary_outcome": (
            str(target.get("primaryOutcome") or target.get("primary_outcome") or "").strip()
            or f"Implement {str(target.get('title') or req_id).strip()}"
        ),
        "acceptance": list(target.get("acceptance") or []),
        "in_scope": list(target.get("inScope") or target.get("in_scope") or []),
        "out_of_scope": list(target.get("outOfScope") or target.get("out_of_scope") or []),
        "depends_on": list(target.get("dependsOn") or target.get("depends_on") or []),
        "dependency_type": list(target.get("dependencyType") or target.get("dependency_type") or []),
        "paths": {
            "create_under": list(raw_paths.get("createUnder") or raw_paths.get("create_under") or []),
            "must_reuse": list(raw_paths.get("mustReuse") or raw_paths.get("must_reuse") or []),
            "forbidden": list(raw_paths.get("forbidden") or []),
            "canonical_module_family": _module_identifier(
                raw_paths.get("canonicalModuleFamily")
                or raw_paths.get("canonical_module_family")
                or main_module_boundary
            ),
            "expected_source_roots": list(raw_paths.get("expectedSourceRoots") or raw_paths.get("expected_source_roots") or []),
            "expected_test_roots": list(raw_paths.get("expectedTestRoots") or raw_paths.get("expected_test_roots") or []),
            "new_modules_allowed": bool(raw_paths.get("newModulesAllowed", raw_paths.get("new_modules_allowed", False))),
        },
        "mandatory_tests": {
            "unit": list(mandatory_tests.get("unit") or []),
            "integration": list(mandatory_tests.get("integration") or []),
            "e2e": list(mandatory_tests.get("e2e") or []),
        },
        "gate_policy_ref": str(target.get("gate_policy_ref") or "").strip(),
        "test_profile": str(target.get("test_profile") or "").strip(),
        "kit_minimum_deliverable": {
            "source_files_min": int(kit_minimum.get("sourceFilesMin") or 0),
            "integration_tests_min": int(kit_minimum.get("integrationTestsMin") or 0),
            "api_docs_required": bool(kit_minimum.get("apiDocsRequired", False)),
        },
        "auth_rules": list(target.get("authRules") or []),
        "audit_requirements": list(target.get("auditRequirements") or []),
        "downstream_guarantees": list(target.get("downstreamGuarantees") or []),
        "state_transitions": list(target.get("stateTransitions") or []),
        "data_contracts": list(target.get("dataContracts") or []),
        "api_contracts": list(target.get("apiContracts") or []),
        "event_contracts": list(target.get("eventContracts") or []),
    }
    contract["paths"] = _infer_contract_paths(contract)
    return contract


def _load_lane_guide_policy(contract: Dict[str, Any], core_blobs: Dict[str, Any]) -> Dict[str, Any]:
    """
    Best-effort loader for dynamic lane-guide policy generated at /plan time.

    The lane guide is a policy enhancer, not the primary contract.
    It should enrich architecture, quality, testing posture, and anti-pattern rules.
    """
    lane = str(contract.get("lane") or "").strip().lower()
    track = str(contract.get("track") or "").strip().lower()
    canonical_family = str((contract.get("paths") or {}).get("canonical_module_family") or "").strip().lower()

    candidates: List[tuple[int, str, str]] = []

    for name, content in (core_blobs or {}).items():
        key = str(name or "").strip()
        lkey = key.lower()
        if "lane" not in lkey or "guide" not in lkey:
            continue

        score = 0
        if lane and lane in lkey:
            score += 5
        if track and track in lkey:
            score += 3
        if canonical_family and canonical_family.split("/")[-1] in lkey:
            score += 2
        if "plan" in lkey:
            score += 1

        candidates.append((score, key, str(content or "")))

    candidates.sort(key=lambda x: x[0], reverse=True)
    best_name = candidates[0][1] if candidates else None
    best_content = candidates[0][2] if candidates else ""

    policy: Dict[str, Any] = {
        "source": best_name,
        "raw_text": best_content or "",
        "artifact_roles_expected": [],
        "artifact_roles_forbidden": [],
        "test_posture": [],
        "quality_posture": [],
        "anti_patterns": [],
        "composition_rules": [],
    }

    text = str(best_content or "")
    if not text.strip():
        return policy

    lowered = text.lower()

    def _contains_any(*phrases: str) -> bool:
        return any(p.lower() in lowered for p in phrases)

    # anti-patterns
    if _contains_any("no standalone app", "no per-req app", "no per req app", "do not create app bootstrap"):
        policy["anti_patterns"].append("per_req_app_bootstrap")
    if _contains_any("no duplicate settings", "avoid duplicate settings", "do not create settings wrappers"):
        policy["anti_patterns"].append("duplicate_settings_wrapper")
    if _contains_any("no duplicate logging", "avoid logging wrappers", "do not wrap logging"):
        policy["anti_patterns"].append("duplicate_logging_wrapper")
    if _contains_any("thin source", "no thin source"):
        policy["anti_patterns"].append("thin_source")

    # composition rules
    if _contains_any("shared/common", "shared common", "cross-slice reuse", "shared module"):
        policy["composition_rules"].append("respect_shared_common_rules")
    if _contains_any("composition root", "reuse existing composition", "do not create parallel module family"):
        policy["composition_rules"].append("respect_composition_root")

    # expected artifact roles
    if _contains_any("dto", "typed boundary", "boundary contract", "request/response contract"):
        policy["artifact_roles_expected"].append("boundary_contract")
    if _contains_any("route", "handler", "api surface", "rest api", "endpoint binding"):
        policy["artifact_roles_expected"].append("entry_binding")
    if _contains_any("workflow", "notification", "event", "consumer", "idempotency"):
        policy["artifact_roles_expected"].append("workflow_component")
    if _contains_any("provider adapter", "runtime adapter", "profile parity", "deployment parity", "adapter contract"):
        policy["artifact_roles_expected"].append("adapter_contract")

    # testing posture
    if _contains_any("integration test", "integration smoke", "ephemeral postgres", "real seam"):
        policy["test_posture"].append("integration_expected")
    if _contains_any("negative path", "rejection path", "guardrail", "invalid transition"):
        policy["test_posture"].append("negative_paths_expected")
    if _contains_any("easy local execution", "developer runnable", "copy-paste commands"):
        policy["test_posture"].append("local_execution_expected")

    # quality posture
    if _contains_any("architecture", "composition", "ownership", "namespace", "repo-aware"):
        policy["quality_posture"].append("architecture_explicit")
    if _contains_any("promotion", "promotable", "pull request", "production-ready"):
        policy["quality_posture"].append("promotion_oriented")

    return policy


def _resolve_requirement_family(contract: Dict[str, Any], lane_policy: Dict[str, Any]) -> str:
    """
    Resolve the REQ architectural family.

    This is intentionally architecture-driven, not language-driven.
    Lane remains only a fallback signal.
    """
    paths = dict(contract.get("paths") or {})
    canonical_family = str(paths.get("canonical_module_family") or "").strip().lower()
    source_roots = [str(x).strip().lower() for x in (paths.get("expected_source_roots") or [])]
    acceptance_blob = " ".join(str(x).lower() for x in (contract.get("acceptance") or []))
    api_contracts = list(contract.get("api_contracts") or [])
    event_contracts = list(contract.get("event_contracts") or [])
    track = str(contract.get("track") or "").strip().lower()
    lane = str(contract.get("lane") or "").strip().lower()

    if canonical_family.startswith("src/data/") or any(r.startswith("src/data/") for r in source_roots):
        return "schema_backbone"

    has_backend_root = canonical_family.startswith("src/backend/") or any(
        r.startswith("src/backend/") for r in source_roots
    )
    has_frontend_root = canonical_family.startswith("src/frontend/") or any(
        r.startswith("src/frontend/") for r in source_roots
    )

    if has_backend_root:
        return "application_slice"

    if has_frontend_root:
        return "ui_feature"

    if canonical_family.startswith("src/infra/") or any(r.startswith("src/infra/") for r in source_roots):
        return "runtime_profile_slice"

    if event_contracts or "workflow_component" in (lane_policy.get("artifact_roles_expected") or []):
        if any(k in acceptance_blob for k in ["task", "workflow", "notification", "event", "queue", "consumer"]):
            return "workflow_slice"

    if api_contracts:
        return "application_slice"

    if any(k in acceptance_blob for k in ["adapter", "provider", "profile", "parity", "observability", "secret"]):
        return "runtime_profile_slice"

    if track == "data":
        return "schema_backbone"
    if track == "infra":
        return "runtime_profile_slice"
    if lane == "js-ts":
        return "ui_feature"
    if lane == "sql":
        return "schema_backbone"

    return "application_slice"


def _add_obligation_name(items: List[str], value: Any) -> None:
    text = str(value or "").strip().strip("'\"")
    if not text:
        return

    text = re.sub(r"\s+", " ", text)
    lowered = text.lower()

    ignored = {
        "true",
        "false",
        "dev",
        "uat",
        "prod",
        "tests",
        "lint",
        "types",
        "security",
        "build",
        "backend",
        "frontend",
        "infra",
        "data",
        "enterprise",
        "hybrid",
    }
    if lowered in ignored or len(text) < 3:
        return

    if lowered not in {item.lower() for item in items}:
        items.append(text)


def _collect_structured_obligation_names(value: Any) -> List[str]:
    found: List[str] = []

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            name = node.get("name") or node.get("tool") or node.get("library") or node.get("engine") or node.get("sdk")
            if name:
                _add_obligation_name(found, name)
            for child in node.values():
                walk(child)
            return

        if isinstance(node, list):
            for child in node:
                walk(child)
            return

        if isinstance(node, str):
            for part in re.split(r"\s*(?:\+|/|,|;|\band\b|\bor\b)\s*", node):
                _add_obligation_name(found, part)

    walk(value)
    return found


def _named_external_runtime_obligations_from_contract(contract: Dict[str, Any]) -> List[str]:
    """Extract explicit external library/engine obligations from the current REQ contract.

    Definitive source: structured external_runtime_obligations-like fields.

    Deprecated: closed hardcoded known_terms catalogs and broad narrative text
    extraction.
    """
    found: List[str] = []

    fields = (
        "external_runtime_obligations",
        "external_library_obligations",
        "runtime_obligations",
        "runtime_libraries",
        "external_libraries",
        "libraries",
        "engines",
        "tools",
        "sdks",
        "model_runtimes",
    )
    for field in fields:
        for item in _collect_structured_obligation_names(contract.get(field)):
            _add_obligation_name(found, item)

    return found


def _derive_artifact_roles(
    contract: Dict[str, Any],
    family: str,
    lane_policy: Dict[str, Any],
) -> List[Dict[str, Any]]:
    acceptance = list(contract.get("acceptance") or [])
    mandatory_tests = dict(contract.get("mandatory_tests") or {})
    api_docs_required = bool(dict(contract.get("kit_minimum_deliverable") or {}).get("api_docs_required", False))
    expected_roles = set(lane_policy.get("artifact_roles_expected") or [])
    test_posture = set(lane_policy.get("test_posture") or [])
    anti_patterns = set(lane_policy.get("anti_patterns") or [])

    roles: List[Dict[str, Any]] = []

    if family == "schema_backbone":
        roles.extend([
            {
                "role": "primary_contract_or_schema",
                "required": True,
                "purpose": "Define canonical schema contracts, lifecycle states, and invariants.",
                "must_cover": acceptance,
                "must_contain": [
                    "explicit lifecycle states or schema contracts",
                    "invariants or transition guards",
                ],
                "must_not_contain": [
                    "http handlers",
                    "standalone app bootstrap",
                ],
            },
            {
                "role": "mapping_or_models",
                "required": True,
                "purpose": "Define metadata or ORM mapping for canonical entities.",
                "must_cover": acceptance,
                "must_contain": [
                    "entity mapping or metadata definitions",
                    "keys and constraints",
                ],
                "must_not_contain": [
                    "api route logic",
                ],
            },
            {
                "role": "migration",
                "required": True,
                "purpose": "Define schema migration for the REQ scope.",
                "must_cover": acceptance,
                "must_contain": [
                    "object creation",
                    "constraints",
                    "indexes where required",
                ],
                "must_not_contain": [
                    "runtime service code",
                ],
            },
        ])

    elif family in {"application_slice", "workflow_slice"}:
        roles.extend([
            {
                "role": "primary_implementation",
                "required": True,
                "purpose": "Implement the REQ business or orchestration slice inside the canonical family.",
                "must_cover": acceptance,
                "must_contain": [
                    "real implementation logic",
                    "explicit ownership boundary",
                    "repo-fit composition",
                ],
                "must_not_contain": sorted(set([
                    "toy_only_architecture",
                    *anti_patterns,
                ])),
            },
            {
                "role": "boundary_contract",
                "required": ("boundary_contract" in expected_roles or bool(contract.get("api_contracts") or [])),
                "purpose": "Define boundary contracts, DTOs, or typed request/response models when the REQ crosses boundaries.",
                "must_cover": acceptance,
                "must_contain": [
                    "typed contracts when needed",
                ],
                "must_not_contain": [
                    "placeholder contract files without usage",
                ],
            },
            {
                "role": "entry_binding",
                "required": api_docs_required or ("entry_binding" in expected_roles),
                "purpose": "Expose handler, route, or binding only if the REQ defines an application-facing seam.",
                "must_cover": acceptance,
                "must_contain": [
                    "binding or handler wiring when required",
                ],
                "must_not_contain": [
                    "per_req_app_bootstrap",
                ],
            },
        ])

        if family == "workflow_slice" or ("workflow_component" in expected_roles):
            roles.append({
                "role": "workflow_component",
                "required": True,
                "purpose": "Implement consumer, notifier, task transition, or idempotent workflow component when required.",
                "must_cover": acceptance,
                "must_contain": [
                    "workflow or event behavior when required",
                ],
                "must_not_contain": [
                    "stateless placeholder component",
                ],
            })

    elif family == "ui_feature":
        roles.extend([
            {
                "role": "primary_ui_feature",
                "required": True,
                "purpose": "Implement the primary UI feature slice in the canonical frontend family.",
                "must_cover": acceptance,
                "must_contain": [
                    "feature logic",
                    "repo-fit component or state wiring",
                ],
                "must_not_contain": [
                    "backend service code",
                    "parallel routing tree",
                ],
            },
        ])

    elif family == "runtime_profile_slice":
        roles.extend([
            {
                "role": "adapter_contract",
                "required": True,
                "purpose": "Define provider-independent runtime/profile ports, DTOs, and validation rules.",
                "must_cover": acceptance,
                "must_contain": [
                    "provider-independent adapter ports or contracts",
                    "typed request/response DTOs or equivalent language-native contracts",
                    "parity or validation rules",
                ],
                "must_not_contain": [
                    "business-logic forks by provider",
                    "provider SDK types exposed through business-facing contracts",
                ],
            },
            {
                "role": "profile_config_contract",
                "required": True,
                "purpose": "Define runtime profile configuration, provider selection, required settings, and restricted-egress policy.",
                "must_cover": acceptance,
                "must_contain": [
                    "profile selection for all profiles declared by SPEC/PLAN",
                    "required provider configuration validation before business operations execute",
                    "restricted endpoint or egress validation when required",
                ],
                "must_not_contain": [
                    "silent defaults that hide missing provider configuration",
                    "environment-specific business behavior",
                ],
            },
            {
                "role": "provider_sdk_dependencies",
                "required": True,
                "purpose": "Declare official or widely adopted SDK/runtime dependencies required by concrete provider adapters.",
                "must_cover": acceptance,
                "must_contain": [
                    "official or widely adopted SDKs when concrete providers are named",
                    "only dependencies required by emitted runtime-facing adapter code and tests",
                ],
                "must_not_contain": [
                    "hand-rolled provider protocol implementations when SDKs exist",
                    "unrelated speculative dependencies",
                ],
            },
            {
                "role": "provider_client_factory",
                "required": True,
                "purpose": "Create SDK-backed provider clients behind the adapter boundary when concrete providers are named.",
                "must_cover": acceptance,
                "must_contain": [
                    "SDK-backed provider client construction or a clearly bounded factory",
                    "lazy imports or optional dependency handling when appropriate for local/on-prem runs",
                    "fail-fast behavior for missing SDKs or required provider config",
                ],
                "must_not_contain": [
                    "raw SDK construction in business modules",
                    "Any-only provider injection as the sole runtime-facing implementation",
                ],
            },
            {
                "role": "adapter_implementations",
                "required": True,
                "purpose": "Implement concrete provider adapters behind provider-independent contracts.",
                "must_cover": acceptance,
                "must_contain": [
                    "AWS adapter implementation when AWS providers are in scope",
                    "on-prem adapter implementation when on-prem providers are in scope",
                    "equivalent business-facing behavior across profiles",
                ],
                "must_not_contain": [
                    "decorative in-memory adapters as primary provider implementations",
                    "provider SDK leakage outside adapter modules",
                ],
            },
            {
                "role": "profile_service_factory",
                "required": True,
                "purpose": "Resolve a validated runtime profile into a cohesive set of provider-independent services.",
                "must_cover": acceptance,
                "must_contain": [
                    "single profile service factory or composition function",
                    "provider-independent return shape consumed by later business REQs",
                    "clear failure path before business operations execute",
                ],
                "must_not_contain": [
                    "per-provider business APIs",
                    "REQ-local application launcher unless the REQ owns an executable area",
                ],
            },
            {
                "role": "provider_realism_tests",
                "required": True,
                "purpose": "Prove that concrete providers use SDK-backed wiring or explicitly fail when dependencies/configuration are missing.",
                "must_cover": acceptance,
                "must_contain": [
                    "SDK wiring or SDK import boundary tests",
                    "missing configuration failure tests",
                    "no SDK types exposed through business-facing contracts",
                ],
                "must_not_contain": [
                    "assertion-light tests",
                    "tests that only instantiate in-memory fakes",
                ],
            },
        ])

    else:
        roles.extend([
            {
                "role": "primary_implementation",
                "required": True,
                "purpose": "Implement the REQ slice with real substance.",
                "must_cover": acceptance,
                "must_contain": [
                    "real implementation substance",
                ],
                "must_not_contain": [
                    "adjacent REQ scope",
                ],
            },
        ])
    named_external_runtime_obligations = _named_external_runtime_obligations_from_contract(contract)
    if named_external_runtime_obligations:
        roles.append({
            "role": "external_library_obligation",
            "required": True,
            "purpose": (
                "Implement production-facing adapters/factories for explicit external libraries, SDKs, "
                "engines, or tools named by structured REQ fields, SPEC, PLAN, or TECH_CONSTRAINTS-derived "
                "contracts. Do not stop at Protocol/interface-only code when named libraries are in scope."
            ),
            "detection_policy": (
                "Structured external_runtime_obligations are preferred. Text-name extraction is deprecated fallback only."
            ),
            "named_obligations": named_external_runtime_obligations,
           "must_cover": [
                "adapter or factory modules for every named obligation that is relevant to this REQ",
                "lazy import or runtime-native optional dependency handling when the library is heavy or environment-specific",
                "fail-fast errors with clear setup guidance when required runtime libraries are unavailable",
                "deterministic local tests using fixtures/fakes only around external engine execution, not around business orchestration",
                "runtime-native dependency declaration in ci manifest, source manifest, optional extras, or equivalent ecosystem descriptor when applicable",
                "heavy AI/model/runtime libraries must be declared as source runtime optional extras or optional smoke dependencies, not as blocking ci/eval dependencies, when deterministic fake-client tests cover the local eval path",
                "narrow ecosystem-native static-analysis handling at the external adapter/import boundary when a mature external library lacks typing, stubs, metadata, or analyzer support",
             ],
            "must_not_contain": [
                "Protocol-only or interface-only implementation when named libraries are explicitly required",
                "external model downloads or network service startup in blocking local eval",
                "heavy AI/model/runtime packages in blocking ci/eval manifests when deterministic fake-client tests are sufficient",
                "sensitive extracted text, prompt content, or document payloads in logs",
                "business logic coupled directly to provider SDKs or engine-specific APIs",
                "global static-analysis disables for external library typing/analyzer gaps; suppress or wrap only at the adapter/import boundary with the narrowest ecosystem-native mechanism",
            ],
        })

    # test roles
    roles.append({
        "role": "acceptance_tests",
        "required": True,
        "purpose": "Validate the emitted REQ slice behavior.",
        "must_cover": list(mandatory_tests.get("unit") or []) + list(mandatory_tests.get("integration") or []),
        "must_contain": [
            "real assertions",
            "negative path coverage when relevant" if "negative_paths_expected" in test_posture else "behavior assertions",
        ],
        "must_not_contain": [
            "empty tests",
            "assertion-light tests",
        ],
    })

    if "integration_expected" in test_posture:
        roles.append({
            "role": "integration_smoke",
            "required": True,
            "purpose": "Validate integration through a realistic seam.",
            "must_cover": list(mandatory_tests.get("integration") or []),
            "must_contain": [
                "integration smoke or realistic seam assertions",
            ],
            "must_not_contain": [
                "fake integration tags without meaningful assertions",
            ],
        })

    # always-on operational artifacts
    roles.extend([
        {
            "role": "operational_readme",
            "required": True,
            "purpose": "Explain what was emitted, prerequisites, commands, and assumptions.",
            "must_cover": [
                "what was emitted",
                "prerequisites",
                "how to run tests",
                "assumptions and gaps",
            ],
            "must_contain": [
                "scope",
                "emitted files summary",
                "commands",
                "assumptions",
            ],
            "must_not_contain": [
                "claims unsupported by emitted files",
            ],
        },
        {
            "role": "kit_notes",
            "required": True,
            "purpose": "Explain the REQ slice shape and bounded gaps truthfully.",
            "must_cover": [
                "target req summary",
                "repo-fit notes",
                "promotion-oriented notes",
            ],
            "must_contain": [
                "implementation rationale",
                "architectural notes",
            ],
            "must_not_contain": [
                "fictional architecture",
            ],
        },
        {
            "role": "execution_contract",
            "required": True,
            "purpose": "Define executable checks and commands for this REQ candidate.",
            "must_cover": [
                "real commands",
                "real reports or expected outputs",
            ],
            "must_contain": [
                "lane",
                "commands",
                "reports",
                "gate_policy",
            ],
            "must_not_contain": [
                "generic commands unrelated to emitted files",
            ],
        },
        {
            "role": "execution_howto",
            "required": True,
            "purpose": "Provide copy-paste operational steps for local execution.",
            "must_cover": [
                "prerequisites",
                "commands",
                "expected outputs",
            ],
            "must_contain": [
                "copy-paste commands",
            ],
            "must_not_contain": [
                "commands impossible to run from the emitted candidate",
            ],
        },
    ])

    return roles

_MODULE_ID_RE = re.compile(r"(?<![\w./-])[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+(?![\w/-])")


def _module_identifier(value: Any) -> str:
    """A module/package identifier or repository path from a plan field, never free text (B18).

    Plans sometimes describe ownership in main_module_boundary ("pingboard.health owns
    configuration, ..."); that sentence used to become a directory name. Keep a path that is
    already a path, a single identifier token, or the first dotted identifier; otherwise nothing.
    """
    text = str(value or "").strip().strip("`")
    if not text:
        return ""
    if re.fullmatch(r"[A-Za-z0-9_./-]+", text):
        return text
    match = _MODULE_ID_RE.search(text)
    return match.group(0) if match else ""


_PY_MARKERS = ("python", "fastapi", "django", "flask", "pytest", "pyproject.toml", "ruff", "mypy")
_NODE_MARKERS = ("node", "node.js", "nodejs", "npm", "javascript", "typescript", "express", "react", "vite",
                 "next.js", "nextjs", "package.json", "better-sqlite3")
_NODE_LANES = {"node", "js", "js-ts", "javascript", "typescript", "frontend", "react"}


def _tech_constraint_values(core_blobs: Dict[str, Any] | None) -> List[str]:
    """runtime/language/framework values declared in TECH_CONSTRAINTS.yaml (lower-case)."""
    for name, content in (core_blobs or {}).items():
        if not str(name or "").lower().endswith(("tech_constraints.yaml", "tech_constraints.yml")):
            continue
        try:
            data = yaml.safe_load(str(content or "")) or {}
        except yaml.YAMLError:
            return []
        values: List[str] = []

        def walk(node: Any) -> None:
            if isinstance(node, dict):
                for key, value in node.items():
                    if str(key).lower() in {"runtime", "language", "languages", "framework", "frameworks", "stack"}:
                        for item in value if isinstance(value, list) else [value]:
                            if isinstance(item, (str, int, float)):
                                values.append(str(item).lower())
                    walk(value)
            elif isinstance(node, list):
                for item in node:
                    walk(item)

        walk(data)
        return values
    return []


def _mentions(text: str, markers: tuple) -> bool:
    return any(re.search(rf"(?<![\w.-]){re.escape(m)}(?![\w-])", text, re.I) for m in markers)


def _detect_req_ecosystem(core_blobs: Dict[str, Any] | None, lane: str, project_blob: str) -> tuple[bool, bool]:
    """(is_python_like, is_node_like) for a KIT REQ (B19).

    Declared technology constraints decide; with several execution areas (e.g. a Python backend
    and a JavaScript frontend) the REQ lane picks one. Free-text keywords are a last resort and
    are matched as whole words ("expression" is not Express, "reactive" is not React).
    """
    declared = " ".join(_tech_constraint_values(core_blobs))
    py, node = _mentions(declared, _PY_MARKERS), _mentions(declared, _NODE_MARKERS)
    if not (py or node):
        py, node = _mentions(project_blob, _PY_MARKERS), _mentions(project_blob, _NODE_MARKERS)
    if py and node:
        node_lane = lane in _NODE_LANES
        return (not node_lane, node_lane)
    if node or lane in _NODE_LANES:
        return (False, True)
    return (py or lane == "python", False)


def _materialize_file_requirements(
    contract: Dict[str, Any],
    family: str,
    artifact_roles: List[Dict[str, Any]],
    core_blobs: Dict[str, Any] | None = None,
) -> Dict[str, Any]:
    req_id = str(contract.get("req_id") or "").strip()
    lane = str(contract.get("lane") or "").strip().lower()
    core_runtime_evidence = " ".join(
        str(content or "")
        for name, content in (core_blobs or {}).items()
        if str(name or "").lower().endswith(
            (
                "spec.md",
                "plan.md",
                "plan.json",
                "tech_constraints.yaml",
                "tech_constraints.yml",
                "constraints.json",
                "repo_composition_manifest.md",
                "repo_structure_evidence.json",
            )
        )
    )

    project_blob = " ".join(
        [
            str(contract.get("technical_scope") or ""),
            str(contract.get("functional_scope") or ""),
            str(contract.get("test_profile") or ""),
            str(contract.get("main_module_boundary") or ""),
            " ".join(str(x) for x in (contract.get("acceptance") or [])),
            core_runtime_evidence,
        ]
    ).lower()

    is_python_like, is_node_like = _detect_req_ecosystem(core_blobs, lane, project_blob)

    if is_python_like:
        source_ext = ".py"
        test_ext = ".py"
        test_prefix = "test_"
        ecosystem = "python"
    else:
        # Never default to Python. If runtime evidence is incomplete, use the
        # web/application-friendly JS shape and let SPEC/TECH/PLAN evidence
        # tighten it. This avoids silently producing Python for Node/React projects.
        source_ext = ".js"
        test_ext = ".js"
        test_prefix = ""
        ecosystem = None

    paths = dict(contract.get("paths") or {})
    canonical_family = str(paths.get("canonical_module_family") or "").strip()
    if canonical_family and is_python_like:
        if not canonical_family.startswith("src/") and "/" not in canonical_family:
            canonical_family = "src/" + python_module_boundary_to_package_path(canonical_family)
        else:
            canonical_family = materialize_repo_path(canonical_family, ecosystem=ecosystem)
    expected_source_roots = [
        materialize_repo_path(str(path or ""), ecosystem=ecosystem)
        for path in list(paths.get("expected_source_roots") or [])
    ]
    expected_test_roots = [
        materialize_repo_path(str(path or ""), ecosystem=ecosystem)
        for path in list(paths.get("expected_test_roots") or [])
    ]
    create_under = [
        materialize_repo_path(str(path or ""), ecosystem=ecosystem)
        for path in list(paths.get("create_under") or [])
    ]
    must_reuse = [
        materialize_repo_path(str(path or ""), ecosystem=ecosystem)
        for path in list(paths.get("must_reuse") or [])
    ]

    if not canonical_family:
        for candidate in create_under + must_reuse:
            candidate_value = str(candidate or "").strip()
            if candidate_value.startswith("src/"):
                canonical_family = candidate_value
                break

    if not expected_source_roots:
        expected_source_roots = [str(x).strip() for x in create_under if str(x).strip().startswith("src/")]

    if not expected_test_roots:
        expected_test_roots = [
            str(x).strip()
            for x in create_under
            if str(x).strip().startswith(("test/", "tests/"))
        ]

    if not canonical_family:
        if family == "runtime_profile_slice":
            canonical_family = "src/shared/adapters"
        elif family == "schema_backbone":
            canonical_family = "src/data/schema"
        elif family == "ui_feature":
            canonical_family = "src/frontend/features"

    def _stage(path: str) -> str:
        return f"runs/kit/{req_id}/{path}".strip()

    def _strip_root_prefix(value: str) -> str:
        v = str(value or "").strip().replace("\\", "/").lstrip("/")
        if v.startswith("src/"):
            return v[len("src/"):].strip("/")
        if v.startswith("tests/"):
            return v[len("tests/"):].strip("/")
        if v.startswith("test/"):
            return v[len("test/"):].strip("/")
        return v.strip("/")

    source_root = (
        _strip_root_prefix(expected_source_roots[0])
        if expected_source_roots
        else _strip_root_prefix(canonical_family)
    ) or "feature"

    if expected_test_roots:
        test_root = _strip_root_prefix(expected_test_roots[0])
    elif canonical_family == "src/shared/adapters":
        test_root = "shared/adapters"
    elif canonical_family == "src/data/schema":
        test_root = "data/schema"
    elif canonical_family.startswith("src/frontend/"):
        test_root = "frontend"
    else:
        test_root = source_root

    role_to_path_hint = {
        "primary_contract_or_schema": _stage(f"src/data/schema/core_lifecycle/contracts{source_ext}"),
        "mapping_or_models": _stage(f"src/data/schema/core_lifecycle/schema{source_ext}"),
        "migration": _stage(f"src/data/migrations/versions/<timestamp>_backbone{source_ext}"),
        "primary_implementation": _stage(f"src/{source_root}/implementation{source_ext}"),
        "boundary_contract": _stage(f"src/{source_root}/contracts{source_ext}"),
        "entry_binding": _stage(f"src/{source_root}/index{source_ext}"),
        "workflow_component": _stage(f"src/{source_root}/workflow{source_ext}"),
        "primary_ui_feature": _stage(f"src/{source_root}/feature{' .tsx' if False else '.tsx'}"),
        "adapter_contract": _stage(f"src/{source_root}/contracts{source_ext}"),
        "profile_config_contract": _stage(f"src/{source_root}/config{source_ext}"),
        "provider_sdk_dependencies": _stage("ci/requirements.txt" if is_python_like else "ci/package.json" if is_node_like else "ci/RUNTIME_MANIFEST.md"),
        "provider_client_factory": _stage(f"src/{source_root}/factory{source_ext}"),
        "adapter_implementations": _stage(f"src/{source_root}/adapters{source_ext}"),
        "profile_service_factory": _stage(f"src/{source_root}/factory{source_ext}"),
        "provider_realism_tests": _stage(f"test/{test_root}/{test_prefix}provider_realism{test_ext}"),
        "external_library_obligation": _stage(f"src/{source_root}/engines{source_ext}"),
        "acceptance_tests": _stage(f"test/{test_root}/{test_prefix}req_behavior{test_ext}"),
        "integration_smoke": _stage(f"test/{test_root}/{test_prefix}integration_smoke{test_ext}"),
        "runtime_manifest": _stage("ci/requirements.txt" if is_python_like else "ci/package.json"),
        "module_launcher": _stage(f"src/{source_root}/index{source_ext}"),
        "operational_readme": _stage(f"docs/README_{req_id}.md"),
        "kit_notes": _stage(f"docs/KIT_{req_id}.md"),
        "execution_contract": _stage("ci/LTC.json"),
        "execution_howto": _stage("ci/HOWTO.md"),
    }
    # Shared adapters / data-schema families: fixed locations, in the REQ's ecosystem.
    def _src(stem: str) -> str:
        return f"{stem}{source_ext}"

    def _test(directory: str, name: str) -> str:
        return f"{directory}/{test_prefix}{name}{test_ext}"

    if canonical_family == "src/shared/adapters":
        role_to_path_hint.update({
            "primary_implementation": _stage(_src("src/shared/adapters/implementation")),
            "boundary_contract": _stage(_src("src/shared/adapters/contracts")),
            "entry_binding": _stage(_src("src/shared/adapters/binding")),
            "workflow_component": _stage(_src("src/shared/adapters/workflow")),
            "adapter_contract": _stage(_src("src/shared/adapters/adapter_contract")),
            "acceptance_tests": _stage(_test("test/shared/adapters", "req_behavior")),
            "integration_smoke": _stage(_test("test/shared/adapters", "integration_smoke")),
        })

    if canonical_family == "src/data/schema":
        role_to_path_hint.update({
            "primary_contract_or_schema": _stage(_src("src/data/schema/contracts")),
            "mapping_or_models": _stage(_src("src/data/schema/schema")),
            "migration": _stage(_src("src/data/migrations/versions/<timestamp>_backbone")),
            "acceptance_tests": _stage(_test("test/data/schema", "req_behavior")),
            "integration_smoke": _stage(_test("test/data/schema", "integration_smoke")),
        })
    required_outputs: List[Dict[str, Any]] = []
    for role in artifact_roles:
        role_name = str(role.get("role") or "").strip()
        path_hint = role_to_path_hint.get(role_name)
        if not path_hint:
            continue

        item = dict(role)
        item["path_hint"] = path_hint
        item["kind"] = (
            "doc" if role_name in {"operational_readme", "kit_notes"}
            else "ci" if role_name in {"execution_contract", "runtime_manifest", "provider_sdk_dependencies"}
            else "ci_doc" if role_name == "execution_howto"
            else "test" if role_name in {"acceptance_tests", "integration_smoke", "provider_realism_tests"}
            else "source"
        )
        required_outputs.append(item)

    required_outputs.append({
        "role": "runtime_manifest",
        "path_hint": _stage("ci/package.json" if is_node_like else "ci/requirements.txt" if is_python_like else "ci/RUNTIME_MANIFEST.md"),
        "kind": "ci",
        "required": True,
        "purpose": (
            "Runtime-native manifest required to run the KIT evaluation harness. "
            "This is functional for KIT/EVAL execution and is distinct from promotion-ready runtime manifests."
        ),
        "must_cover": [
            "runtime dependencies required by emitted code during KIT/EVAL",
            "test dependencies required by emitted tests",
            "scripts or commands referenced by LTC/HOWTO when applicable",
        ],
        "must_contain": [
            "only dependencies and scripts actually needed by emitted files",
        ],
        "must_not_contain": [
            "unrelated speculative dependencies",
            "implementation runtime inferred from lane alone",
        ],
    })

    if family in {"application_slice", "workflow_slice", "ui_feature"}:
        required_outputs.append({
            "role": "execution_area_runtime_manifest",
            "path_hint": _stage("src/<execution-area>/<ecosystem-native-runtime-manifest>"),
            "kind": "source",
            "required": True,
            "purpose": (
                "Promotion-ready runtime manifest or module descriptor for the runnable execution area. "
                "This is not an eval manifest and must be inferred from SPEC, PLAN, TECH_CONSTRAINTS, "
                "FILE_REQUIREMENTS, and repository evidence. If required=true, a ci/ dependency manifest alone is not sufficient."
            ),
            "must_cover": [
                "runtime dependencies required after promotion",
                "runtime scripts or launch metadata relative to the execution area root",
                "ecosystem-native manifest, descriptor, or equivalent runtime declaration",
                "clear local install/run instructions for the selected runtime when the REQ creates or updates a promotable execution area",
            ],
            "must_contain": [
                "promotion-ready runtime metadata only",
            ],
            "must_not_contain": [
                "runs/kit paths",
                "ci-only paths",
                "temporary eval overlay paths",
                "REQ-specific eval scripts",
            ],
        })

    if family in {"application_slice", "workflow_slice", "ui_feature"}:
        required_outputs.append({
            "role": "module_launcher",
            "path_hint": _stage("src/<execution-area-composition-root>"),
            "kind": "source",
            "required": True,
            "purpose": (
                "Single coherent launcher/composition entry for the emitted execution area when required. "
                "Do not create one launcher per REQ or per feature/domain namespace; one launcher per execution area such as backend, frontend, worker, or CLI is allowed and expected when required. Extend or reuse the module-level launcher shape. "
                "When required, this artifact may live outside the feature main_module_boundary but must stay under the candidate src root "
                "and should live under a stable execution-area root rather than under a domain namespace unless repository evidence already uses that convention."
            ),
            "must_cover": [
                "export or compose emitted module functions/classes",
                "provide one stable module entry for backend/frontend/service integration",
                "provide a minimal local runnable entry point when the REQ owns a backend/frontend/service/worker/CLI execution area",
                "wire or expose the emitted feature module through the execution area without duplicating business logic",
            ],
            "must_contain": [
                "module-level exports or composition wiring",
            ],
            "must_not_contain": [
                "standalone per-REQ application bootstrap",
                "duplicate app/server main unless repository evidence requires it",
                "launcher under a feature/domain namespace such as src/<domain>/api/app.* unless that is the existing repository convention; backend/frontend/worker/CLI execution-area launchers are allowed when required",
                "hardcoded public bind addresses such as 0.0.0.0 in local launcher defaults; use loopback defaults or explicit runtime configuration",
            ],
        })

    return {
        "version": "1.0.0",
        "req_id": req_id,
        "lane": lane,
        "family": family,
        "canonical_module_family": canonical_family,
        "expected_source_roots": expected_source_roots,
        "expected_test_roots": expected_test_roots,
        "namespace_materialization": namespace_materialization_context(
            main_module_boundary=contract.get("main_module_boundary"),
            ecosystem=ecosystem,
            req_id=req_id,
        ),
        "capability_context": {
            "domain": contract.get("domain"),
            "runtime_profile": contract.get("runtime_profile"),
            "packs": contract.get("packs") or [],
            "skills": contract.get("skills") or [],
            "design_profiles": contract.get("design_profiles") or [],
            "gate_expectations": contract.get("gate_expectations") or [],
            "main_module_boundary": contract.get("main_module_boundary"),
            "future_compatibility_notes": contract.get("future_compatibility_notes") or [],
        },
        "required_outputs": required_outputs,
        "provider_sdk_policy": {
            "official_or_consolidated_sdks_preferred": True,
            "policy": (
                "When a REQ names concrete providers or runtime services, official or widely adopted ecosystem SDKs "
                "must be used inside adapter/infrastructure boundaries unless SPEC explicitly forbids them. "
                "Do not reimplement provider protocols, auth/signing, wire formats, or client behavior when a mature SDK exists."
            ),
            "boundary_rules": [
                "Provider SDK imports are allowed inside runtime adapter, provider factory, infrastructure, or integration boundary modules.",
                "Business-facing contracts must remain provider-independent.",
                "Business modules must not instantiate provider SDK clients directly.",
                "Tests may use SDK stubs, official mock helpers, or deterministic fake clients, but runtime-facing code must expose real SDK-backed wiring when provider realism is required.",
            ],
            "examples_by_ecosystem": {
                "python_aws": ["boto3", "botocore"],
                "python_postgres": ["sqlalchemy", "psycopg"],
                "python_vault": ["hvac"],
                "python_redis": ["redis"],
                "python_kafka": ["confluent-kafka", "aiokafka"],
                "node_aws": ["@aws-sdk/client-s3", "@aws-sdk/client-sqs", "@aws-sdk/client-sns", "@aws-sdk/client-secrets-manager"],
                "java_aws": ["AWS SDK for Java v2"],
                "go_aws": ["AWS SDK for Go v2"],
            },
        },
    }

def _build_file_requirements(contract: Dict[str, Any], core_blobs: Dict[str, Any]) -> Dict[str, Any]:
    lane_policy = _load_lane_guide_policy(contract, core_blobs)
    family = _resolve_requirement_family(contract, lane_policy)
    artifact_roles = _derive_artifact_roles(contract, family, lane_policy)
    return _materialize_file_requirements(contract, family, artifact_roles, core_blobs)


def _read_json_stage_file_from_files(
    files: List[Dict[str, Any]],
    req_id: str,
    relative_path: str,
) -> Optional[Dict[str, Any]]:
    target_path = f"runs/kit/{req_id}/{relative_path}".strip()

    for item in files or []:
        path = str(item.get("path") or "").strip()
        if path != target_path:
            continue
        try:
            data = json.loads(str(item.get("content") or ""))
        except Exception as exc:
            log.warning("failed to parse stage json file path=%s error=%s", path, exc)
            return None
        if isinstance(data, dict):
            return data
        return None

    return None


def _should_run_promotion_hardener(
    files: List[Dict[str, Any]],
    req_id: str,
) -> tuple[bool, str]:
    report = _read_json_stage_file_from_files(files, req_id, "ci/INTEGRITY_EVAL.json")
    if not report:
        return True, "unknown"

    verdict = str(report.get("verdict") or "").strip().lower()
    hardening_required = report.get("hardening_required")

    if isinstance(hardening_required, bool):
        return hardening_required, verdict or "unknown"

    return verdict in {"salvageable", "needs_more_hardening"}, verdict or "unknown"


def _read_promotion_eval_report(
    files: List[Dict[str, Any]],
    req_id: str,
) -> Optional[Dict[str, Any]]:
    return _read_json_stage_file_from_files(files, req_id, "ci/PROMOTION_EVAL.json")


def _detect_bootstrap_blockers(
    req_id: str,
    candidate_files: List[Dict[str, Any]],
    core_blobs: Dict[str, Any],
) -> List[str]:
    blockers: List[str] = []

    composition_manifest = str(core_blobs.get("REPO_COMPOSITION_MANIFEST.md") or "")

    existing_entrypoints = "`app.py`" in composition_manifest
    existing_shared_settings = "Shared Settings / Config Modules Already Present" in composition_manifest

    staged_paths = [str(item.get("path") or "").strip() for item in candidate_files if item.get("path")]

    staged_apps = [p for p in staged_paths if p.endswith("/app.py")]
    staged_local_config = [p for p in staged_paths if p.endswith("/config.py") or p.endswith("/settings.py")]

    if existing_entrypoints and staged_apps:
        blockers.append(
            f"REQ {req_id} emits new application entrypoints {staged_apps} even though canonical app composition already exists"
        )

    if existing_shared_settings:
        suspicious_local = [
            p for p in staged_local_config
            if "/shared/" not in f"/{p}"
        ]
        if suspicious_local:
            blockers.append(
                f"REQ {req_id} emits local config/settings modules {suspicious_local} while shared settings/config modules already exist"
            )

    return blockers

def _filter_core_blobs_for_target_req(
    core_blobs: Dict[str, Any],
    target_req_id: str,
) -> Dict[str, Any]:
    """
    Keep the normative context required for a single target REQ.

    This filter must preserve:
    - global normative artifacts
    - REQ-specific promotion manifest
    - repo manifests
    - generated guardrails
    """
    if not core_blobs:
        return {}

    kept: Dict[str, Any] = {}

    always_keep_suffixes = (
        "spec.md",
        "plan.md",
        "plan.json",
        "idea.md",
        "tech_constraints.yaml",
        "target_contract.json",
        "file_requirements.json",
    )

    always_keep_exact = {
        "REQ_PROMOTION_MANIFEST.md",
        "REPO_ACCESS_MANIFEST.md",
        "REPO_STRUCTURE_EVIDENCE.json",
        "REPO_COMPOSITION_MANIFEST.md",
        "CLIKE_CAPABILITY_MANIFEST.md",
        "CLIKE_CAPABILITY_INDEX.json",
        # B4: the selected capability context must reach the KIT follow-up stages too
        "CLIKE_SELECTED_CAPABILITY_CONTEXT.md",
        "CLIKE_SELECTED_CAPABILITY_CONTEXT.json",
    }

    for raw_name, value in core_blobs.items():
        name = str(raw_name or "").strip()
        lname = name.lower()

        # B3: lane guides carry the lane policy read for this REQ; they used to be dropped here
        if "lane-guides/" in lname and lname.endswith(".md"):
            kept[name] = value
            continue

        if (
            lname.startswith("companion::docs/harper/bmad/")
            or lname.startswith("companion::docs/harper/ux/")
            or lname.startswith(f"companion::runs/kit/{str(target_req_id).lower()}/docs/")
            or lname.startswith(".clike/skills/vendor/bmad/")
        ):
            kept[name] = value
            continue

        if name in always_keep_exact:
            kept[name] = value
            continue

        if any(lname.endswith(sfx) for sfx in always_keep_suffixes):
            kept[name] = value
            continue

        if name.startswith("REQ_PROMOTION_MANIFEST"):
            text = str(value or "")
            if target_req_id in name or f"REQ Promotion Manifest — {target_req_id}" in text:
                kept[name] = value
            continue

    return kept


def _load_capability_index_names(core_blobs: Dict[str, Any], kind: str) -> List[str]:
    raw = str(core_blobs.get("CLIKE_CAPABILITY_INDEX.json") or "").strip()
    if not raw:
        return []
    try:
        data = json.loads(raw)
    except Exception:
        return []
    items = data.get(kind) if isinstance(data, dict) else []
    if not isinstance(items, list):
        return []
    names: List[str] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if name and name not in names:
            names.append(name)
    return names


def _selected_capability_missing_ids(context_envelope: Dict[str, Any]) -> List[str]:
    selected = (context_envelope.get("clike_capabilities") or {}).get("context_json") or {}
    missing: List[str] = []
    if not isinstance(selected, dict):
        return missing
    for key in ("packs", "skills", "design_profiles"):
        group = selected.get(key) or {}
        if not isinstance(group, dict):
            continue
        for item in group.get("missing") or []:
            text = str(item or "").strip()
            if text and text not in missing:
                missing.append(text)
    return missing


def _raise_if_selected_capabilities_missing(
    *,
    phase: str,
    req_id: Optional[str],
    methodology_context: Optional[Dict[str, Any]],
    target_contract: Optional[Dict[str, Any]],
    core_blobs: Dict[str, Any],
    context_envelope: Dict[str, Any],
) -> None:
    if not isinstance(target_contract, dict):
        return

    declared_packs = [str(x).strip() for x in (target_contract.get("packs") or []) if str(x or "").strip()]
    declared_skills = [str(x).strip() for x in (target_contract.get("skills") or []) if str(x or "").strip()]
    declared_design = [
        str(x).strip()
        for x in (target_contract.get("design_profiles") or [])
        if str(x or "").strip()
    ]
    if not (declared_packs or declared_skills or declared_design):
        return

    clike = context_envelope.get("clike_capabilities") or {}
    selected_any = bool(
        clike.get("selected_packs")
        or clike.get("selected_skills")
        or clike.get("selected_design_profiles")
    )
    if selected_any:
        return

    raise ClikeSelectedCapabilitiesMissingError(
        "CLIKE_SELECTED_CAPABILITIES_MISSING: "
        f"req_id={req_id or 'none'} phase={phase} "
        f"methodology={(methodology_context or {}).get('methodology') or 'native'} "
        f"selected_packs_declared={declared_packs} "
        f"selected_skills_declared={declared_skills} "
        f"selected_design_profiles_declared={declared_design} "
        "source_transport=core_blobs "
        f"capability_index_present={'CLIKE_CAPABILITY_INDEX.json' in core_blobs} "
        f"selected_capability_context_present={'CLIKE_SELECTED_CAPABILITY_CONTEXT.json' in core_blobs} "
        f"missing_capability_ids={_selected_capability_missing_ids(context_envelope)} "
        f"available_packs={_load_capability_index_names(core_blobs, 'packs')} "
        f"available_skills={_load_capability_index_names(core_blobs, 'skills')} "
        f"available_design_profiles={_load_capability_index_names(core_blobs, 'design_profiles')}"
    )


def _inject_candidate_blobs(
    base_core_blobs: Dict[str, Any],
    candidate_files: List[Dict[str, Any]],
) -> Dict[str, Any]:
    merged = dict(base_core_blobs or {})
    for item in candidate_files or []:
        path = str(item.get("path") or "").strip()
        content = str(item.get("content") or "")
        if path and content:
            merged[f"candidate::{path}"] = content
    return merged


def _stage_artifact_path(req_id: str, relative_path: str) -> Path:
    # req_id comes from the request and relative_path from LLM output: both are confined.
    req_root = runs_dir() / "kit" / validate_req_id(req_id)
    return resolve_within(req_root, relative_path)


def _write_stage_artifact(req_id: str, relative_path: str, content: str) -> Optional[str]:
    try:
        target = _stage_artifact_path(req_id, relative_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        return target.as_posix()
    except Exception as exc:
        log.warning("failed to write stage artifact req=%s path=%s error=%s", req_id, relative_path, exc)
        return None


def _collect_candidate_files_from_output(out: Dict[str, Any], req_id: str) -> Dict[str, str]:
    files = out.get("files") or []
    target_prefix = f"runs/kit/{req_id}/"
    collected: Dict[str, str] = {}

    for item in files:
        path = str(item.get("path") or "").strip()
        content = str(item.get("content") or "")
        if not path or not content:
            continue
        if not path.startswith(target_prefix):
            continue
        collected[path] = content

    return collected

def _append_runtime_guardrail_files(
    files: List[Dict[str, Any]],
    req_id: str,
    *,
    target_contract_text: str,
    file_requirements_text: str,
    promotion_manifest: str | None,
) -> List[Dict[str, Any]]:
    # The orchestrator's contracts, in ci/ (read by the gate, locked) and docs/ (read by follow-up
    # stages and the extension): one content, written by CLike, never re-emitted by the model.
    runtime_files: List[Dict[str, Any]] = [
        {"path": f"runs/kit/{req_id}/{root}/{name}", "content": text}
        for root in ("ci", "docs")
        for name, text in (("TARGET_CONTRACT.json", target_contract_text), ("FILE_REQUIREMENTS.json", file_requirements_text))
    ]

    if promotion_manifest:
        runtime_files.append(
            {
                "path": f"runs/kit/{req_id}/ci/REQ_PROMOTION_MANIFEST.md",
                "content": promotion_manifest,
            }
        )

    return _merge_file_lists_by_path(files or [], runtime_files)
def _merge_file_lists_by_path(base_files: List[Dict[str, Any]], override_files: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    merged: Dict[str, Dict[str, Any]] = {}

    for item in base_files or []:
        path = str(item.get("path") or "").strip()
        if path:
            merged[path] = dict(item)

    for item in override_files or []:
        path = str(item.get("path") or "").strip()
        if path:
            merged[path] = dict(item)

    return list(merged.values())


def _workspace_root_from_payload(payload: Dict[str, Any]) -> Optional[Path]:
    repo_ctx = payload.get("repository_context") or {}
    if not isinstance(repo_ctx, dict):
        repo_ctx = {}

    raw = (
        repo_ctx.get("repo_root")
        or repo_ctx.get("workspace_folder")
        or repo_ctx.get("root")
        or payload.get("workspaceRoot")
        or payload.get("workspace_root")
        or getattr(settings, "WORKSPACE_ROOT", None)
    )
    if not raw:
        return None

    try:
        root = Path(str(raw)).expanduser().resolve()
    except Exception:
        return None
    return root if root.exists() and root.is_dir() else None


def _acceptance_project_root(payload: Dict[str, Any]) -> Optional[Path]:
    """Workspace folder sent by the extension (same root eval/gate use), only if eval may run there."""
    repo_ctx = payload.get("repository_context") or {}
    raw = (repo_ctx.get("workspace_folder") if isinstance(repo_ctx, dict) else None) or payload.get("workspaceRoot")
    if not raw:
        return None
    try:
        root = Path(str(raw)).expanduser().resolve()
    except Exception:
        return None
    return root if gate_integrity.is_eval_project(root) else None


def _kit_repair(payload: Dict[str, Any]) -> Dict[str, Any]:
    """The auto-eval repair request of a /kit payload (empty when this is a normal KIT)."""
    kit = payload.get("kit") if isinstance(payload.get("kit"), dict) else {}
    repair = kit.get("repair")
    return repair if isinstance(repair, dict) and repair else {}


_KIT_FOLLOW_UP_STAGES = {"integrity_eval", "promotion_hardener", "promotion_eval"}


def _kit_follow_up_only(payload: Dict[str, Any]) -> bool:
    """A /kit run of follow-up stages only (e.g. --hardener): it works on the current candidate,
    so it is not a new KIT generation."""
    kit = payload.get("kit") or {}
    phases = {str(p).strip().lower() for p in (kit.get("phases") or [])} if isinstance(kit, dict) else set()
    return bool(phases) and phases <= _KIT_FOLLOW_UP_STAGES


def _follow_up_on_locked_surface(payload: Dict[str, Any], req_id: str) -> bool:
    """Follow-up stages after the first eval: the tests are locked, their changes are governed (L3)."""
    root = _acceptance_project_root(payload)
    return root is not None and _kit_follow_up_only(payload) and gate_integrity.has_lock(root, req_id)


def _kit_acceptance_first(payload: Dict[str, Any]) -> bool:
    """Code-only KIT of the acceptance-first flow: its tests and eval profile are already locked."""
    kit = payload.get("kit") or {}
    phases = [str(p).lower() for p in (kit.get("phases") or [])]
    return bool(isinstance(kit, dict) and kit.get("acceptance_first")) and "acceptance" not in phases


# Outputs of the acceptance stage: the acceptance surface plus its traceability document.
def _acceptance_stage_files(files: List[Dict[str, Any]], req_id: str, warnings: List[str]) -> List[Dict[str, Any]]:
    prefix = f"runs/kit/{req_id}/"
    kept = []
    for item in _filter_req_stage_files(files, req_id):
        rel = str(item.get("path") or "")[len(prefix):]
        if rel.startswith(("test/", "ci/")) or rel == f"docs/ACCEPTANCE_{req_id}.md":
            kept.append(item)
        else:
            warnings.append(f"acceptance_stage_output_dropped:{rel}")
    return kept


def _locked_acceptance_files(payload: Dict[str, Any], req_id: str) -> List[Dict[str, Any]]:
    """The locked test/ and ci/ files of the REQ, read from the workspace (read-only)."""
    root = _acceptance_project_root(payload)
    if root is None:
        return []
    kit_root = root / "runs" / "kit" / validate_req_id(req_id)
    files = []
    for sub in ("test", "ci"):
        base = kit_root / sub
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*")):
            if not path.is_file() or "__pycache__" in path.parts or path.stat().st_size > 200_000:
                continue
            try:
                content = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            files.append({"path": f"runs/kit/{req_id}/{path.relative_to(kit_root).as_posix()}", "content": content})
    return files


def _apply_repair_governance(payload: Dict[str, Any], out: Dict[str, Any], req_id: str) -> None:
    """Auto-eval repair or acceptance-first code KIT: source/docs pass through; acceptance-surface
    changes (ci/, test/) are accepted only as audited, non-weakening amendments of the lock, and so
    are the quality configurations of the KIT (pyproject.toml, tsconfig, eslint…) wherever they are:
    a change that relaxes one is rejected (services/quality_configs.py)."""
    repair = _kit_repair(payload)
    prefix = f"runs/kit/{req_id}/"
    kept: List[Dict[str, Any]] = []
    changes: Dict[str, str] = {}
    # without an eval workspace there is no lock: quality configurations pass through as before
    governed_quality = _acceptance_project_root(payload) is not None
    for item in out.get("files") or []:
        path = str(item.get("path") or "").replace("\\", "/").lstrip("/")
        rel = path[len(prefix):] if path.startswith(prefix) else ""
        if rel.startswith(("ci/", "test/")) or (rel and governed_quality and quality_configs.is_quality_config(rel)):
            changes[rel] = str(item.get("content") or "")
        else:
            kept.append(item)
    warnings = list(out.get("warnings") or [])
    result: Dict[str, Any] = {"accepted": [], "rejected": {}}
    if changes:
        root = _acceptance_project_root(payload)
        if root is None:
            result["rejected"] = {rel: ["no eval workspace: the acceptance surface cannot be amended"] for rel in changes}
        else:
            evidence = "\n".join(
                f"{f.get('name')}\n{f.get('output') or ''}" for f in (repair.get("failures") or []) if isinstance(f, dict)
            )
            reason = (
                f"auto-eval repair cycle {repair.get('cycle')}" if repair
                else "follow-up KIT stage" if _kit_follow_up_only(payload)
                else "acceptance-first code KIT"
            )
            result = gate_integrity.amend_acceptance_surface(root, req_id, changes, reason=reason, evidence=evidence)
        by_rel = {rel: content for rel, content in changes.items()}
        for rel in result.get("accepted") or []:
            kept.append({"path": prefix + rel, "content": by_rel[rel]})
            warnings.append(f"repair_amendment_accepted:{rel}")
        for rel in result.get("unlocked") or []:
            # a test file the lock does not hold: kept, as a local agent's write is
            kept.append({"path": prefix + rel, "content": by_rel[rel]})
        for rel in result.get("test_fixes") or []:
            warnings.append(f"repair_test_fixed_review_required:{rel}")
        for rel, issues in (result.get("rejected") or {}).items():
            warnings.append(f"repair_change_rejected:{rel}: {'; '.join(issues)}")
    out["files"] = kept
    out["warnings"] = warnings
    if repair:
        out["repair"] = {"cycle": repair.get("cycle"), "amendments": result}
        # what a rejected change proposed for a locked test: the extension keeps it for the developer
        rejected_tests = {rel: by_rel[rel] for rel in (result.get("rejected") or {}) if rel.startswith("test/") and rel in changes} if changes else {}
        if rejected_tests:
            out["repair"]["rejected_tests"] = rejected_tests
    else:
        out["acceptance_amendments"] = result


def _acceptance_hook(payload: Dict[str, Any], phase: str, req_id: Optional[str]) -> None:
    """WP6: a /kit starts a new generation (lock invalidated); /eval locks the acceptance
    surface before any local-agent pre-pass can touch it."""
    if not req_id:
        return
    try:
        root = _acceptance_project_root(payload)
        if root is None:
            return
        if phase == "kit":
            gate_integrity.record_kit_generation(root, req_id)
        elif phase == "eval":
            gate_integrity.ensure_lock(root, req_id)
    except Exception as exc:  # integrity bookkeeping must never break the phase
        log.warning("acceptance hook failed phase=%s req=%s error=%s", phase, req_id, exc)


def _doc_root_from_payload(payload: Dict[str, Any], workspace_root: Path) -> Path:
    raw = payload.get("docRoot") or payload.get("doc_root") or "docs/harper"
    path = Path(str(raw)).expanduser()
    return (path if path.is_absolute() else workspace_root / path).resolve()


def _inject_server_discovered_companion_artifacts(
    *,
    merged: Dict[str, Any],
    core_blobs: Dict[str, Any],
    phase: str,
    req_id: Optional[str],
) -> Dict[str, Any]:
    methodology_context = merged.get("methodology_context")
    if not isinstance(methodology_context, dict) or methodology_context.get("methodology") != "bmad":
        return core_blobs

    workspace_root = _workspace_root_from_payload(merged)
    if workspace_root is None:
        return core_blobs

    collector = CompanionArtifactCollector(
        workspace_root=workspace_root,
        doc_root=_doc_root_from_payload(merged, workspace_root),
        phase=phase,
        methodology_context=methodology_context,
        req_id=req_id,
    )
    discovered = collector.collect()
    if not discovered:
        return core_blobs

    updated_context = dict(methodology_context)
    updated_context["discovered_companion_artifacts"] = discovered
    merged["methodology_context"] = updated_context

    updated_core_blobs = dict(core_blobs or {})
    for item in discovered:
        key = companion_core_blob_key(str(item.get("path") or ""))
        if key != "companion::":
            updated_core_blobs[key] = str(item.get("snippet") or "")

    log.info(
        "harper.methodology companion artifacts discovered phase=%s req=%s count=%d",
        phase,
        req_id or "none",
        len(discovered),
    )
    return updated_core_blobs


def _local_agent_failure(
    *,
    phase: str,
    summary: str,
    warnings: List[str],
    errors: List[str],
    run_id: Any,
    requested: Any,
    reason: str,
    phase_supported: bool,
) -> Dict[str, Any]:
    """Response when a phase selected for a local agent cannot be prepared or run."""
    return {
        "ok": False,
        "phase": phase,
        "echo": "",
        "text": "",
        "files": [],
        "diffs": [],
        "tests": {"passed": 0, "failed": 1, "summary": summary},
        "warnings": warnings,
        "errors": errors,
        "runId": run_id,
        "execution": {
            "requested": requested,
            "selected": "local_agent",
            "reason": reason,
            "phase_supported": phase_supported,
        },
    }


def _attach_bmad_quality_advisory(payload: Dict[str, Any], out: Dict[str, Any]) -> None:
    """BMAD runs: deterministic quality checks of the produced SPEC / plan.json / lane guides
    (services.methodologies.quality_contracts), reported as advisory warnings — they never block."""
    context = payload.get("methodology_context")
    if not isinstance(context, dict) or context.get("methodology") != "bmad":
        return
    reports = []
    for item in out.get("files") or []:
        path = str(item.get("path") or "")
        content = str(item.get("content") or "")
        if path.endswith("docs/harper/SPEC.md"):
            reports.append(evaluate_spec_quality(content))
        elif path.endswith("docs/harper/plan.json"):
            reports.append(evaluate_plan_json_structure(content))
        elif "/lane-guides/" in path and path.endswith(".md"):
            reports.append({**evaluate_lane_guide_structure(content), "path": path})
    if not reports:
        return
    out["bmad_quality"] = reports
    out["warnings"] = [*(out.get("warnings") or []), *(f"bmad_quality:{w}" for r in reports for w in r.get("warnings") or [])]


async def run_phase(phase: str, req_payload: Dict[str, Any]) -> Dict[str, Any]:
    # --- Normalizzazione in dict ---
    if hasattr(req_payload, "model_dump"):
        payload = req_payload.model_dump()   # pydantic -> dict
    elif isinstance(req_payload, dict):
        payload = dict(req_payload)          # defensive copy
    else:
        # last-resort fallback
        try:
            payload = dict(req_payload)      # mapping-like type
        except Exception:
            raise ValueError("Invalid request payload type for HarperService.run_phase")

    merged: Dict[str, Any] = dict(payload or {})
    merged["phase"] = phase
    merged.setdefault("cmd", phase)
    if not isinstance(merged.get("flags"), dict):
        merged["flags"] = {}  # model_dump() yields flags=None, which the gateway rejects (422)
    # A missing/blank runId used to travel as the literal string "None" (WP7.10).
    if not str(merged.get("runId") or "").strip() or str(merged.get("runId")).strip() == "None":
        merged["runId"] = f"{phase}-{uuid.uuid4().hex[:12]}"
    merged = await _normalize_message(merged)
    merged.pop("methodology_context", None)

    methodology_context = resolve_methodology_context(
        phase=phase,
        methodology=merged.get("methodology"),
        agent=merged.get("agent"),
        core_blobs=merged.get("core_blobs") or {},
        require_bmad_core_blobs=True,
    )
    if methodology_context:
        merged["methodology"] = methodology_context.get("methodology")
        merged["agent"] = methodology_context.get("agent")
        merged["methodology_context"] = methodology_context
        log.info(
            "harper.methodology resolved methodology=%s phase=%s agent=%s authority=%s advisory_only=%s selected_bmad_skills=%s",
            methodology_context.get("methodology"),
            phase,
            methodology_context.get("agent") or "none",
            methodology_context.get("authority"),
            methodology_context.get("advisory_only"),
            [
                item.get("id")
                for item in (methodology_context.get("selected_skill_references") or [])
                if isinstance(item, dict)
            ],
        )

    repo_ctx = merged.get("repository_context") or {}
    core_blobs = dict(merged.get("core_blobs") or {})

    repo_access_manifest = build_repo_access_manifest(repo_ctx)
    if repo_access_manifest:
        core_blobs["REPO_ACCESS_MANIFEST.md"] = repo_access_manifest

    repo_structure_evidence = build_repo_structure_evidence(repo_ctx)
    if repo_structure_evidence:
        core_blobs["REPO_STRUCTURE_EVIDENCE.json"] = repo_structure_evidence

    repo_composition_manifest = build_repo_composition_manifest(repo_ctx)
    if repo_composition_manifest:
        core_blobs["REPO_COMPOSITION_MANIFEST.md"] = repo_composition_manifest

    capability_blobs = build_capability_context(repo_ctx, core_blobs=core_blobs)
    if capability_blobs:
        core_blobs.update(capability_blobs)
        log.info(
            "harper.capabilities discovered manifest=%s index=%s",
            "CLIKE_CAPABILITY_MANIFEST.md" in capability_blobs,
            "CLIKE_CAPABILITY_INDEX.json" in capability_blobs,
        )

    # Make enriched core blobs authoritative for the whole phase.
    merged["core_blobs"] = core_blobs


    target_req_id: Optional[str] = None
    namespace_materialization: Dict[str, Any] = {}
    target_contract: Optional[Dict[str, Any]] = None

    if merged.get("phase") == "eval":
        eval_opts = merged.get("eval") or {}
        targets = eval_opts.get("targets") or []
        if not isinstance(targets, list) or len(targets) != 1 or not isinstance(targets[0], str) or not targets[0].strip():
            raise ValueError("Harper /eval requires exactly one target REQ-ID in eval.targets, e.g. { eval: { targets: ['REQ-001'] } }")
        target_req_id = targets[0].strip().upper()
        _acceptance_hook(merged, "eval", target_req_id)

    if merged.get("phase") != "kit":
        core_blobs = _inject_server_discovered_companion_artifacts(
            merged=merged,
            core_blobs=core_blobs,
            phase=phase,
            req_id=target_req_id,
        )
        merged["core_blobs"] = core_blobs

    if merged.get("phase") == "kit":
        kit = merged.get("kit") or {}
        targets = kit.get("targets") or []
        if not isinstance(targets, list) or len(targets) != 1 or not isinstance(targets[0], str) or not targets[0].strip():
            raise ValueError("Harper /kit requires exactly one target REQ-ID in kit.targets, e.g. { kit: { targets: ['REQ-001'] } }")

        target_req_id = targets[0].strip()
        requested_kit_phases = _normalize_requested_kit_phases(kit)
        # an auto-eval repair and an acceptance-first code KIT keep the current KIT generation:
        # the acceptance lock stays in force
        if not _kit_repair(merged) and not _kit_acceptance_first(merged) and not _kit_follow_up_only(merged):
            _acceptance_hook(merged, "kit", target_req_id)
        core_blobs = _inject_server_discovered_companion_artifacts(
            merged=merged,
            core_blobs=core_blobs,
            phase=phase,
            req_id=target_req_id,
        )
        merged["core_blobs"] = core_blobs

        filtered_core_blobs = _filter_core_blobs_for_target_req(
            core_blobs,
            target_req_id,
        )

        repo_ctx = merged.get("repository_context") or {}
        

        working_core_blobs = dict(filtered_core_blobs or {})

        target_contract_text = ""
        file_requirements_text = ""
        promotion_manifest_text = ""
        
        promotion_manifest = build_req_promotion_manifest(repo_ctx, target_req_id)
        promotion_manifest_text = str(promotion_manifest or "")
        if promotion_manifest_text:
            working_core_blobs["REQ_PROMOTION_MANIFEST.md"] = promotion_manifest_text

        target_contract = _extract_target_contract(working_core_blobs, target_req_id)
        if not target_contract:
            raise ValueError(f"TARGET_CONTRACT cannot be derived for {target_req_id}")

        file_requirements = _build_file_requirements(target_contract, working_core_blobs)
        namespace_materialization = dict((file_requirements or {}).get("namespace_materialization") or {})


        target_contract_text = json.dumps(
            target_contract,
            ensure_ascii=False,
            indent=2,
        )
        file_requirements_text = json.dumps(
            file_requirements,
            ensure_ascii=False,
            indent=2,
        )

        working_core_blobs["TARGET_CONTRACT.json"] = target_contract_text
        working_core_blobs["FILE_REQUIREMENTS.json"] = file_requirements_text

        selected_capability_blobs = build_selected_capability_context(
            core_blobs=working_core_blobs,
            target_req_id=target_req_id,
            target_contract=target_contract,
        )
        if selected_capability_blobs:
            working_core_blobs.update(selected_capability_blobs)

        if promotion_manifest:
            working_core_blobs["REQ_PROMOTION_MANIFEST.md"] = promotion_manifest
            _write_stage_artifact(
                target_req_id,
                "ci/REQ_PROMOTION_MANIFEST.md",
                promotion_manifest,
            )

        _write_stage_artifact(
            target_req_id,
            "ci/TARGET_CONTRACT.json",
            target_contract_text,
        )

        _write_stage_artifact(
            target_req_id,
            "ci/FILE_REQUIREMENTS.json",
            file_requirements_text,
        )

        merged["core_blobs"] = working_core_blobs
        log.info(
            "harper.kit guardrails ready req=%s target_contract=%s file_requirements=%s selected_capabilities=%s required_outputs=%d repo_access=%s repo_structure=%s repo_composition=%s canonical_family=%s source_roots=%s test_roots=%s",
            target_req_id,
            "TARGET_CONTRACT.json" in working_core_blobs,
            "FILE_REQUIREMENTS.json" in working_core_blobs,
            "CLIKE_SELECTED_CAPABILITY_CONTEXT.md" in working_core_blobs,
            len((file_requirements or {}).get("required_outputs") or []),
            "REPO_ACCESS_MANIFEST.md" in working_core_blobs,
            "REPO_STRUCTURE_EVIDENCE.json" in working_core_blobs,
            "REPO_COMPOSITION_MANIFEST.md" in working_core_blobs,
            (file_requirements or {}).get("canonical_module_family"),
            (file_requirements or {}).get("expected_source_roots"),
            (file_requirements or {}).get("expected_test_roots"),
        )


    
    # --- model routing (single source of truth) ---
    model_override = merged.get("model")
    profile_hint = merged.get("profileHint")

    execution_preference = normalize_execution_preference(
        merged.get("executionPreference")
    )
    execution_policy = resolve_execution_policy(
        phase=phase,
        execution_preference=execution_preference,
    )
    merged["executionPreference"] = execution_preference
    merged["_execution"] = execution_policy

    # Availability-aware local-agent gate.
    #
    # resolve_execution_policy only reasons about phase + preference; it does not
    # know which local executors the client can actually run. Before building any
    # local package, confirm a runnable executor exists (driven by the
    # localAgentCapabilities the extension reports). If none is available:
    #   - prefer_local_agent / hybrid: fall back to cloud, so we never build a
    #     package the actuator will certainly reject.
    #   - local_agent_only: fail deterministically; never fall back to cloud.
    if execution_policy.get("selected") == "local_agent":
        runnable_local_executor = resolve_local_executor(merged)
        if not runnable_local_executor:
            local_capabilities = merged.get("localAgentCapabilities") or {}
            if execution_preference == "local_agent_only":
                log.warning(
                    "harper.local_agent no runnable executor for phase=%s (agent only) availability=%s",
                    phase,
                    local_capabilities,
                )
                return _local_agent_failure(
                    phase=phase,
                    summary=f"no-local-agent-available-{phase}",
                    warnings=[
                        "execution_selected:local_agent",
                        f"{phase}_not_run",
                    ],
                    errors=[
                        "No local agent executor is available for phase="
                        f"{phase}. Install or enable a supported local agent "
                        "(claude_code, gpt_codex or opencode), or switch Execution away "
                        "from 'agent only'. "
                        f"availability={json.dumps(local_capabilities)}"
                    ],
                    run_id=merged.get("runId"),
                    requested=execution_preference,
                    reason="no_local_executor_available",
                    phase_supported=True,
                )

            execution_policy = dict(execution_policy)
            execution_policy["selected"] = "cloud"
            execution_policy["fallback_applied"] = True
            execution_policy["reason"] = "no_local_executor_available_fallback_to_cloud"
            merged["_execution"] = execution_policy
            log.warning(
                "harper.local_agent no runnable executor for phase=%s; falling back to cloud availability=%s",
                phase,
                local_capabilities,
            )

    if not namespace_materialization:
        try:
            file_requirements_blob = (merged.get("core_blobs") or {}).get("FILE_REQUIREMENTS.json")
            if file_requirements_blob:
                parsed_requirements = json.loads(str(file_requirements_blob or "{}"))
                if isinstance(parsed_requirements, dict):
                    namespace_materialization = dict(parsed_requirements.get("namespace_materialization") or {})
        except Exception:
            namespace_materialization = {}

    if isinstance(merged.get("methodology_context"), dict):
        methodology_context = merged["methodology_context"]

    envelope_active_contract = build_orchestrator_active_output_contract(
        phase=phase,
        runner=str(execution_policy.get("selected") or "cloud"),
        methodology_context=methodology_context,
        req_id=target_req_id,
    )
    context_envelope = build_context_envelope(
        phase=phase,
        req_id=target_req_id,
        execution_mode=str(execution_policy.get("selected") or "cloud"),
        core_blobs=merged.get("core_blobs") or {},
        methodology_context=methodology_context,
        active_output_contract=envelope_active_contract,
        namespace_materialization=namespace_materialization,
        require_bmad_core_blobs=True,
    )
    if methodology_context and methodology_context.get("methodology") == "bmad":
        envelope_bmad = context_envelope.get("bmad_methodology_skills") or {}
        methodology_context = ensure_bmad_skill_context(
            {
                **methodology_context,
                "selected_skill_references": envelope_bmad.get("selected_skill_references") or methodology_context.get("selected_skill_references") or [],
                "selected_skill_context": envelope_bmad.get("selected_skill_context") or methodology_context.get("selected_skill_context") or {},
                "skill_reference_policy": envelope_bmad.get("skill_reference_policy") or methodology_context.get("skill_reference_policy") or {},
            },
            phase=phase,
            agent=methodology_context.get("agent"),
            core_blobs=merged.get("core_blobs") or {},
            require_bmad_core_blobs=True,
        )
        merged["methodology_context"] = methodology_context
        merged["methodology"] = methodology_context.get("methodology")
        merged["agent"] = methodology_context.get("agent")
        context_envelope = build_context_envelope(
            phase=phase,
            req_id=target_req_id,
            execution_mode=str(execution_policy.get("selected") or "cloud"),
            core_blobs=merged.get("core_blobs") or {},
            methodology_context=methodology_context,
            active_output_contract=envelope_active_contract,
            namespace_materialization=namespace_materialization,
            require_bmad_core_blobs=True,
        )
    merged["context_envelope"] = context_envelope
    _raise_if_selected_capabilities_missing(
        phase=phase,
        req_id=target_req_id,
        methodology_context=methodology_context,
        target_contract=target_contract,
        core_blobs=merged.get("core_blobs") or {},
        context_envelope=context_envelope,
    )
    log.info(
        "harper.context_envelope phase=%s req=%s execution=%s clike_packs=%s clike_skills=%s bmad_skills=%s",
        phase,
        target_req_id or "none",
        execution_policy.get("selected") or "cloud",
        context_envelope.get("clike_capabilities", {}).get("selected_packs") or [],
        context_envelope.get("clike_capabilities", {}).get("selected_skills") or [],
        [
            item.get("id")
            for item in context_envelope.get("bmad_methodology_skills", {}).get("selected_skill_references", [])
            if isinstance(item, dict)
        ],
    )

    # Project context sources declared in .clike/context.yaml, for both runners.
    merged["context_sources"] = resolve_context_sources(
        _workspace_root_from_payload(merged), phase,
        release=(extend_options(merged).get("release") or None), phases=context_phases(merged, phase),
    )
    # Capacity profile and journey scenarios of this phase, the same text for both runners (none
    # for a companion-only BMAD role, which writes no canonical document).
    merged["context_sources"]["quality"] = build_quality_context(
        phase=phase, payload=merged, execution_mode=str(execution_policy.get("selected") or "cloud"),
        req_id=target_req_id, workspace_root=_workspace_root_from_payload(merged),
        methodology_context=methodology_context,
    )

    # Orchestrator-owned local agent package.
    #
    # Important:
    # - Cloud path stays unchanged.
    # - Gateway is not called when a safe base /kit local package is intentionally selected.
    # - /eval local-agent is only a pre-pass; canonical CLike eval remains the final judge.
    # - Follow-up KIT phases remain cloud/orchestrator-owned for now.
    if phase in {"idea", "spec", "plan"} and execution_policy.get("selected") == "local_agent":
        log.info(
            "harper.local_agent %s document package requested executor=%s reason=%s",
            phase,
            merged.get("localAgentExecutor") or "auto",
            execution_policy.get("reason"),
        )
        try:
            return attach_context_sources_to_local_package(
                build_document_phase_local_agent_package(
                    phase=phase,
                    payload=merged,
                    execution_policy=execution_policy,
                ),
                merged.get("context_sources"),
            )
        except Exception as exc:
            log.exception("harper.local_agent %s package failed", phase)

            if execution_preference == "local_agent_only":
                return _local_agent_failure(
                    phase=phase,
                    summary=f"local-agent-{phase}-package-failed",
                    warnings=[
                        "execution_selected:local_agent",
                        f"{phase}_not_run",
                    ],
                    errors=[str(exc)],
                    run_id=merged.get("runId"),
                    requested=execution_preference,
                    reason=f"local_agent_{phase}_package_failed",
                    phase_supported=True,
                )

            execution_policy = dict(execution_policy)
            execution_policy["selected"] = "cloud"
            execution_policy["fallback_applied"] = True
            execution_policy["reason"] = f"local_agent_{phase}_package_failed_fallback_to_cloud"
            merged["_execution"] = execution_policy

            log.warning(
                "harper.local_agent %s fallback_to_cloud err=%s",
                phase,
                exc,
            )

    if phase == "eval" and target_req_id and execution_policy.get("selected") == "local_agent":
        log.info(
            "harper.local_agent eval pre-pass package requested req=%s executor=%s reason=%s",
            target_req_id,
            merged.get("localAgentExecutor") or "auto",
            execution_policy.get("reason"),
        )
        try:
            return attach_context_sources_to_local_package(
                build_eval_local_agent_package(
                    payload=merged,
                    req_id=target_req_id,
                    execution_policy=execution_policy,
                ),
                merged.get("context_sources"),
            )
        except Exception as exc:
            log.exception(
                "harper.local_agent eval package failed req=%s",
                target_req_id,
            )

            if execution_preference == "local_agent_only":
                return _local_agent_failure(
                    phase="eval",
                    summary="local-agent-eval-package-failed",
                    warnings=[
                        "execution_selected:local_agent",
                        "canonical_eval_not_run_yet",
                    ],
                    errors=[str(exc)],
                    run_id=merged.get("runId"),
                    requested=execution_preference,
                    reason="local_agent_eval_package_failed",
                    phase_supported=True,
                )

            execution_policy = dict(execution_policy)
            execution_policy["selected"] = "cloud"
            execution_policy["fallback_applied"] = True
            execution_policy["reason"] = "local_agent_eval_package_failed_fallback_to_canonical_eval"
            merged["_execution"] = execution_policy

            log.warning(
                "harper.local_agent eval fallback_to_canonical req=%s err=%s",
                target_req_id,
                exc,
            )

    if phase == "eval":
        # The eval phase has no cloud LLM step: the canonical EvalRunner (/v1/eval/run) decides.
        # A cloud call here used the SPEC prompt and the extension discarded its output (tokens
        # spent for nothing), so the cloud path returns an explicit skip.
        log.info("harper.eval cloud pre-pass skipped req=%s reason=%s", target_req_id, execution_policy.get("reason"))
        return {
            "ok": True,
            "phase": "eval",
            "echo": "",
            "text": "",
            "files": [],
            "diffs": [],
            "tests": {"passed": 0, "failed": 0, "summary": "eval-prepass-skipped"},
            "warnings": ["execution_selected:cloud", "eval_cloud_prepass_skipped", "canonical_eval_decides"],
            "errors": [],
            "runId": merged.get("runId"),
            "execution": execution_policy,
        }

    if phase == "extend" and execution_policy.get("selected") == "local_agent":
        log.info(
            "harper.local_agent extend package requested executor=%s reason=%s",
            merged.get("localAgentExecutor") or "auto",
            execution_policy.get("reason"),
        )
        try:
            return attach_context_sources_to_local_package(
                build_extend_local_agent_package(
                    payload=merged,
                    execution_policy=execution_policy,
                ),
                merged.get("context_sources"),
            )
        except Exception as exc:
            log.exception("harper.local_agent extend package failed")

            if execution_preference == "local_agent_only":
                return _local_agent_failure(
                    phase="extend",
                    summary="local-agent-extend-package-failed",
                    warnings=[
                        "execution_selected:local_agent",
                        "extend_not_run",
                    ],
                    errors=[str(exc)],
                    run_id=merged.get("runId"),
                    requested=execution_preference,
                    reason="local_agent_extend_package_failed",
                    phase_supported=True,
                )

            execution_policy = dict(execution_policy)
            execution_policy["selected"] = "cloud"
            execution_policy["fallback_applied"] = True
            execution_policy["reason"] = "local_agent_extend_package_failed_fallback_to_cloud"
            merged["_execution"] = execution_policy

            log.warning(
                "harper.local_agent extend fallback_to_cloud err=%s",
                exc,
            )

    if phase == "finalize" and execution_policy.get("selected") == "local_agent":
        log.info(
            "harper.local_agent finalize package requested executor=%s reason=%s",
            merged.get("localAgentExecutor") or "auto",
            execution_policy.get("reason"),
        )
        try:
            return attach_context_sources_to_local_package(
                build_finalize_local_agent_package(
                    payload=merged,
                    execution_policy=execution_policy,
                ),
                merged.get("context_sources"),
            )
        except Exception as exc:
            log.exception("harper.local_agent finalize package failed")

            if execution_preference == "local_agent_only":
                return _local_agent_failure(
                    phase="finalize",
                    summary="local-agent-finalize-package-failed",
                    warnings=[
                        "execution_selected:local_agent",
                        "solution_finalize_not_run",
                    ],
                    errors=[str(exc)],
                    run_id=merged.get("runId"),
                    requested=execution_preference,
                    reason="local_agent_finalize_package_failed",
                    phase_supported=True,
                )

            execution_policy = dict(execution_policy)
            execution_policy["selected"] = "cloud"
            execution_policy["fallback_applied"] = True
            execution_policy["reason"] = "local_agent_finalize_package_failed_fallback_to_cloud"
            merged["_execution"] = execution_policy

            log.warning(
                "harper.local_agent finalize fallback_to_cloud err=%s",
                exc,
            )

    if phase == "kit" and target_req_id and execution_policy.get("selected") == "local_agent":
        selected_kit_phases = set(requested_kit_phases or ["kit"])
        # the acceptance-first stage 1 is a KIT package with test/ci/docs roots only
        base_kit_only = selected_kit_phases in ({"kit"}, {"acceptance"})

        if base_kit_only:
            log.info(
                "harper.local_agent package requested req=%s executor=%s reason=%s",
                target_req_id,
                merged.get("localAgentExecutor") or "auto",
                execution_policy.get("reason"),
            )
            try:
                return attach_context_sources_to_local_package(
                    build_kit_local_agent_package(
                        payload=merged,
                        req_id=target_req_id,
                        execution_policy=execution_policy,
                    ),
                    merged.get("context_sources"),
                )
            except Exception as exc:
                log.exception(
                    "harper.local_agent orchestrator_call failed req=%s",
                    target_req_id,
                )

                if execution_preference == "local_agent_only":
                    return _local_agent_failure(
                        phase="kit",
                        summary="local-agent-orchestrator-call-failed",
                        warnings=[
                            "execution_selected:local_agent",
                            "local_agent_called_by:orchestrator",
                        ],
                        errors=[str(exc)],
                        run_id=merged.get("runId"),
                        requested=execution_preference,
                        reason="local_agent_orchestrator_call_failed",
                        phase_supported=True,
                    )

                execution_policy = dict(execution_policy)
                execution_policy["selected"] = "cloud"
                execution_policy["fallback_applied"] = True
                execution_policy["reason"] = "local_agent_runner_failed_fallback_to_cloud"
                merged["_execution"] = execution_policy

                log.warning(
                    "harper.local_agent fallback_to_cloud after runner failure req=%s err=%s",
                    target_req_id,
                    exc,
                )

        if execution_preference == "local_agent_only":
            return _local_agent_failure(
                phase="kit",
                summary="local-agent-follow-up-phase-blocked",
                warnings=[
                    "execution_selected:local_agent",
                    "local_agent_follow_up_phases_blocked",
                ],
                errors=[
                    "Local agent is currently restricted to base /kit only. "
                    f"Requested phases: {', '.join(requested_kit_phases or [])}"
                ],
                run_id=merged.get("runId"),
                requested=execution_preference,
                reason="local_agent_follow_up_phases_blocked",
                phase_supported=False,
            )

        execution_policy = dict(execution_policy)
        execution_policy["selected"] = "cloud"
        execution_policy["fallback_applied"] = True
        execution_policy["reason"] = "local_agent_follow_up_phases_fallback_to_cloud"
        merged["_execution"] = execution_policy
        log.info(
            "harper.local_agent fallback_to_cloud req=%s phases=%s",
            target_req_id,
            requested_kit_phases,
        )

    try:
        llm_sel = await resolve_llm_selection(
            base_url=str(getattr(settings, "GATEWAY_URL", "http://localhost:8000")).rstrip("/"),
            mode="harper",
            phase=phase,
            requested_model=model_override or "auto",
            requested_provider=merged.get("provider"),
            profile_hint=profile_hint,
        )

        if llm_sel.get("model"):
            merged["model"] = llm_sel["model"]
        if llm_sel.get("provider"):
            merged["provider"] = llm_sel["provider"]
        if llm_sel.get("remote_name"):
            merged["remote_name"] = llm_sel["remote_name"]
        if llm_sel.get("profile"):
            merged["profileHint"] = llm_sel["profile"]

        merged["mode_contract"] = llm_sel.get("mode_contract") or {}

        log.info(
            "harper.routing resolved model=%s provider=%s profile=%s override=%s execution_pref=%s execution_selected=%s execution_reason=%s",
            merged.get("model"),
            merged.get("provider"),
            merged.get("profileHint"),
            model_override,
            execution_preference,
            execution_policy.get("selected"),
            execution_policy.get("reason"),
        )
        
    except Exception as e:
        log.warning("harper.routing failed (%s) → proceeding with provided model=%s", e, model_override)

    if phase == "kit" and target_req_id:
        if requested_kit_phases == ["acceptance"]:
            stage_payload = dict(merged)
            stage_payload["phase"] = "acceptance"
            stage_payload["cmd"] = "acceptance"
            out = await _post_phase_run(stage_payload)
            out["phase"] = "kit"
            stage_warnings = list(out.get("warnings") or [])
            out["files"] = _acceptance_stage_files(out.get("files") or [], target_req_id, stage_warnings)
            out["warnings"] = stage_warnings
            out["acceptance_stage"] = True
        elif "kit" in requested_kit_phases:
            if _kit_acceptance_first(merged):
                locked = _locked_acceptance_files(merged, target_req_id)
                merged["core_blobs"] = _inject_candidate_blobs(merged.get("core_blobs") or {}, locked)
                merged["kit"] = {**(merged.get("kit") or {}), "locked_acceptance_files": [f["path"] for f in locked]}
            out = await _post_phase_run(merged)
        else:
            existing_candidate_artifacts = _load_existing_req_candidate_artifacts(target_req_id)
            if not existing_candidate_artifacts:
                raise ValueError(
                    f"No existing candidate files found for {target_req_id}. "
                    f"Run /kit for the base candidate first, or include 'kit' in kit.phases."
                )

            out = {
                "ok": True,
                "phase": "kit",
                "echo": f"Reusing existing candidate files for {target_req_id}",
                "text": "",
                "files": existing_candidate_artifacts,
                "diffs": [],
                "tests": {"passed": 0, "failed": 0, "summary": "n/a"},
                "warnings": [f"base_kit_reused_from_disk:{target_req_id}"],
                "errors": [],
                "runId": merged.get("runId"),
            }
    else:
        out = await _post_phase_run(merged)


    log.info(
        "GATEWAY HARPER RUN RES keys=%s files=%d text=%s",
        ",".join(sorted(out.keys())),
        len(out.get("files") or []),
        "yes" if out.get("text") else "no",
    )
    warnings = list(out.get("warnings") or [])
    warnings.append(f"execution_requested:{execution_preference}")
    warnings.append(f"execution_selected:{execution_policy.get('selected')}")
    warnings.append(f"execution_reason:{execution_policy.get('reason')}")

    if execution_policy.get("fallback_applied"):
        warnings.append("execution_fallback_applied:true")

    out["warnings"] = warnings
    out["execution"] = {
        "requested": execution_preference,
        "selected": execution_policy.get("selected"),
        "reason": execution_policy.get("reason"),
        "phase_supported": execution_policy.get("phase_supported"),
        "claude_enabled": execution_policy.get("claude_enabled"),
        "claude_available": execution_policy.get("claude_available"),
    }

    # --- Deterministic capability enrichment for cloud /plan (parity with the
    # local-agent normalizer). Expands per-REQ selected capability names into a
    # structured `capabilities` block; defensive (no-op on any error). ---
    if phase == "plan":
        try:
            raw_index = (merged.get("core_blobs") or {}).get("CLIKE_CAPABILITY_INDEX.json")
            capability_index = json.loads(raw_index) if raw_index else None
            capability_metadata = build_capability_metadata_map(capability_index)
            for f in out.get("files") or []:
                path = str(f.get("path") or "")
                if path.endswith("plan.json") and isinstance(f.get("content"), str):
                    f["content"] = enrich_plan_json_text(f["content"], capability_metadata)
                    # Read-only coverage diagnostic surfaced into the result so the
                    # (already capability-aware) /eval and /gate phases can cite
                    # expected checks and block on uncovered/unresolved capabilities.
                    try:
                        coverage = build_capability_coverage(json.loads(f["content"]), capability_metadata)
                        out["capability_coverage"] = coverage
                        if coverage.get("unresolved_capability_ids"):
                            out.setdefault("warnings", []).append(
                                "capability_unresolved:" + ",".join(coverage["unresolved_capability_ids"][:20])
                            )
                        if coverage.get("reqs_without_capabilities"):
                            out.setdefault("warnings", []).append(
                                "capability_uncovered_reqs:" + ",".join(coverage["reqs_without_capabilities"][:20])
                            )
                    except Exception:  # pragma: no cover - defensive
                        pass
        except Exception as exc:  # pragma: no cover - defensive
            log.warning("harper.plan capability enrichment skipped: %s", exc)

    # --- Optional KIT follow-up phases (manual by default, chained only if requested) ---
    if phase == "kit" and target_req_id:
        selected_phases = set(requested_kit_phases)
        candidate_files = _collect_candidate_files_from_output(out, target_req_id)

        integrity_review_files: List[Dict[str, Any]] = []
        hardener_required = True
        integrity_verdict = "not_run"

        if "integrity_eval" in selected_phases:
            if candidate_files:
                integrity_payload = dict(merged)
                integrity_payload["phase"] = "integrity_eval"
                integrity_payload["cmd"] = "integrity_eval"

                base_core_blobs = _filter_core_blobs_for_target_req(
                    dict(integrity_payload.get("core_blobs") or {}),
                    target_req_id,
                )
                candidate_artifacts = [
                    {"path": path, "content": content}
                    for path, content in candidate_files.items()
                ]
                integrity_payload["core_blobs"] = _inject_candidate_blobs(
                    base_core_blobs,
                    candidate_artifacts,
                )

                integrity_payload["integrity_eval"] = {
                    "req_id": target_req_id,
                    "mode": "candidate_review",
                }

                log.info(
                    "harper.kit invoking integrity eval req=%s files=%d",
                    target_req_id,
                    len(candidate_files),
                )

                integrity_start = time.time()
                integrity_out = await _post_phase_run(integrity_payload)
                integrity_elapsed = time.time() - integrity_start

                integrity_review_files = _filter_req_stage_files(
                    integrity_out.get("files") or [],
                    target_req_id,
                )

                log.info(
                    "harper.kit integrity eval completed req=%s elapsed=%.3fs valid_files=%d",
                    target_req_id,
                    integrity_elapsed,
                    len(integrity_review_files),
                )

                if integrity_review_files:
                    base_files = out.get("files") or []
                    out["files"] = _merge_file_lists_by_path(base_files, integrity_review_files)
                    out["integrity_eval_applied"] = True
                    out["integrity_eval_file_count"] = len(integrity_review_files)
                else:
                    out["integrity_eval_applied"] = False
                    out["integrity_eval_file_count"] = 0

                hardener_required, integrity_verdict = _should_run_promotion_hardener(
                    integrity_review_files,
                    target_req_id,
                )
                out["integrity_eval_verdict"] = integrity_verdict
                out["promotion_hardener_required"] = hardener_required
            else:
                out["integrity_eval_applied"] = False
                out["integrity_eval_file_count"] = 0
                out["integrity_eval_verdict"] = "no_candidate_files"
                out["promotion_hardener_required"] = False
        else:
            out["integrity_eval_applied"] = False
            out["integrity_eval_file_count"] = 0
            out["integrity_eval_verdict"] = "not_requested"
            out["promotion_hardener_required"] = True

        candidate_file_artifacts = _collect_candidate_file_artifacts_from_output(out, target_req_id)
        req_path_blockers = _detect_req_path_mismatch(target_req_id, candidate_file_artifacts)

        if req_path_blockers:
            out["promotion_eval_applied"] = False
            out["promotion_eval_status"] = "blocked_req_path_mismatch"
            out["promotion_eval_blockers"] = req_path_blockers
            log.warning(
                "harper.kit promotion blockers req=%s blockers=%s",
                target_req_id,
                req_path_blockers,
            )
            return out

        if "promotion_hardener" in selected_phases:
            # N4: the helper called here never existed (NameError on every hardener run).
            bootstrap_blockers = _detect_bootstrap_blockers(
                target_req_id,
                candidate_file_artifacts,
                dict(merged.get("core_blobs") or {}),
            )

            if bootstrap_blockers:
                out["promotion_eval_applied"] = False
                out["promotion_eval_status"] = "blocked_pre_eval"
                out["promotion_eval_blockers"] = bootstrap_blockers
                log.warning(
                    "harper.kit promotion pre-eval blockers req=%s blockers=%s",
                    target_req_id,
                    bootstrap_blockers,
                )
                return out

            if candidate_file_artifacts:
                hardener_payload = dict(merged)
                hardener_payload["phase"] = "promotion_hardener"
                hardener_payload["cmd"] = "promotion_hardener"

                hardener_base_core_blobs = _filter_core_blobs_for_target_req(
                    dict(hardener_payload.get("core_blobs") or {}),
                    target_req_id,
                )
                hardener_payload["core_blobs"] = _inject_candidate_blobs(
                    hardener_base_core_blobs,
                    candidate_file_artifacts,
                )

                hardener_payload["promotion_hardener"] = {
                    "req_id": target_req_id,
                    "mode": "promotion_ready",
                    "integrity_verdict": out.get("integrity_eval_verdict"),
                }

                log.info(
                    "harper.promotion_hardener core_blobs req=%s target_contract=%s file_requirements=%s req_manifest=%s repo_access=%s repo_structure=%s repo_composition=%s",
                    target_req_id,
                    "TARGET_CONTRACT.json" in (hardener_payload.get("core_blobs") or {}),
                    "FILE_REQUIREMENTS.json" in (hardener_payload.get("core_blobs") or {}),
                    "REQ_PROMOTION_MANIFEST.md" in (hardener_payload.get("core_blobs") or {}),
                    "REPO_ACCESS_MANIFEST.md" in (hardener_payload.get("core_blobs") or {}),
                    "REPO_STRUCTURE_EVIDENCE.json" in (hardener_payload.get("core_blobs") or {}),
                    "REPO_COMPOSITION_MANIFEST.md" in (hardener_payload.get("core_blobs") or {}),
                )

                hardener_start = time.time()
                hardener_out = await _post_phase_run(hardener_payload)
                hardener_elapsed = time.time() - hardener_start

                hardener_files = _filter_req_stage_files(
                    hardener_out.get("files") or [],
                    target_req_id,
                )

                log.info(
                    "harper.kit promotion hardener completed req=%s elapsed=%.3fs valid_files=%d",
                    target_req_id,
                    hardener_elapsed,
                    len(hardener_files),
                )

                if hardener_files:
                    base_files = out.get("files") or []
                    out["files"] = _merge_file_lists_by_path(base_files, hardener_files)
                    out["promotion_hardener_applied"] = True
                    out["promotion_hardener_file_count"] = len(hardener_files)
                    out["promotion_hardener_status"] = "applied"
                else:
                    out["promotion_hardener_applied"] = False
                    out["promotion_hardener_file_count"] = 0
                    out["promotion_hardener_status"] = "no_changes"
            else:
                out["promotion_hardener_applied"] = False
                out["promotion_hardener_file_count"] = 0
                out["promotion_hardener_status"] = "no_candidate_files"
        else:
            out["promotion_hardener_applied"] = False
            out["promotion_hardener_file_count"] = 0
            out["promotion_hardener_status"] = "not_requested"

        candidate_after_hardening = _collect_candidate_file_artifacts_from_output(out, target_req_id)

        if "promotion_eval" in selected_phases:
            if candidate_after_hardening:
                promotion_eval_payload = dict(merged)
                promotion_eval_payload["phase"] = "promotion_eval"
                promotion_eval_payload["cmd"] = "promotion_eval"

                promotion_eval_base_core_blobs = _filter_core_blobs_for_target_req(
                    dict(promotion_eval_payload.get("core_blobs") or {}),
                    target_req_id,
                )
                promotion_eval_payload["core_blobs"] = _inject_candidate_blobs(
                    promotion_eval_base_core_blobs,
                    candidate_after_hardening,
                )
                promotion_eval_payload["promotion_eval"] = {
                    "req_id": target_req_id,
                    "mode": "promotion_review",
                    "integrity_verdict": out.get("integrity_eval_verdict"),
                    "promotion_hardener_status": out.get("promotion_hardener_status"),
                }

                log.info(
                    "harper.promotion_eval core_blobs req=%s target_contract=%s file_requirements=%s req_manifest=%s repo_access=%s repo_structure=%s repo_composition=%s",
                    target_req_id,
                    "TARGET_CONTRACT.json" in (promotion_eval_payload.get("core_blobs") or {}),
                    "FILE_REQUIREMENTS.json" in (promotion_eval_payload.get("core_blobs") or {}),
                    "REQ_PROMOTION_MANIFEST.md" in (promotion_eval_payload.get("core_blobs") or {}),
                    "REPO_ACCESS_MANIFEST.md" in (promotion_eval_payload.get("core_blobs") or {}),
                    "REPO_STRUCTURE_EVIDENCE.json" in (promotion_eval_payload.get("core_blobs") or {}),
                    "REPO_COMPOSITION_MANIFEST.md" in (promotion_eval_payload.get("core_blobs") or {}),
                )

                promotion_eval_start = time.time()
                try:
                    promotion_eval_out = await _post_phase_run(promotion_eval_payload)
                    promotion_eval_elapsed = time.time() - promotion_eval_start
                    log.info(
                        "harper.kit promotion eval completed req=%s elapsed=%.3fs files=%d",
                        target_req_id,
                        promotion_eval_elapsed,
                        len((promotion_eval_out or {}).get("files") or []),
                    )
                except httpx.HTTPError as exc:
                    promotion_eval_elapsed = time.time() - promotion_eval_start
                    log.warning(
                        "harper.kit promotion eval transient failure req=%s elapsed=%.3fs error=%s",
                        target_req_id,
                        promotion_eval_elapsed,
                        exc,
                    )
                    out["promotion_eval_applied"] = False
                    out["promotion_eval_status"] = "transient_failure"
                    out["promotion_eval_error"] = str(exc)
                    return out

                promotion_eval_files = _filter_req_stage_files(
                    promotion_eval_out.get("files") or [],
                    target_req_id,
                )

                if promotion_eval_files:
                    base_files = out.get("files") or []
                    out["files"] = _merge_file_lists_by_path(base_files, promotion_eval_files)
                    out["promotion_eval_applied"] = True
                    out["promotion_eval_file_count"] = len(promotion_eval_files)

                    promotion_eval_report = _read_promotion_eval_report(
                        promotion_eval_files,
                        target_req_id,
                    )
                    if promotion_eval_report:
                        out["promotion_eval_verdict"] = str(
                            promotion_eval_report.get("verdict") or ""
                        ).strip()
                else:
                    out["promotion_eval_applied"] = False
                    out["promotion_eval_file_count"] = 0
            else:
                out["promotion_eval_applied"] = False
                out["promotion_eval_file_count"] = 0
                out["promotion_eval_status"] = "no_candidate_files"
        else:
            out["promotion_eval_applied"] = False
            out["promotion_eval_file_count"] = 0
            out["promotion_eval_status"] = "not_requested"
        out["files"], formatted = autofix_kit_files(out.get("files") or [], target_req_id)
        if formatted:
            out["warnings"] = [*(out.get("warnings") or []), *(f"kit_autofix:{p}" for p in formatted)]
        if _kit_repair(merged) or _kit_acceptance_first(merged) or _follow_up_on_locked_surface(merged, target_req_id):
            # guardrail files are part of the locked acceptance surface: not re-emitted by a repair
            _apply_repair_governance(merged, out, target_req_id)
        else:
            out["files"] = _append_runtime_guardrail_files(
                out.get("files") or [],
                target_req_id,
                target_contract_text=target_contract_text,
                file_requirements_text=file_requirements_text,
                promotion_manifest=promotion_manifest_text or None,
            )
    _attach_bmad_quality_advisory(merged, out)
    log.info(
        "GATEWAY HARPER RUN RES keys=%s files=%d text=%s integrity=%s hardener=%s promotion_eval=%s",
        ",".join(sorted(out.keys())),
        len(out.get("files") or []),
        "yes" if out.get("text") else "no",
        out.get("integrity_eval_applied"),
        out.get("promotion_hardener_applied"),
        out.get("promotion_eval_applied"),
    )
    return out  
