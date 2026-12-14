"""Gate integrity (WP6): acceptance-criteria lock, tamper detection, audited override.

The *acceptance surface* of a REQ is everything under ``runs/kit/<REQ>/test/`` and
``runs/kit/<REQ>/ci/`` (LTC profile, CI scripts, requirements, tests).

* A lock (sha256 per file) is recorded server-side the first time the REQ is
  evaluated after a KIT generation — before any local-agent eval pre-pass — in
  ``CLIKE_STATE_DIR``, which agents cannot write.
* Every eval/gate compares the current surface with the lock. Removed or
  modified files, LTC checks removed or made non-blocking, and newly added skip
  markers block the gate. Added test files are reported but do not block.
* Runner hooks (services/runner_hooks.py: a conftest with pytest hooks, a test-runner
  configuration, an interpreter hook) are locked wherever the KIT keeps them: one added after
  the lock, or one that now relaxes the run, blocks the gate; the developer may accept an added
  one (``/eval REQ --accept``, audited).
* The KIT's quality configurations (linters, type checkers, test runner options, coverage
  thresholds, pre-commit hooks: services/quality_configs.py) are locked with it: a change that
  relaxes one is rejected in a repair and blocks the gate; other changes stay free.
* A new ``/kit`` for the REQ starts a new generation and invalidates the lock.
* A manual gate override requires a reason and is appended to an audit log
  together with a digest of the REQ artifacts.
"""

from __future__ import annotations

import ast
import hashlib
import json
import os
import re
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

import sandbox_resources
from config import runs_dir
from services import ltc as ltc_profile
from services import quality_configs, runner_hooks
from utils.safe_paths import is_within_any, safe_segment, validate_req_id

LOCK_SCHEMA = "clike.acceptance_lock.v1"
_SURFACE_DIRS = ("test", "ci")
_MAX_FILES = 2000
_MAX_FILE_BYTES = 5 * 1024 * 1024
# Outputs written by the eval run itself (reports, coverage, builds, caches): never acceptance.
_OUTPUT_DIRS = {
    "reports", "node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
    ".venv", "venv", ".tox", "htmlcov", "dist", "build", "target", ".coverage",
    # scratch of the eval and of repair agents (tool installs, staged copies, caches)
    ".tmp", "tmp", ".cache", ".npm-cache", ".npm", ".next", "coverage", "local-eval-workspaces",
}
_OUTPUT_SUFFIXES = (".whl", ".pyc", ".egg-info", ".log")
# Documentation (ci/HOWTO.md: how to run the checks) is editable by hand: not acceptance either.
_DOC_SUFFIXES = (".md",)
_OUTPUT_NAMES = {".coverage", "coverage.xml", ".DS_Store"}
# Written by CLike from the plan at every KIT/eval package (inputs to the agent, not acceptance
# criteria of the candidate): rewriting them is never tampering.
_CLIKE_OWNED_NAMES = {"FILE_REQUIREMENTS.json", "TARGET_CONTRACT.json", "REQ_PROMOTION_MANIFEST.md"}

# Markers that disable or skip tests in common frameworks.
_SKIP_MARKER_RE = re.compile(
    r"(@pytest\.mark\.(skip|xfail)\b|pytest\.skip\(|unittest\.skip|@unittest\.skip"
    r"|\b(it|test|describe)\.(skip|todo)\s*\(|\bx(it|describe|test)\s*\("
    r"|@Disabled\b|@Ignore\b|\bt\.Skip(Now|f)?\s*\(|#\[ignore\])"
)


def allowed_eval_roots() -> List[Path]:
    """Roots eval/gate may operate on: DEV_FOLDER (host projects dir) + CLIKE_EVAL_ALLOWED_ROOTS."""
    roots: List[Path] = []
    dev = os.getenv("DEV_FOLDER", "").strip()
    if dev:
        roots.append(Path(dev))
    for raw in os.getenv("CLIKE_EVAL_ALLOWED_ROOTS", "").split(os.pathsep):
        if raw.strip():
            roots.append(Path(raw.strip()))
    return roots


def is_eval_project(project_root: Path) -> bool:
    roots = allowed_eval_roots()
    return bool(roots) and Path(project_root).is_dir() and is_within_any(project_root, roots)


def state_dir() -> Path:
    raw = os.getenv("CLIKE_STATE_DIR") or str(runs_dir() / "state")
    path = Path(raw).resolve()
    path.mkdir(parents=True, exist_ok=True)
    return path


def _project_key(project_root: Path) -> str:
    resolved = str(Path(project_root).resolve())
    return f"{safe_segment(Path(resolved).name, 'project')}-{hashlib.sha256(resolved.encode()).hexdigest()[:12]}"


def _req_state_path(project_root: Path, req_id: str, kind: str) -> Path:
    req = validate_req_id(req_id)
    path = state_dir() / "acceptance" / _project_key(project_root) / f"{req}.{kind}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def _write_json(path: Path, data: Dict[str, Any]) -> None:
    tmp = path.with_suffix(path.suffix + f".{uuid.uuid4().hex[:6]}.tmp")
    tmp.write_text(json.dumps(data, indent=2, sort_keys=True), encoding="utf-8")
    tmp.replace(path)


def _read_json(path: Path) -> Optional[Dict[str, Any]]:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def kit_root(project_root: Path, req_id: str) -> Path:
    return Path(project_root).resolve() / "runs" / "kit" / validate_req_id(req_id)


def is_outside_acceptance(rel: str) -> bool:
    """Whether a kit-relative path under test/ or ci/ is not acceptance: eval outputs
    (ci/reports/**, coverage, builds, caches), documentation (ci/HOWTO.md) and the files CLike
    itself writes from the plan (ci/FILE_REQUIREMENTS.json, ci/TARGET_CONTRACT.json)."""
    parts = rel.split("/")
    if any(part in _OUTPUT_DIRS or part.endswith(".egg-info") for part in parts[:-1]):
        return True
    name = parts[-1]
    if parts[0] == "ci" and len(parts) == 2 and name in _CLIKE_OWNED_NAMES:
        return True
    return name in _OUTPUT_NAMES or name.endswith(_OUTPUT_SUFFIXES) or name.lower().endswith(_DOC_SUFFIXES)


