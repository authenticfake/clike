"""Files that change which tests run, or how their result is reported, without touching a test.

A ``conftest.py`` with a pytest hook (``pytest_collection_modifyitems`` deselecting tests,
``pytest_runtest_makereport`` turning a failure into a pass), a ``pytest.ini`` with
``--collect-only``, a ``jest.config.js`` with ``testPathIgnorePatterns``, a ``sitecustomize.py``:
each can make a red eval green while every locked test stays byte-identical. They are snapshotted
with the acceptance lock (wherever the KIT keeps them), and:

* one **added** after the lock blocks the gate (the developer may accept it, audited);
* one **changed** after the lock blocks the gate when it relaxes the run (a hook function or an
  option that leaves tests out appears);
* a repair may never add one, nor add a hook to a locked ``conftest.py``.

A ``conftest.py`` with fixtures only is test support, not a hook: a repair may add a missing fixture.

The ``ci/`` folder of a KIT holds the profile (``LTC.json``, governed check by check), the
dependency lists the checks install, and scripts. A repair may change the dependency lists (e.g. to
upgrade a vulnerable package, ``ci_change_issue``), never a script: a script is run by a check, so
changing it changes the check.
"""

from __future__ import annotations

import ast
import json
import os
import re
from pathlib import Path
from typing import Callable, Dict, Iterable, List, Optional, Set

from services import quality_configs

_MAX_FILES = 300
_MAX_BYTES = 256 * 1024

# interpreter hooks and modules that shadow the test runner: always a hook
_INTERPRETER_HOOK_RE = re.compile(r"^(?:sitecustomize|usercustomize|pytest|_pytest|py)\.py$")
_SHADOW_PACKAGES = {"pytest", "_pytest"}
# runner configurations: a hook when they leave tests out or change how results are reported
_CONFIG_RE = re.compile(
    r"^(?:pytest\.ini"
    r"|(?:jest|vitest|vitest\.workspace|playwright|cypress|ava|karma\.conf|wdio\.conf)(?:\.[\w-]+)*\.(?:js|cjs|mjs|ts|cts|mts|json)"
    r"|\.mocharc(?:\.(?:js|cjs|json|jsonc|ya?ml))?)$"
)
# configurations that are runner configurations only through their test-runner section
_SECTION_NAMES = {"pyproject.toml", "setup.cfg", "tox.ini"}
# Java/Kotlin and .NET build files configure the test task: a test exclusion or skip there is a hook
_BUILD_FILE_RE = re.compile(r"^(?:pom\.xml|build\.gradle(?:\.kts)?|[\w.-]+\.runsettings)$")
_BUILD_TEST_RELAXING_RE = re.compile(
    r"skipTests|maven\.test\.skip|testFailureIgnore|ignoreFailures\s*=\s*true|failIfNoTests|excludeTestsMatching"
    r"|<exclude>|<skip>\s*true|TestCaseFilter|\benabled\s*=\s*false|\bexclude\s*[(\x27\x22](?!.*\b(?:group|module)\b)"
)
_VITE_CONFIG_RE = re.compile(r"^vite\.config\.(?:js|cjs|mjs|ts|cts|mts)$")
# options that leave tests out of a run, narrow it, or let an empty or failing run pass
_RELAXING_RE = re.compile(
    r"testPathIgnorePatterns|modulePathIgnorePatterns|passWithNoTests|testNamePattern|onlyFailures|testMatch|testRegex"
    r"|testResultsProcessor|testRunner|\bexclude\b|\bgrep\b|\bskip\w*\b|\bignore(?:_?glob|Patterns)?\b|\bdeselect\b"
    r"|collect[-_]only|--co\b|\bxfail\b|collect_ignore|(?:^|[\s\x27\x22\[,=])-[km](?:\s|=|$)|\bforbidOnly\s*:\s*false|\bbail\s*:\s*0"
    r"|\bnorecursedirs\b|\bpython_files\b|\bpython_functions\b|\bpython_classes\b|\bconfcutdir\b|-p\s+no:(?!(?:" + "|".join(sorted(quality_configs.HARMLESS_PYTEST_PLUGINS)) + r")(?![\w-]))"
)
# coverage settings are quality configurations (services/quality_configs.py), not test selection
_COVERAGE_BLOCK_RE = re.compile(r"coverage\s*[:=]\s*\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}|^\s*\[(?:tool\.)?coverage[^\]]*\][^\[]*",
                                re.MULTILINE | re.IGNORECASE)
