"""Eval sandbox service (WP6.4).

Runs LTC profiles for eval/gate in a separate container that holds no secrets,
cannot reach the gateway or the vector store, runs as a non-root user on a
read-only root filesystem, and sees the projects directory read-only.

The sandbox trusts only the workspace: it receives a project root and a profile
path, re-validates both against its own allowed roots and loads the LTC from
disk itself. It never accepts commands from the request.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel

import eval_state_seal
import eval_tools
import sandbox_resources
from services import lockfiles
from eval_runner import _SECRET_ENV_NAME_RE, EvalRunner, baseline_runner_args, eval_progress, report_to_dict
from services.gate_integrity import allowed_eval_roots
from utils.safe_paths import UnsafePathError, is_within_any, resolve_within

logging.basicConfig(level=logging.INFO, format="[eval-sandbox] | %(levelname)-8s %(message)s", force=True)
log = logging.getLogger("eval-sandbox")

_leaked = sorted(k for k in os.environ if _SECRET_ENV_NAME_RE.search(k))
if _leaked:
    # Fail closed: a misconfigured deployment must not expose credentials to LTC commands.
    raise RuntimeError(f"eval sandbox refuses to start with credentials in its environment: {_leaked}")

# The judge's state on the eval volume is sealed with a key held in this process's memory only
# (eval_state_seal): a check, a child process, must not be able to read it.
eval_state_seal.protect_process()

app = FastAPI(title="CLike eval sandbox", docs_url=None, redoc_url=None, openapi_url=None)


class SandboxRunRequest(BaseModel):
    project_root: str
    profile: str
    mode: str = "auto"
    verdict: Optional[str] = None
    req_id: Optional[str] = None
    regression: bool = False
    checks: Optional[List[str]] = None
    regression_reqs: Optional[List[str]] = None
    # results of a run on the same inputs, taken instead of running those checks again
    reuse_cases: Optional[List[Dict[str, Any]]] = None
    # test strength: run the checks on the code before the REQ's KIT (services/test_strength.py)
    baseline: bool = False


@app.get("/health")
def health():
    # Processes in use against the limit: zombies piling up mean the container has no init.
    return {"status": "ok", "service": "eval-sandbox", "resources": sandbox_resources.snapshot()}


class ToolsCheckRequest(BaseModel):
    project_root: str
    req_id: Optional[str] = None
    profile: Optional[str] = None


@app.post("/tools/check")
def tools_check(req: ToolsCheckRequest):
    """Native tools the REQ needs that this sandbox lacks (seen with its own PATH and tools volume)."""
    roots = allowed_eval_roots()
    prj = Path(req.project_root).resolve()
    if not roots or not is_within_any(prj, roots) or not prj.is_dir():
        raise HTTPException(status_code=403, detail="project_root is outside the allowed eval roots")
    if req.profile:
        try:
            resolve_within(prj, req.profile, allow_absolute_inside=True)
        except UnsafePathError as exc:
            raise HTTPException(status_code=400, detail=f"invalid profile path: {exc}") from exc
    return eval_tools.check(prj, req.req_id, req.profile)


@app.get("/progress")
def progress(project_root: str, req_id: str):
    """Live progress of the REQ's eval running in this sandbox: phase, checks n/N, regression REQs."""
    roots = allowed_eval_roots()
    prj = Path(project_root).resolve()
    if not roots or not is_within_any(prj, roots):
        raise HTTPException(status_code=403, detail="project_root is outside the allowed eval roots")
    return eval_progress(prj, req_id) or {"state": "unknown"}


@app.post("/run")
async def run(req: SandboxRunRequest, request: Request):
    roots = allowed_eval_roots()
    prj = Path(req.project_root).resolve()
    if not roots or not is_within_any(prj, roots) or not prj.is_dir():
        raise HTTPException(status_code=403, detail="project_root is outside the allowed eval roots")
    try:
        profile_path = resolve_within(prj, req.profile, allow_absolute_inside=True)
    except UnsafePathError as exc:
        raise HTTPException(status_code=400, detail=f"invalid profile path: {exc}") from exc

    manual = (req.mode or "auto").lower() == "manual"
    ltc = None
    if profile_path.is_file():
        try:
            ltc = json.loads(profile_path.read_text(encoding="utf-8"))
        except ValueError as exc:
            raise HTTPException(status_code=422, detail="profile is not valid JSON") from exc
    elif not manual:
        raise HTTPException(status_code=404, detail="profile not found under project_root")

    log.info("run project=%s profile=%s req=%s mode=%s", prj.name, profile_path.name, req.req_id, req.mode)
    cancel = threading.Event()
    runner = EvalRunner(prj, cancel_event=cancel, **baseline_runner_args(req.req_id, req.baseline))
    task = asyncio.create_task(asyncio.to_thread(
        runner.run_profile,
        profile=str(profile_path), ltc=ltc, mode=req.mode or "auto", verdict=req.verdict, req_id=req.req_id,
        regression=req.regression, checks=req.checks, regression_reqs=req.regression_reqs,
        reuse_cases=req.reuse_cases,
    ))
    # An eval whose caller went away is stopped (its processes killed) instead of running on.
    while not task.done():
        await asyncio.wait({task}, timeout=1.0)
        if not task.done() and await request.is_disconnected():
            log.warning("run cancelled: client disconnected project=%s req=%s", prj.name, req.req_id)
            cancel.set()
    return report_to_dict(await task)


class LockRequest(BaseModel):
    project_root: str
    manifest: str


@app.post("/lock")
def lock(req: LockRequest):
    """The lockfile of a KIT manifest, resolved here (registry egress) for an agent that has none.
    Only the manifest path comes from the request; the command is fixed by its type."""
    roots = allowed_eval_roots()
    prj = Path(req.project_root).resolve()
    if not roots or not is_within_any(prj, roots) or not prj.is_dir():
        raise HTTPException(status_code=403, detail="project_root is outside the allowed eval roots")
    log.info("lock project=%s manifest=%s", prj.name, req.manifest)
    return lockfiles.resolve_lock(prj, req.manifest)