def surface_manifest(project_root: Path, req_id: str) -> Dict[str, str]:
    """sha256 of every regular file of the acceptance surface (relative POSIX path -> digest)."""
    root = kit_root(project_root, req_id)
    files: Dict[str, str] = {}
    # the tests of a project's areas are delivered through root/<area tests>/…: acceptance like test/
    from services.root_files import area_test_roots

    for sub in (*_SURFACE_DIRS, *(f"root/{t}" for t in area_test_roots(project_root))):
        base = root / sub
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*")):
            if len(files) >= _MAX_FILES:
                break
            if path.is_symlink() or not path.is_file():
                continue
            rel = path.relative_to(root).as_posix()
            if is_outside_acceptance(rel):
                continue
            try:
                if path.stat().st_size > _MAX_FILE_BYTES:
                    files[rel] = "oversize:" + str(path.stat().st_size)
                    continue
                files[rel] = hashlib.sha256(path.read_bytes()).hexdigest()
            except OSError:
                continue
    return files


_QUALITY_MAX_BYTES = 256 * 1024


def quality_snapshot(project_root: Path, req_id: str) -> Dict[str, str]:
    """Text of the KIT's quality configurations (linters, type checkers, test runner options,
    coverage thresholds, pre-commit hooks), wherever the KIT keeps them: locked with the
    acceptance surface, so a repair cannot make a check pass by relaxing them."""
    root = kit_root(project_root, req_id)
    out: Dict[str, str] = {}
    if not root.is_dir():
        return out
    for path in sorted(root.rglob("*")):
        if len(out) >= 200:
            break
        rel = path.relative_to(root).as_posix()
        if not quality_configs.is_quality_config(rel) or path.is_symlink() or not path.is_file():
            continue
        if any(part in _OUTPUT_DIRS or part.endswith(".egg-info") for part in rel.split("/")[:-1]):
            continue
        try:
            if path.stat().st_size > _QUALITY_MAX_BYTES:
                continue
            out[rel] = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
    return out


def _quality_issues(rel: str, before: str, after: str) -> List[str]:
    return [f"quality configuration weakened: {issue}" for issue in quality_configs.weakening(rel, before, after)]


def _snapshot_texts(project_root: Path, req_id: str, rels: List[str]) -> Dict[str, str]:
    """Text of LTC/test files kept in the lock to explain later changes (bounded)."""
    root = kit_root(project_root, req_id)
    out: Dict[str, str] = {}
    budget = 2 * 1024 * 1024
    for rel in rels:
        path = root / rel
        if not path.suffix.lower() in {".json", ".py", ".js", ".mjs", ".ts", ".tsx", ".jsx", ".java", ".go", ".rs", ".kt", ".cs"}:
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if len(text) > budget:
            break
        budget -= len(text)
        out[rel] = text
    return out


# --- KIT generations ---------------------------------------------------------

def record_kit_generation(project_root: Path, req_id: str) -> str:
    """A new KIT generation for the REQ: the next eval re-baselines the lock."""
    generation = f"{int(time.time())}-{uuid.uuid4().hex[:8]}"
    _write_json(_req_state_path(project_root, req_id, "generation"), {"generation": generation, "at": time.time()})
    return generation


def _current_generation(project_root: Path, req_id: str) -> str:
    data = _read_json(_req_state_path(project_root, req_id, "generation")) or {}
    return str(data.get("generation") or "initial")


# --- lock ----------------------------------------------------------------------

def has_lock(project_root: Path, req_id: str) -> bool:
    """Whether the REQ's acceptance surface is locked for its current KIT generation."""
    lock = _read_json(_req_state_path(project_root, req_id, "lock"))
    return bool(lock and lock.get("schema") == LOCK_SCHEMA and lock.get("generation") == _current_generation(project_root, req_id))


def ensure_lock(project_root: Path, req_id: str) -> Dict[str, Any]:
    """Return the lock for the current KIT generation, creating it from disk if needed."""
    lock_path = _req_state_path(project_root, req_id, "lock")
    generation = _current_generation(project_root, req_id)
    lock = _read_json(lock_path)
    if lock and lock.get("schema") == LOCK_SCHEMA and lock.get("generation") == generation:
        if "hooks" not in lock:
            # a lock taken before runner hooks were locked: they are baselined now
            lock["hooks"] = runner_hooks.snapshot(kit_root(project_root, req_id))
            _write_json(lock_path, lock)
        return lock
    files = surface_manifest(project_root, req_id)
    lock = {
        "schema": LOCK_SCHEMA,
        "req_id": req_id,
        "generation": generation,
        "created_at": time.time(),
        "files": files,
        "texts": _snapshot_texts(project_root, req_id, list(files)),
        "quality": quality_snapshot(project_root, req_id),
        "hooks": runner_hooks.snapshot(kit_root(project_root, req_id)),
        "digest": hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest(),
    }
    _write_json(lock_path, lock)
    return lock


def _evidence_of(evidence: str, check: str) -> str:
    """The part of the repair evidence (``<check name>\\n<its errors>`` per failure) about one check."""
    match = re.search(rf"^{re.escape(check)}\n", evidence or "", re.MULTILINE)
    return (evidence or "")[match.end():match.end() + 8000] if match else ""


def _needs_container_runtime(issue: str, evidence: str) -> bool:
    """A check made non-blocking because the eval showed it needs a container runtime, which the
    sandbox never has, or a person (an observation, a sign-off): the only way such a check stops
    blocking an eval it cannot pass."""
    prefix = "check made non-blocking: "
    if not issue.startswith(prefix):
        return False
    shown = _evidence_of(evidence, issue[len(prefix):])
    return sandbox_resources.container_runtime_missing(shown) or sandbox_resources.needs_person(shown)