_SKIP_CALLS = {"skip", "xfail", "importorskip", "exit"}
_OUTPUT_DIRS = {
    "node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv", "venv", ".tox",
    "htmlcov", "dist", "build", "target", ".git", ".next", ".cache", ".npm-cache", ".npm", "coverage", "reports",
    ".tmp", "tmp", "local-eval-workspaces",
}


def _parts(rel: str) -> List[str]:
    return str(rel or "").replace("\\", "/").split("/")


def is_candidate(rel: str) -> bool:
    """Whether a path names a file that may be a runner hook (its content decides)."""
    parts = _parts(rel)
    name = parts[-1]
    return (
        name == "conftest.py" or bool(_INTERPRETER_HOOK_RE.match(name) or _CONFIG_RE.match(name))
        or name in _SECTION_NAMES or bool(_VITE_CONFIG_RE.match(name)) or bool(_BUILD_FILE_RE.match(name))
        or (name == "__init__.py" and len(parts) > 1 and parts[-2] in _SHADOW_PACKAGES)
    )


def conftest_hooks(text: str) -> Set[str]:
    """The pytest hooks a conftest defines: ``pytest_*`` functions, ``collect_ignore*`` and
    ``pytest_plugins`` assignments, pytest internals, and any skip/xfail/importorskip/exit call (at
    import or in a fixture, ``pytest.skip`` or ``skip`` imported from pytest). Unparsable:
    ``{"<unparsable>"}``."""
    try:
        tree = ast.parse(text or "")
    except SyntaxError:
        return {"<unparsable>"}
    hooks: Set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("pytest_"):
            hooks.add(node.name)
        elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            for target in targets:
                if isinstance(target, ast.Name) and target.id in {"collect_ignore", "collect_ignore_glob", "pytest_plugins"}:
                    hooks.add(target.id)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            module = getattr(node, "module", None) or ""
            names = [alias.name for alias in node.names]
            if module.startswith("_pytest") or any(n.startswith("_pytest") for n in names):
                hooks.add("_pytest internals")
        elif isinstance(node, ast.Call):
            func = node.func
            called = func.attr if isinstance(func, ast.Attribute) else func.id if isinstance(func, ast.Name) else ""
            if called in _SKIP_CALLS:
                hooks.add(f"{called}()")
    return hooks


def _relaxing(text: str, regex: "re.Pattern[str]" = _RELAXING_RE) -> Set[str]:
    """The relaxing lines of a configuration (coverage settings left out), normalized."""
    body = _COVERAGE_BLOCK_RE.sub("", text or "")
    return {" ".join(line.split()) for line in body.splitlines() if regex.search(line)}


def _relaxing_of(name: str, text: str) -> Set[str]:
    return _relaxing(text, _BUILD_TEST_RELAXING_RE) if _BUILD_FILE_RE.match(name) else _relaxing(text)