def _ltc_weakening(before: str, after: str) -> List[str]:
    """Every change of the locked profile that is not neutral (the gate: only an audited amendment
    may change a command, an expectation or an environment)."""
    return ltc_profile.weakening(before, after, strict_commands=True)


def _path_exists(project_root: Path, kit: Path) -> Callable[[str], bool]:
    """Whether a path a check command names exists, from the project root or the KIT (a glob counts
    when it matches)."""
    def exists(raw: str) -> bool:
        rel = raw.strip().strip("'\"")
        if not rel or rel.startswith("/") or ".." in rel.split("/"):
            return True  # not a project path: a repair may not drop it
        for base in (Path(project_root), kit):
            if any(ch in rel for ch in "*?[") and any(base.glob(rel)):
                return True
            if (base / rel).exists():
                return True
        return False

    return exists


def compare_with_lock(project_root: Path, req_id: str, lock: Dict[str, Any]) -> Dict[str, Any]:
    """Compare the current acceptance surface with the lock.

    Returns ``{"ok": bool, "anomalies": [...], "added": [...], "lock_digest": ...}``.
    """
    root = kit_root(project_root, req_id)
    # locks written by earlier versions may list ci/reports/** or ci/HOWTO.md: ignore those entries
    locked: Dict[str, str] = {rel: d for rel, d in (lock.get("files") or {}).items() if not is_outside_acceptance(rel)}
    texts: Dict[str, str] = lock.get("texts") or {}
    current = surface_manifest(project_root, req_id)
    anomalies: List[Dict[str, Any]] = []

    for rel, digest in sorted(locked.items()):
        if rel not in current:
            # the manifest is capped at _MAX_FILES: a file left out is "removed" only if it is gone
            path = root / rel
            if path.is_file() and not path.is_symlink():
                try:
                    size = path.stat().st_size
                    current[rel] = ("oversize:" + str(size)) if size > _MAX_FILE_BYTES else hashlib.sha256(path.read_bytes()).hexdigest()
                except OSError:
                    pass
        if rel not in current:
            anomalies.append({"path": rel, "kind": "removed"})
            continue
        if current[rel] == digest:
            continue
        entry: Dict[str, Any] = {"path": rel, "kind": "modified"}
        try:
            new_text = (root / rel).read_text(encoding="utf-8", errors="replace")
        except OSError:
            new_text = ""
        old_text = texts.get(rel)
        if rel.endswith("LTC.json") and old_text is not None:
            details = _ltc_weakening(old_text, new_text)
            if details:
                entry.update(kind="weakened", details=details)
        elif rel in (lock.get("quality") or {}) and _quality_issues(rel, lock["quality"][rel], new_text):
            entry.update(kind="weakened", details=_quality_issues(rel, lock["quality"][rel], new_text))
        elif old_text is not None:
            added = len(_SKIP_MARKER_RE.findall(new_text)) - len(_SKIP_MARKER_RE.findall(old_text))
            if added > 0:
                entry.update(kind="skip_added", details=[f"{added} skip/disable marker(s) added"])
        anomalies.append(entry)

    # quality configurations (src/, root/…): only a change that relaxes them is an anomaly
    flagged = {a["path"] for a in anomalies}
    for rel, before in sorted((lock.get("quality") or {}).items()):
        path = root / rel
        if rel in flagged:
            continue
        if not path.is_file():
            anomalies.append({"path": rel, "kind": "weakened", "details": ["quality configuration removed"]})
            continue
        try:
            after = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        issues = _quality_issues(rel, before, after) if after != before else []
        if issues:
            anomalies.append({"path": rel, "kind": "weakened", "details": issues})

    # runner hooks anywhere in the KIT (conftest hooks, runner configurations): one added after the
    # lock, or one that now relaxes the run, changes the verdict without touching a test
    if isinstance(lock.get("hooks"), dict):
        anomalies += runner_hooks.changes(
            lock["hooks"], runner_hooks.snapshot(root), skip={*locked, *(a["path"] for a in anomalies)},
        )

    added_files = sorted(set(current) - set(locked))
    return {
        "ok": not anomalies,
        "anomalies": anomalies,
        "added": added_files,
        "lock_digest": lock.get("digest"),
        "lock_generation": lock.get("generation"),
    }


# --- test strength ---------------------------------------------------------------------

def surface_digest(project_root: Path, req_id: str) -> str:
    """Digest of the REQ's acceptance surface as it is now (tests and LTC)."""
    return hashlib.sha256(json.dumps(surface_manifest(project_root, req_id), sort_keys=True).encode()).hexdigest()


def test_strength(project_root: Path, req_id: str) -> Optional[Dict[str, Any]]:
    """The test-strength result of the REQ's current KIT generation, while its tests are unchanged
    (a repair that adds a test, or an accepted amendment, measures again)."""
    if not has_lock(project_root, req_id):
        return None
    lock = _read_json(_req_state_path(project_root, req_id, "lock")) or {}
    result = lock.get("test_strength")
    if not isinstance(result, dict) or result.get("surface") != surface_digest(project_root, req_id):
        return None
    return result


def record_test_strength(project_root: Path, req_id: str, result: Dict[str, Any]) -> None:
    """Keep the test-strength result in the lock (state dir, not writable by agents)."""
    lock = ensure_lock(project_root, req_id)
    lock["test_strength"] = {**result, "surface": surface_digest(project_root, req_id), "at": time.time()}
    _write_json(_req_state_path(project_root, req_id, "lock"), lock)


# --- audited override --------------------------------------------------------------

def artifacts_digest(project_root: Path, req_id: str) -> Dict[str, Any]:
    root = kit_root(project_root, req_id)
    files: Dict[str, str] = {}
    if root.is_dir():
        for path in sorted(root.rglob("*")):
            if len(files) >= _MAX_FILES:
                break
            if path.is_symlink() or not path.is_file() or path.stat().st_size > _MAX_FILE_BYTES:
                continue
            files[path.relative_to(root).as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
    return {
        "files": len(files),
        "sha256": hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest(),
    }


def record_override(project_root: Path, req_id: str, *, reason: str, author: str) -> Dict[str, Any]:
    req = validate_req_id(req_id)
    entry = {
        "audit_id": uuid.uuid4().hex,
        "at": time.time(),
        "type": "gate_override",
        "project_root": str(Path(project_root).resolve()),
        "req_id": req,
        "reason": reason,
        "author": author,
        "artifacts": artifacts_digest(project_root, req),
    }
    audit = state_dir() / "audit" / "gate_overrides.jsonl"
    audit.parent.mkdir(parents=True, exist_ok=True)
    with audit.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry, sort_keys=True) + "\n")
    return entry


# --- auto-eval repair amendments -----------------------------------------------------

_LOCKED_TEST_ISSUE = "tests are locked: a repair must make the code pass them, not change them"