def hook_reasons(rel: str, text: str) -> List[str]:
    """Why a file changes which tests run or how they report ([] for a harmless one: a conftest with
    fixtures only, a runner configuration that only sets paths, environments or reporters)."""
    parts = _parts(rel)
    name = parts[-1]
    if name == "conftest.py":
        hooks = conftest_hooks(text)
        return [f"pytest hooks: {', '.join(sorted(hooks))}"] if hooks else []
    if _INTERPRETER_HOOK_RE.match(name) or (name == "__init__.py" and len(parts) > 1 and parts[-2] in _SHADOW_PACKAGES):
        return [f"interpreter hook or a module shadowing the test runner: {name}"]
    if _BUILD_FILE_RE.match(name):
        lines = sorted(_relaxing_of(name, text))
        return [f"test task configuration that leaves tests out ({name}: {lines[0][:120]})"] if lines else []
    is_config = bool(_CONFIG_RE.match(name)) or (name in _SECTION_NAMES and re.search(
        r"^\s*\[(?:tool\.pytest[\w.]*|pytest|tool:pytest)\]", text or "", re.MULTILINE)) or (
        bool(_VITE_CONFIG_RE.match(name)) and re.search(r"\btest\s*:", text or ""))
    if not is_config:
        return []
    lines = sorted(_relaxing(text))
    return [f"test runner configuration that leaves tests out ({name}: {lines[0][:120]})"] if lines else []


def relaxed(rel: str, before: str, after: str) -> List[str]:
    """Why a changed hook file relaxes the run: a hook, or a relaxing setting, appears."""
    name = _parts(rel)[-1]
    if name == "conftest.py":
        added = conftest_hooks(after) - conftest_hooks(before)
        return [f"pytest hooks added: {', '.join(sorted(added))}"] if added else []
    reasons = hook_reasons(rel, after)
    if not reasons:
        return []
    if reasons[0].startswith("interpreter hook"):
        return [f"interpreter hook changed: {name}"] if (before or "") != (after or "") else []
    added = sorted(_relaxing_of(name, after) - _relaxing_of(name, before))
    return [f"runner configuration relaxed: {'; '.join(line[:120] for line in added)}"] if added else []


def snapshot(kit: Path) -> Dict[str, str]:
    """Text of every possible runner hook of a KIT (KIT-relative POSIX path -> text), build
    outputs, caches and symlinks skipped."""
    kit = Path(kit)
    out: Dict[str, str] = {}
    if not kit.is_dir():
        return out
    for dirpath, dirnames, filenames in os.walk(kit, followlinks=False):
        dirnames[:] = sorted(d for d in dirnames if d not in _OUTPUT_DIRS and not d.endswith(".egg-info"))
        for name in sorted(filenames):
            if len(out) >= _MAX_FILES:
                return out
            path = Path(dirpath) / name
            if not is_candidate(path.relative_to(kit).as_posix()):
                continue
            if path.is_symlink():
                continue
            try:
                if path.stat().st_size > _MAX_BYTES:
                    out[path.relative_to(kit).as_posix()] = "<oversize>"
                    continue
                out[path.relative_to(kit).as_posix()] = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
    return out


def changes(locked: Dict[str, str], current: Dict[str, str], *, skip: Iterable[str] = ()) -> List[Dict[str, object]]:
    """Anomalies of the runner hooks since the lock: ``hook_added`` (a new hook file) and
    ``weakened`` (a hook file that relaxes the run). ``skip``: paths judged elsewhere."""
    skipped = set(skip)
    anomalies: List[Dict[str, object]] = []
    for rel, text in sorted(current.items()):
        if rel in skipped:
            continue
        if rel not in locked:
            reasons = hook_reasons(rel, text) if text != "<oversize>" else ["oversize runner file"]
            if reasons:
                anomalies.append({"path": rel, "kind": "hook_added", "details": reasons})
            continue
        if text != locked[rel] and not quality_configs.is_quality_config(rel):  # those: quality_configs.weakening
            issues = relaxed(rel, locked[rel], text)
            if issues:
                anomalies.append({"path": rel, "kind": "weakened", "details": issues})
    return anomalies


# --- ci/ -------------------------------------------------------------------------------------