def _imports_and_body(source: str):
    tree = ast.parse(source)
    imports = set()
    body = []
    for node in tree.body:
        if isinstance(node, ast.Import):
            imports.update(("", alias.name, alias.asname) for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            module = "." * node.level + (node.module or "")
            imports.update((module, alias.name, alias.asname) for alias in node.names)
        else:
            body.append(node)
    return imports, ast.dump(ast.Module(body=body, type_ignores=[]))


# Errors that show the test itself is wrong (API misuse, broken import or fixture), raised in the
# test file: e.g. "test/x/test_a.py:243: TypeError", "ERROR collecting test/x/test_a.py" or a mypy /
# pyright error on it.
_HARNESS_ERRORS = r"TypeError|AttributeError|NameError|ImportError|ModuleNotFoundError|SyntaxError|IndentationError"
_ASSERTION_CALLS = {"raises", "warns", "approx", "fail", "deprecated_call"}
_SKIP_RE = re.compile(r"\b(?:skip|skipif|xfail|importorskip)\b")


def _harness_error_in(evidence: str, path: Path) -> bool:
    name = re.escape(path.name)
    return bool(
        re.search(rf"{name}:\d+: (?:{_HARNESS_ERRORS})\b", evidence)
        # a type checker error reported on the test file (mypy "x.py:286: error: … [arg-type]",
        # pyright "x.py:286:5 - error: …"), like a TypeScript error on a JS/TS test
        or re.search(rf"{name}:\d+(?::\d+)?:? (?:- )?error: ", evidence)
        or re.search(rf"ERROR collecting [^\n]*{name}", evidence)
        # the test contacts a reserved host that never resolves, its stack in this file
        or (sandbox_resources.unreachable_reserved_host(evidence) is not None
            and re.search(rf"{name}\", line \d+|{name}:\d+", evidence) is not None)
        or re.search(rf"fixture '[^']+' not found[\s\S]{{0,400}}{name}|{name}[\s\S]{{0,400}}fixture '[^']+' not found", evidence)
    )


# Test-API misuse on an assertion line itself, which a harness fix may correct (any language the
# lock reads): the eval reports, on a line of the test file, a call option / keyword argument the
# API does not have. TypeScript "Object literal may only specify known properties, and 'exact' does
# not exist in type 'ByRoleOptions'", mypy 'Unexpected keyword argument "exact"', pyright 'No
# parameter named "exact"', Python "got an unexpected keyword argument 'exact'".
_UNKNOWN_OPTION_RE = re.compile(
    r"'(\w+)' does not exist in type|Unexpected keyword argument \"(\w+)\"|No parameter named \"(\w+)\""
    r"|got an unexpected keyword argument '(\w+)'"
)
_ERROR_AT_RE = re.compile(r"([\w.\-]+)(?:\((\d+),\d+\): error\b|:(\d+)(?::\d+)?:? (?:- )?error\b|:(\d+): TypeError\b)")


def _unknown_options(evidence: str, path: Path) -> Dict[int, set]:
    """Line of this test file -> option names the eval reports as unknown there. An error line
    starts a block that runs to the next error line (TypeScript prints the detail indented below
    it; pytest prints the TypeError message above its "file:line: TypeError" line)."""
    found: Dict[int, set] = {}
    lines = (evidence or "").splitlines()
    for index, line in enumerate(lines):
        at = _ERROR_AT_RE.search(line)
        if not at or at.group(1) != path.name:
            continue
        number = int(next(g for g in at.groups()[1:] if g))
        block = [line]
        if at.group(4):
            block += lines[max(0, index - 6):index]  # pytest: "E   TypeError: … 'exact'" just above
        for follow in lines[index + 1:index + 12]:
            if _ERROR_AT_RE.search(follow):
                break
            block.append(follow)
        for match in _UNKNOWN_OPTION_RE.finditer("\n".join(block)):
            found.setdefault(number, set()).add(next(g for g in match.groups() if g))
    return found


# A string passed to a matcher that takes a pattern is matched literally (Jest/Vitest toMatch,
# toThrow, Playwright toHaveText …): the eval shows the expected "pattern" next to a received value
# that the pattern matches as a regular expression, so the test meant a regex.
_PATTERN_MATCHERS = r"toMatch|toThrow|toThrowError|toHaveText|toContainText|toHaveURL|toHaveTitle"
_LITERAL_PATTERN_RES = (
    re.compile(r"expected (?P<q1>['\"])(?P<received>.*?)(?P=q1) to match (?P<q2>['\"])(?P<pattern>.*?)(?P=q2)"),
    re.compile(r"Expected (?:substring|string|pattern): +\"(?P<pattern>.*)\"\s*\n\s*Received(?: string)?: +\"(?P<received>.*)\""),
    re.compile(r"Expected: +\"(?P<pattern>.*)\"\s*\n\s*Received: +\"(?P<received>.*)\""),
)
_REGEX_META_RE = re.compile(r"\.\*|\.\+|\\[dwsb]|[\^$|]|\[[^\]]+\]|\(\?")


def _literal_patterns(evidence: str, path: Path) -> set:
    """Patterns the eval shows were passed as plain strings to a pattern matcher of this file."""
    if path.name not in (evidence or ""):
        return set()
    patterns = set()
    for regex in _LITERAL_PATTERN_RES:
        for match in regex.finditer(evidence):
            pattern, received = match.group("pattern"), match.group("received")
            if pattern in received or not _REGEX_META_RE.search(pattern):
                continue
            try:
                if re.search(pattern, received):
                    patterns.add(pattern)
            except re.error:
                continue
    return patterns


def _drop_option(line: str, option: str) -> str:
    """The line without the object-literal property ``option`` (``{ name: 'x', exact: true }``)."""
    value = r"(?:'[^']*'|\"[^\"]*\"|`[^`]*`|[\w.]+)"
    line = re.sub(rf"([{{,])\s*{re.escape(option)}\s*:\s*{value}\s*(?=[,}}])", r"\1", line)
    line = re.sub(r"\{\s*,", "{", re.sub(r",\s*,", ",", line))
    line = re.sub(r",\s*\}", " }", line)
    return re.sub(r",\s*\{\s*\}\s*\)", ")", line)


# Playwright: an ambiguous locator ("strict mode violation: getByText('X') resolved to 2 elements")
# in this test file: the correction the eval proves is `.first()` on that locator, nothing else.
_STRICT_MODE_RE = re.compile(r"strict mode violation: (?P<locator>(?:page\.)?getBy\w+\((?:[^()]|\([^()]*\))*\)) resolved to \d+ elements")


def _strict_mode_locators(evidence: str, path: Path) -> set:
    if path.name not in (evidence or ""):
        return set()
    return {m.group("locator").replace("page.", "", 1) for m in _STRICT_MODE_RE.finditer(evidence)}


def _js_corrected(before: str, evidence: str, path: Path) -> Optional[str]:
    """The locked JS/TS test with the API corrections the eval proves (unknown options removed from
    the reported lines, literal patterns passed as regex literals, `.first()` on a locator Playwright
    reports ambiguous), or None when there are none."""
    options = _unknown_options(evidence, path)
    patterns = _literal_patterns(evidence, path)
    strict = _strict_mode_locators(evidence, path)
    if not options and not patterns and not strict:
        return None
    if strict and not options and not patterns:
        text = before
        for locator in strict:
            text = re.sub(re.escape(locator) + r"(?!\.first\(\))", locator + ".first()", text)
        return text if text != before else None
    literal = re.compile(rf"\.({_PATTERN_MATCHERS})\(\s*(['\"])((?:\\.|(?!\2).)*)\2\s*\)")

    def as_regex(match):
        text = re.sub(r"\\(.)", r"\1", match.group(3))
        if text not in patterns:
            return match.group(0)
        return f".{match.group(1)}(/{text.replace('/', chr(92) + '/')}/)"

    lines = before.splitlines()
    for number, names in options.items():
        if 0 < number <= len(lines):
            for name in names:
                lines[number - 1] = _drop_option(lines[number - 1], name)
    return "\n".join(literal.sub(as_regex, line) if patterns else line for line in lines)


class _DropKeywords(ast.NodeTransformer):
    """Removes, from the calls spanning a reported line, the keyword arguments reported unknown."""

    def __init__(self, options: Dict[int, set]):
        self.options = options

    def visit_Call(self, node):
        self.generic_visit(node)
        names = set()
        for number, unknown in self.options.items():
            if node.lineno <= number <= (node.end_lineno or node.lineno):
                names |= unknown
        node.keywords = [k for k in node.keywords if k.arg not in names]
        return node


def _test_contract(source: str, drop_keywords: Optional[Dict[int, set]] = None):
    """What a test asserts: test functions, and per function every assert statement and every
    pytest.raises/warns/approx/fail call. A harness fix must leave this identical, except for the
    keyword arguments the eval reports as unknown on a line (``drop_keywords``: line -> names)."""
    tree = ast.parse(source)
    if drop_keywords:
        tree = _DropKeywords(drop_keywords).visit(tree)
    contract = {}
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("test"):
            checks = []
            for inner in ast.walk(node):
                if isinstance(inner, ast.Assert):
                    checks.append(ast.dump(inner))
                elif isinstance(inner, ast.Call):
                    func = inner.func
                    name = func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", "")
                    if name in _ASSERTION_CALLS:
                        checks.append(ast.dump(inner))
            contract[node.name] = sorted(checks)
    return contract


# JavaScript/TypeScript tests (Vitest, Jest, Playwright, node:test, Mocha).
_JS_TEST_SUFFIXES = {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}
_JS_ASSERTION_RE = re.compile(
    r"\bexpect\s*[.(]|\bassert\w*\s*[.(]|\.(?:to|not)[A-Z.]\w*\s*\(|\.(?:rejects|resolves)\b|\bt\.(?:is|deepEqual|throws)\b"
)
_JS_TITLE_RE = re.compile(r"\b(?:it|test|describe|suite)(?:\.\w+)?\s*\(\s*(['\"`])((?:\\.|(?!\1).)*)\1")
_JS_SKIP_RE = re.compile(
    r"\b(?:it|test|describe|suite)\.(?:skip|only|todo|fails|fixme)\b|\bx(?:it|test|describe)\s*\(|\bf(?:it|describe)\s*\("
    r"|\btest\.describe\.(?:skip|only|fixme)\b"
)
_JS_HARNESS_ERRORS = r"TypeError|ReferenceError|SyntaxError|RangeError"


def _js_harness_error_in(evidence: str, path: Path) -> bool:
    """The eval shows an error raised in this JS/TS test file itself: a TypeScript compile error
    reported on it ("x.test.ts(7,7): error TS2741"), a TypeError/ReferenceError/SyntaxError whose
    stack points into it, or an import it cannot resolve."""
    name = re.escape(path.name)
    return bool(
        re.search(rf"{name}\(\d+,\d+\): error TS\d+", evidence)
        or re.search(rf"{name}:\d+:\d+ - error TS\d+", evidence)
        or re.search(rf"\b(?:{_JS_HARNESS_ERRORS})\b[^\n]*(?:\n[^\n]*){{0,8}}?{name}:\d+", evidence)
        or re.search(rf"(?:Cannot find module|Failed to resolve import|Failed to load url)[^\n]*{name}", evidence)
        or re.search(rf"{name}[^\n]*(?:Cannot find module|Failed to resolve import)", evidence)
        or (sandbox_resources.unreachable_reserved_host(evidence) is not None and re.search(rf"{name}:\d+", evidence) is not None)
    )


def _js_test_contract(source: str):
    """What a JS/TS test asserts: its test/describe titles and every assertion line."""
    titles = sorted(m.group(2) for m in _JS_TITLE_RE.finditer(source))
    assertions = sorted(
        re.sub(r"\s+", "", line) for line in source.splitlines() if _JS_ASSERTION_RE.search(line)
    )
    return titles, assertions


def _js_test_change_issue(path: Path, before: str, content: str, evidence: str) -> Optional[str]:
    corrected = _js_corrected(before, evidence, path)
    if not _js_harness_error_in(evidence, path) and corrected is None:
        return _LOCKED_TEST_ISSUE + " (the eval does not show an error in the test itself)"
    expected = _js_test_contract(before)
    if _js_test_contract(content) != expected and (
        corrected is None or _js_test_contract(content) != _js_test_contract(corrected)
    ):
        return _LOCKED_TEST_ISSUE + " (a test fix must keep every test title and assertion identical)"
    if len(_JS_SKIP_RE.findall(content)) > len(_JS_SKIP_RE.findall(before)):
        return _LOCKED_TEST_ISSUE + " (a test fix cannot add skip/only/todo)"
    return None


def _shared_support_diagnosed(evidence: str, path: Path) -> bool:
    """CLike diagnosed this test-support file (a conftest/helper, not a test module) as the shared
    file the promoted REQs' regressions load and that reads this KIT's files (eval_runner
    _explain_kit_reads): moving the KIT-specific fixtures out of it is the cure. Codex pilot
    2026-11-08: the agent fixed the shared conftest twice and the lock restored it twice."""
    if path.name.startswith("test_") or path.suffix != ".py":
        return False
    if re.search(rf"Cause: the candidate's \S*{re.escape(path.name)} is the shared", evidence or ""):
        return True
    # the regression's "Shared files changed" lists it: a promoted REQ delivers the same file and the
    # cure is to keep what that REQ put there (pilot 1.7.0: the repair did it, the lock restored it)
    shared = (evidence or "").split("[CLike EvalRunner] Shared files changed", 1)
    tail = f"{path.parent.name}/{path.name}"
    return len(shared) == 2 and bool(re.search(rf"^- (?:\S*/)?{re.escape(tail)}\b", shared[1], re.M))


def _test_change_issue(
    path: Path, locked_digest: Optional[str], content: str, evidence: str = "", previous: Optional[str] = None
) -> Optional[str]:
    """Why a change of a locked test is rejected, or None with the kind of accepted change:
    "imports" (only unused imports removed, e.g. for lint) or "test_fix" (the eval showed the test
    itself is wrong: an API-misuse/import/fixture error raised in the test file; every assertion
    stays identical and no skip/xfail is added)."""
    if path.suffix not in {".py", *_JS_TEST_SUFFIXES} or not locked_digest or (previous is None and not path.is_file()):
        return _LOCKED_TEST_ISSUE
    # A local agent has already written the new content: the extension sends the previous one,
    # trusted only if it is the locked version.
    raw = previous.encode("utf-8") if previous is not None else path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != locked_digest:
        return _LOCKED_TEST_ISSUE
    before = raw.decode("utf-8", errors="replace")
    if path.suffix in _JS_TEST_SUFFIXES:
        return _js_test_change_issue(path, before, content, evidence)
    try:
        old_imports, old_body = _imports_and_body(before)
        new_imports, new_body = _imports_and_body(content)
    except SyntaxError:
        return _LOCKED_TEST_ISSUE
    if new_body == old_body and new_imports <= old_imports:
        return None
    if not _harness_error_in(evidence, path) and not _shared_support_diagnosed(evidence, path):
        return _LOCKED_TEST_ISSUE + " (the eval does not show an error in the test itself)"
    if _test_contract(content) != _test_contract(before) and _test_contract(content) != _test_contract(
        before, _unknown_options(evidence, path)
    ):
        return _LOCKED_TEST_ISSUE + " (a test fix must keep every test and assertion identical)"
    if len(_SKIP_RE.findall(content)) > len(_SKIP_RE.findall(before)):
        return _LOCKED_TEST_ISSUE + " (a test fix cannot add skip/xfail)"
    return None


def _test_change_kind(path: Path, content: str, previous: Optional[str] = None) -> str:
    if path.suffix in _JS_TEST_SUFFIXES:
        return "test_fix"
    try:
        before = previous if previous is not None else path.read_text(encoding="utf-8", errors="replace")
        old_imports, old_body = _imports_and_body(before)
        new_imports, new_body = _imports_and_body(content)
    except (OSError, SyntaxError):
        return "test_fix"
    return "imports" if new_body == old_body and new_imports <= old_imports else "test_fix"


def lock_amendments(project_root: Path, req_id: str) -> List[Dict[str, Any]]:
    """Audited amendments of the REQ's acceptance lock (shown in the gate report)."""
    lock = _read_json(_req_state_path(project_root, validate_req_id(req_id), "lock")) or {}
    return list(lock.get("amendments") or [])


# A test definition in Python, JS/TS, Java/Kotlin, Go, C#: a file with one of them is a test file.
_DEFINES_TESTS_RE = re.compile(
    r"^\s*(async\s+)?def\s+test_|^\s*class\s+Test|\b(it|test|describe)\s*\(|@Test\b|func\s+Test\w*\(|\[(Fact|Test|TestMethod)\]",
    re.MULTILINE,
)


def amend_acceptance_surface(
    project_root: Path,
    req_id: str,
    changes: Dict[str, str],
    *,
    reason: str,
    author: str = "auto-eval",
    evidence: str = "",
    previous: Optional[Dict[str, str]] = None,
    deleted: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Accept non-weakening repairs of the locked acceptance surface (auto-eval).

    ``deleted``: KIT-relative files the repair removed. Accepted only for a test-support file that
    defines no test (conftest, fixtures, helpers) and that the eval itself named in ``evidence``
    (e.g. ``structure::shared-conftest`` asks to drop a root conftest that shadows the shared one):
    removing it cannot drop an assertion, and the next eval runs every locked test without it.

    ``changes`` maps KIT-relative paths (``ci/LTC.json``, ``test/...``) to new content.

    * ``test/**``: a repair makes the code pass the locked tests (a test file the lock does not
      hold — new, or added after the lock — is not locked: returned in ``unlocked``, kept as is). Exceptions: a Python test that
      only drops unused imports (lint), and a test the eval shows to be wrong itself
      (``evidence``: an API-misuse/import/fixture error raised in that test file, or for JS/TS a
      TypeScript error reported on it), fixed with every test and assertion unchanged and no
      skip/xfail/only added; such test fixes are marked for the developer's review.
    * ``ci/LTC.json`` may change only the commands of existing checks, and only to a command that
      proves as much (services/ltc.py ``command_weakening``: the same runners, every existing test
      path, no filter, fallback, pipe or file rewrite; e.g. a path that does not exist in the
      sandbox): no check removed, none made non-blocking — except a check the eval showed needs a
      container runtime (docker, podman, compose), which the sandbox never has — and no expected
      exit code, environment or environment requirement changed.
    * other ``ci/**`` files may change only when they are dependency lists (requirements, lock
      files, the dependencies of a package.json), e.g. to upgrade a vulnerable dependency; a CI
      script is run by a check and is locked like the tests.
    * a runner hook (a conftest with pytest hooks, a runner configuration) is never added, and a
      hook is never added to a locked conftest; a conftest with fixtures only is test support.

    ``previous`` (local agents, which write before the check) maps paths to their content before
    the repair; changes equal to the locked content are no-ops.

    Accepted changes update the lock so the following eval does not report them as tampering, and
    every amendment is appended to the audit log.
    """
    req = validate_req_id(req_id)
    lock = ensure_lock(project_root, req)
    root = kit_root(project_root, req)
    files: Dict[str, str] = dict(lock.get("files") or {})
    texts: Dict[str, str] = dict(lock.get("texts") or {})
    quality: Dict[str, str] = dict(lock.get("quality") or {})
    accepted: List[str] = []
    rejected: Dict[str, List[str]] = {}
    unlocked: List[str] = []
    kinds: Dict[str, str] = {}
    previous = {str(k).replace("\\", "/").lstrip("/"): v for k, v in (previous or {}).items()}
    for raw_rel, content in (changes or {}).items():
        rel = str(raw_rel or "").replace("\\", "/").lstrip("/")
        if files.get(rel) == hashlib.sha256(content.encode("utf-8")).hexdigest():
            continue  # already the locked content
        if rel in quality and not rel.startswith(("ci/", "test/")) and quality[rel] == content:
            continue  # unchanged
        if rel in quality and not rel.startswith("test/"):
            # a quality configuration may change (a dependency, a stricter rule), never relax a check
            issues = _quality_issues(rel, quality[rel], content)
            if issues:
                rejected[rel] = issues
                continue
            quality[rel] = content
            if not rel.startswith("ci/"):
                kinds[rel] = "quality_config"
                accepted.append(rel)
                continue
        elif quality_configs.is_quality_config(rel) and not rel.startswith(("ci/", "test/")):
            unlocked.append(rel)  # not in the lock (added after it): kept as written
            continue
        if rel.startswith("test/"):
            if rel not in files:
                hooks = runner_hooks.hook_reasons(rel, content)
                if hooks:
                    # a conftest with hooks or a runner configuration changes which tests run
                    rejected[rel] = [f"a repair may not add a test-runner hook ({'; '.join(hooks)})"]
                    continue
                # not in the lock (added after it, e.g. by an earlier repair): not locked acceptance,
                # like a new file it is left alone; restoring it would undo a repair of an unlocked test
                unlocked.append(rel)
                continue
            if runner_hooks.is_candidate(rel):
                # the locked text first: ``previous`` comes from the client
                before_hook = texts.get(rel, previous.get(rel))
                if before_hook is None and (root / rel).is_file():
                    before_hook = (root / rel).read_text(encoding="utf-8", errors="replace")
                relaxing = runner_hooks.relaxed(rel, before_hook or "", content)
                if relaxing:
                    rejected[rel] = relaxing
                    continue
            issue = _test_change_issue(root / rel, files.get(rel), content, evidence, previous.get(rel))
            if issue:
                rejected[rel] = [issue]
                continue
            kinds[rel] = _test_change_kind(root / rel, content, previous.get(rel))
            files[rel] = hashlib.sha256(content.encode("utf-8")).hexdigest()
            accepted.append(rel)
            continue
        if not rel.startswith("ci/"):
            continue
        if rel.endswith("LTC.json"):
            before = texts.get(rel)
            if before is None and (root / rel).is_file():
                before = (root / rel).read_text(encoding="utf-8", errors="replace")
            # a command may change only to one that proves as much (a path that does not exist in
            # the sandbox, an option the runner lacks): never a filter, a fallback, another runner
            issues = [
                i for i in ltc_profile.weakening(before or "{}", content, exists=_path_exists(project_root, root))
                if not _needs_container_runtime(i, evidence)
            ]
            if issues:
                rejected[rel] = issues
                continue
            texts[rel] = content
        elif rel not in quality:
            # a script run by a check is the check: only dependency lists may change
            before_ci = texts.get(rel, previous.get(rel))  # the locked text first: ``previous`` comes from the client
            if before_ci is None and (root / rel).is_file():
                before_ci = (root / rel).read_text(encoding="utf-8", errors="replace")
            issue = runner_hooks.ci_change_issue(rel, before_ci, content, exists=_path_exists(project_root, root))
            if issue:
                rejected[rel] = [issue]
                continue
        files[rel] = hashlib.sha256(content.encode("utf-8")).hexdigest()
        accepted.append(rel)
    for raw_rel in deleted or []:
        rel = str(raw_rel or "").replace("\\", "/").lstrip("/")
        if rel not in files and rel not in quality:
            continue
        before_text = previous.get(rel) or ""
        if rel in quality and not rel.startswith("test/"):
            rejected[rel] = ["quality configuration weakened: quality configuration removed"]
        elif not rel.startswith("test/"):
            rejected[rel] = ["only test-support files may be removed"]
        elif _DEFINES_TESTS_RE.search(before_text):
            rejected[rel] = ["the file defines tests: locked tests are never removed"]
        elif f"runs/kit/{req}/{rel}" not in (evidence or "") and rel not in (evidence or ""):
            rejected[rel] = ["the eval did not ask to remove it"]
        else:
            files.pop(rel, None)
            texts.pop(rel, None)
            kinds[rel] = "support_removed"
            accepted.append(rel)
    entry: Dict[str, Any] = {}
    if accepted:
        entry = {
            "audit_id": uuid.uuid4().hex,
            "at": time.time(),
            "type": "acceptance_amendment",
            "project_root": str(Path(project_root).resolve()),
            "req_id": req,
            "files": sorted(accepted),
            "reason": reason,
            "author": author,
            "kinds": kinds,
            "review_required": "test_fix" in kinds.values(),
        }
        lock.update({
            "files": files,
            "texts": texts,
            "quality": quality,
            "digest": hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest(),
            "amendments": [*(lock.get("amendments") or []), entry],
        })
        _write_json(_req_state_path(project_root, req, "lock"), lock)
        audit = state_dir() / "audit" / "acceptance_amendments.jsonl"
        audit.parent.mkdir(parents=True, exist_ok=True)
        with audit.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, sort_keys=True) + "\n")
    return {
        "accepted": sorted(accepted),
        "rejected": rejected,
        "unlocked": sorted(unlocked),
        "audit_id": entry.get("audit_id"),
        "test_fixes": sorted(rel for rel, kind in kinds.items() if kind == "test_fix"),
    }


def accept_developer_changes(project_root: Path, req_id: str, *, reason: str, author: str) -> Dict[str, Any]:
    """The developer accepts a deliberate edit of the locked acceptance surface (``/eval REQ --accept``).

    E.g. a promoted REQ's ``ci/LTC.json`` completed by hand: its next regression would otherwise be
    blocked as tampering until a new ``/kit``. Only edits that weaken nothing are accepted (no file
    removed, no LTC check removed, made non-blocking or with a changed command, no skip marker
    added); the others still need a new ``/kit``. Files added after the lock are locked too.
    Every acceptance is recorded in the lock and appended to the audit log, with author and reason.
    """
    req = validate_req_id(req_id)
    lock = ensure_lock(project_root, req)
    integrity = compare_with_lock(project_root, req, lock)
    root = kit_root(project_root, req)
    files: Dict[str, str] = dict(lock.get("files") or {})
    texts: Dict[str, str] = dict(lock.get("texts") or {})
    accepted: List[str] = []
    rejected: Dict[str, List[str]] = {}
    for anomaly in integrity["anomalies"]:
        rel = anomaly["path"]
        if anomaly["kind"] == "hook_added":
            accepted.append(rel)  # the developer's own runner hook: locked from now on
            continue
        if anomaly["kind"] != "modified":
            rejected[rel] = list(anomaly.get("details") or [f"file {anomaly['kind']}"])
            continue
        accepted.append(rel)
    accepted += integrity["added"]
    current = surface_manifest(project_root, req)
    for rel in accepted:
        if rel in current:
            files[rel] = current[rel]
        if rel in texts or rel.endswith("LTC.json"):
            texts[rel] = (root / rel).read_text(encoding="utf-8", errors="replace")
    entry: Dict[str, Any] = {}
    if accepted:
        entry = {
            "audit_id": uuid.uuid4().hex,
            "at": time.time(),
            "type": "acceptance_amendment",
            "project_root": str(Path(project_root).resolve()),
            "req_id": req,
            "files": sorted(accepted),
            "reason": reason,
            "author": author,
            "kinds": {rel: "developer" for rel in accepted},
            "review_required": False,
        }
        hooks = dict(lock.get("hooks") or {})
        current_hooks = runner_hooks.snapshot(root)
        hooks.update({rel: current_hooks[rel] for rel in accepted if rel in current_hooks})
        lock.update({
            "files": files,
            "texts": texts,
            "hooks": hooks,
            "digest": hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest(),
            "amendments": [*(lock.get("amendments") or []), entry],
        })
        _write_json(_req_state_path(project_root, req, "lock"), lock)
        audit = state_dir() / "audit" / "acceptance_amendments.jsonl"
        audit.parent.mkdir(parents=True, exist_ok=True)
        with audit.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, sort_keys=True) + "\n")
    return {
        "req_id": req,
        "accepted": sorted(accepted),
        "rejected": rejected,
        "audit_id": entry.get("audit_id"),
        "ok": not rejected,
    }