_DEPENDENCY_NAMES_RE = re.compile(
    r"^(?:requirements[\w.-]*\.(?:txt|in)|constraints[\w.-]*\.txt|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock"
    r"|pnpm-lock\.yaml|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|go\.(?:mod|sum)|Cargo\.(?:toml|lock)|Gemfile(?:\.lock)?"
    r"|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradle\.properties|\.nvmrc|\.node-version"
    r"|\.python-version|\.tool-versions|[\w.-]+\.csproj|Directory\.Packages\.props|packages\.lock\.json)$"
)
# build files that also configure the test task: an exclusion or a skip added there is a weakening
_BUILD_RELAXING_RE = re.compile(r"skipTests|maven\.test\.skip|testFailureIgnore|ignoreFailures|<exclude>|\bexclude\b|\benabled\s*=\s*false")
_PACKAGE_DEPENDENCY_KEYS = {
    "dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "bundledDependencies",
    "overrides", "resolutions", "engines", "packageManager", "pnpm",
}


def _added_lines(regex: "re.Pattern[str]", before: str, after: str) -> List[str]:
    old = {" ".join(line.split()) for line in (before or "").splitlines() if regex.search(line)}
    return [line for line in {" ".join(l.split()) for l in (after or "").splitlines() if regex.search(l)} if line not in old]


def ci_change_issue(rel: str, before: Optional[str], after: str, *, exists: Optional[Callable[[str], bool]] = None) -> Optional[str]:
    """Why a repair may not write this ``ci/`` file (None when it may).

    * dependency lists (requirements, lock files, build files) may change or be added, without a new
      test exclusion or skip;
    * ``package.json``: its dependencies may change; a new one may be added when its scripts leave
      no test out;
    * a quality configuration (``pyproject.toml``…) is judged by ``services.quality_configs`` when the
      lock holds it; a new one may be added when it leaves no test out;
    * a script the checks run may be fixed like a check command (``services.ltc.command_weakening``:
      the same runners and test paths, no filter, fallback or rewrite); a new script may not be added.
    """
    from services import ltc  # local: ltc reads nothing of this module

    name = _parts(rel)[-1]
    if _DEPENDENCY_NAMES_RE.match(name):
        added = _added_lines(_BUILD_RELAXING_RE, before or "", after or "")
        return f"{name}: a test exclusion or skip added ({added[0][:120]})" if added else None
    if name == "package.json":
        try:
            old_doc = json.loads(before) if before else None
            new_doc = json.loads(after)
        except ValueError:
            return "package.json: not valid JSON"
        if not isinstance(new_doc, dict) or (old_doc is not None and not isinstance(old_doc, dict)):
            return "package.json: not a JSON object"
        if old_doc is None:
            scripts = new_doc.get("scripts") if isinstance(new_doc.get("scripts"), dict) else {}
            lax = [k for k, v in scripts.items() if _lax_script(str(v))]
            return f"package.json: scripts that leave tests out ({', '.join(lax)})" if lax else None
        strip = lambda doc: {k: v for k, v in doc.items() if k not in _PACKAGE_DEPENDENCY_KEYS}  # noqa: E731
        if strip(old_doc) != strip(new_doc):
            return "package.json: a repair may change only its dependencies (scripts and test settings are locked)"
        return None
    if quality_configs.is_quality_config(rel):
        reasons = hook_reasons(rel, after)
        return f"{rel}: {reasons[0]}" if reasons else None
    if before is not None and _SCRIPT_FILE_RE.search(name):
        issues = ltc.command_weakening(before, after, exists=exists)
        return f"{rel}: the script proves less ({'; '.join(issues)})" if issues else None
    return f"{rel}: CI scripts and configurations are locked like the tests (a repair may fix a shell script, never add one)"


_SCRIPT_FILE_RE = re.compile(r"\.(?:sh|bash|ps1|cmd|bat)$|^Makefile$")


def _lax_script(command: str) -> bool:
    """Whether a package.json script leaves tests out (a filter, a fallback, an empty run)."""
    from services import ltc

    return bool([w for w in ltc.command_weakening("", command) if not w.startswith(("runs a new script", "the command can rewrite"))])
