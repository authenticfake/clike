"""The LTC profile of a REQ (``ci/LTC.json``): one reading for the eval runner, the acceptance lock
and test strength, and the rule that says when a change of it weakens the acceptance.

The runner, the lock and test strength used to read the profile three ways: a check the lock did
not see (a ``steps`` profile, the ``expect`` or ``env`` of a check) could change without anyone
noticing. They all read it here now, with the runner's own rules (``normalize_cases``).

A change *weakens* the acceptance when a check is removed or stops blocking, expects another exit
code, gains a runner option through its environment or an environment requirement that can turn a
failure into "environment missing", or when its command (or a setup command) becomes one that
proves less: a different runner, a test path that exists dropped, a filter or a fallback that hides
the exit status (``-k``, ``--collect-only``, ``|| true``, a pipe), a command that rewrites files.
A repair may still fix a command that cannot work in the sandbox (a path that does not exist, an
option the runner lacks): that is the only freedom it has.
"""

from __future__ import annotations

import json
import re
import shlex
from typing import Any, Callable, Dict, List, Optional

from services.quality_configs import HARMLESS_PYTEST_PLUGIN_OFF

# --- reading ---------------------------------------------------------------------------------


def _case(name: Any, run: Any, *, cwd: Any = None, expect: Any = 0, timeout: Any = None, env: Any = None,
          blocking: Any = True, requirements: Any = None, setup: Any = None, **extra: Any) -> Dict[str, Any]:
    case = {
        "name": name,
        "run": run,
        "cwd": cwd,
        "expect": int(expect),
        "timeout": timeout,
        "env": env or {},
        "blocking": bool(blocking),
        "environment_requirements": requirements or [],
    }
    if setup is not None:
        case["setup"] = setup
    case.update(extra)
    return case


def normalize_cases(ltc: Dict[str, Any]) -> List[Dict[str, Any]]:
    """The checks of an LTC profile as the eval runner runs them, for every shape it accepts:
    ``checks``, ``cases``, ``steps``, ``commands`` (a list or a dict by name), a single ``run``."""
    out: List[Dict[str, Any]] = []
    if not isinstance(ltc, dict):
        return out

    if isinstance(ltc.get("checks"), list) and ltc["checks"]:
        for check in ltc["checks"]:
            if not isinstance(check, dict):
                continue
            out.append(_case(
                check.get("id") or check.get("name") or check.get("command") or "check",
                check.get("command") or check.get("run"),
                cwd=check.get("cwd"),
                expect=check.get("expect", check.get("expect_exit", 0)),
                timeout=check.get("timeout"),
                env=check.get("env"),
                blocking=check.get("blocking", check.get("required", True)),
                requirements=check.get("environment_requirements"),
            ))
        return out

    if isinstance(ltc.get("cases"), list) and ltc["cases"]:
        default_cwd = ltc.get("cwd") or ltc.get("working_directory")
        for index, case in enumerate(ltc["cases"], start=1):
            if isinstance(case, str):
                if case.strip():
                    out.append(_case(f"case::{index}", case.strip(), cwd=default_cwd))
                continue
            if not isinstance(case, dict):
                continue
            name = case.get("id") or case.get("name") or case.get("label") or f"case::{index}"
            run = case.get("run") or case.get("command") or case.get("cmd") or case.get("shell")
            cwd = case.get("cwd") or case.get("working_dir") or default_cwd
            if not run:
                out.append(_case(
                    case.get("id") or case.get("name") or f"case::{index}", None, cwd=cwd,
                    timeout=case.get("timeout"), env=case.get("env"), blocking=case.get("blocking", True),
                    requirements=case.get("environment_requirements"), invalid_reason="missing 'run' or 'command'",
                ))
                continue
            out.append(_case(
                name, run, cwd=cwd,
                expect=case.get("expected_exit_code", case.get("expect_exit", case.get("expect", 0))),
                timeout=case.get("timeout"), env=case.get("env"),
                blocking=case.get("blocking", case.get("required", True)),
                requirements=case.get("environment_requirements"), setup=case.get("setup"),
            ))
        return out

    if isinstance(ltc.get("steps"), list) and ltc["steps"]:
        for step in ltc["steps"]:
            if not isinstance(step, dict):
                continue
            out.append(_case(
                step.get("name") or step.get("run") or "step", step.get("run"), cwd=step.get("cwd"),
                expect=step.get("expect_exit", step.get("expect", 0)), timeout=step.get("timeout"),
                env=step.get("env"), blocking=step.get("blocking", True),
                requirements=step.get("environment_requirements"),
            ))
        return out

    commands = ltc.get("commands")
    if isinstance(commands, list) and commands:
        for index, command in enumerate(commands, start=1):
            if isinstance(command, str):
                if command.strip():
                    out.append(_case(f"command::{index}", command.strip(), cwd=ltc.get("cwd")))
                continue
            if not isinstance(command, dict):
                continue
            run = command.get("run") or command.get("command") or command.get("cmd") or command.get("shell")
            if not run:
                continue
            out.append(_case(
                command.get("id") or command.get("name") or command.get("label") or run, run,
                cwd=command.get("cwd") or command.get("working_dir") or ltc.get("cwd"),
                expect=command.get("expected_exit_code", command.get("expect_exit", command.get("expect", 0))),
                timeout=command.get("timeout"), env=command.get("env"),
                blocking=command.get("blocking", command.get("required", True)),
                requirements=command.get("environment_requirements"),
            ))
        return out

    if isinstance(commands, dict) and commands:
        for name, raw in commands.items():
            if isinstance(raw, list):
                run = " && ".join(str(item) for item in raw if str(item).strip())
            elif isinstance(raw, dict):
                run = raw.get("run") or raw.get("command")
            else:
                run = str(raw)
            if not run:
                continue
            spec = raw if isinstance(raw, dict) else {}
            out.append(_case(
                str(name), run, cwd=spec.get("cwd") if spec else ltc.get("cwd"), expect=spec.get("expect", 0),
                timeout=spec.get("timeout"), env=spec.get("env"),
                blocking=spec.get("blocking", spec.get("required", True)),
                requirements=spec.get("environment_requirements"),
            ))
        return out

    if ltc.get("run"):
        out.append(_case(
            "default", ltc.get("run"), cwd=ltc.get("cwd"), expect=ltc.get("expect", 0), timeout=ltc.get("timeout"),
            env=ltc.get("env_case"), requirements=ltc.get("environment_requirements"),
        ))
    return out


def parse(text: str) -> Dict[str, Any]:
    """An LTC document from its text ({} when it is not a JSON object)."""
    try:
        doc = json.loads(text or "{}")
    except ValueError:
        return {}
    return doc if isinstance(doc, dict) else {}


def checks(ltc: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    """Check name -> normalized check (the runner's reading); a repeated name gets ``#2``, ``#3``."""
    out: Dict[str, Dict[str, Any]] = {}
    for case in normalize_cases(ltc):
        name = str(case.get("name") or "check")
        key, n = name, 1
        while key in out:
            n += 1
            key = f"{name}#{n}"
        out[key] = case
    return out


def commands(ltc: Dict[str, Any]) -> Dict[str, str]:
    """Check name -> command."""
    return {name: str(case.get("run") or "") for name, case in checks(ltc).items()}


def setup_commands(ltc: Dict[str, Any]) -> List[str]:
    """The profile-level setup steps (run before the services and the checks)."""
    out: List[str] = []
    for step in ltc.get("setup") or [] if isinstance(ltc, dict) else []:
        item = step if isinstance(step, dict) else {"command": step}
        command = str(item.get("command") or item.get("run") or "").strip()
        if command:
            out.append(command)
    return out


# --- weakening -------------------------------------------------------------------------------

# Options and constructs that run fewer tests, or hide a failure, in the common runners. They are
# looked for outside quoted words (``pip install 'x>=1'`` redirects nothing) and after ``python -m``.
_LAX_PATTERNS = (
    (r"\|\|", "a fallback (||) hides the exit status"),
    (r"(?<![|])\|(?![|])", "a pipe hides the exit status"),
    (r"(?:^|[;&]\s*)(?:true|:)\s*(?:$|[;&])|\bexit\s+0\b", "a command that always succeeds"),
    (r"\bset\s+\+e\b", "set +e ignores failures"),
    (r"(?:^|\s)(?:--collect-only|--co)(?:\s|=|$)", "--collect-only runs no test"),
    # pytest --ignore/--ignore-glob, not --ignore-scripts / --ignore-installed / --ignore-missing-imports
    (r"(?:^|\s)(?:-k|-m)(?:\s|=|$)|--deselect\b|--ignore(?:-glob)?(?=[=\s]|$)", "tests left out (-k / -m / --deselect / --ignore)"),
    (r"--lf\b|--last-failed\b|--sw\b|--stepwise\b|--only-failures\b|--onlyChanged\b|--changedSince\b"
     r"|--findRelatedTests\b|--shard\b", "only part of the tests run"),
    (r"--continue-on-collection-errors\b", "collection errors ignored"),
    (r"--pass-?with-?no-?tests\b|--passWithNoTests\b", "an empty run passes"),
    (r"--testPathIgnorePatterns\b|--testPathPatterns?\b|--testNamePattern\b|(?:^|\s)-t(?:\s|=)|--grep(?:-invert)?\b",
     "tests filtered by name or path"),
    (r"(?:^|\s)-(?:run|skip)(?:\s|=)|--skip\b|--exclude\b", "tests filtered (-run / --skip / --exclude)"),
    (r"--no-run\b|--dry-run\b|--list(?:-?tests)?\b|--listTests\b", "tests are listed or built, not run"),
    (r"(?:^|\s)(?:--config-file|--override-ini|--rootdir|--confcutdir|--noconftest)(?:\s|=|$)",
     "the runner's configuration or plugins overridden"),
)
# pytest's short forms of the same (-c file, -o ini=value, -p plugin): other tools use them otherwise
_PYTEST_OVERRIDE_RE = re.compile(r"(?:^|\s)-[cop](?:\s|=|$)")
_HARMLESS_PLUGIN_OFF_RE = re.compile(r"(?:^|(?<=\s))" + HARMLESS_PYTEST_PLUGIN_OFF)
_LAX_RES = [(re.compile(pattern), reason) for pattern, reason in _LAX_PATTERNS]
_PYTHON_M_RE = re.compile(r"\bpython(?:3(?:\.\d+)?)?\s+-m\s+")
_QUOTED_RE = re.compile(r"'[^']*'|\"(?:\\.|[^\"\\])*\"")
# Constructs that can rewrite the tests, the profile or the reports before or during the run.
_WRITE_RE = re.compile(
    r"(?:^|[\s;&|(])(?:rm|mv|cp|ln|truncate|tee|dd)\s|\bsed\s+(?:-\w*\s+)*-i|\bperl\s+(?:-\w*\s+)*-i"
    r"|(?:^|\s)(?:python3?|node|ruby|perl|php|deno|bun)\s+(?:-\w+\s+)*-[ce]\s|(?<![0-9&])>{1,2}\s*(?!\s*/dev/null)\S"
)
_SEPARATORS_RE = re.compile(r"\s*(?:&&|\|\||;|\||\n)\s*")
_ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_PREFIXES = {"env", "time", "timeout", "nice", "xvfb-run", "sudo", "exec", "command", "stdbuf"}
_RUN_WRAPPERS = {("uv", "run"), ("poetry", "run"), ("pipenv", "run"), ("pdm", "run"), ("hatch", "run"),
                 ("pnpm", "exec"), ("yarn", "exec"), ("bundle", "exec"), ("npm", "exec")}
# the build wrappers run the same tool
_SAME_PROGRAM = {"mvnw": "mvn", "gradlew": "gradle", "python3": "python", "pytest-3": "pytest"}
# options of npm/pnpm/yarn that take a value before the script name
_PM_VALUE_OPTIONS = {"--prefix", "--cwd", "-C", "--dir", "--workspace", "-w", "--filter", "--userconfig"}
_SCRIPT_RE = re.compile(r"\.(?:sh|bash|zsh|py|js|cjs|mjs|ts|rb|pl|ps1)$")
_NOOP_PROGRAMS = {"true", ":", "echo", "printf", "exit", "sleep"}
# Environment variables a repair may set: where modules are found (the sandbox layout differs).
_FREE_ENV = {"PYTHONPATH", "NODE_PATH", "GOPATH", "CLASSPATH", "JAVA_HOME", "PYTHONDONTWRITEBYTECODE", "TZ",
             "LANG", "LC_ALL", "PYTHONUNBUFFERED", "FORCE_COLOR", "NO_COLOR", "CI"}
# a test folder (test/, tests/, spec/, __tests__/, e2e/) or a test file (test_x.py, x_test.go, x.spec.ts)
_TEST_DIR_RE = re.compile(r"(?:^|/)(?:test|tests|spec|__tests__|e2e)(?:/|$)", re.IGNORECASE)
_TEST_FILE_RE = re.compile(r"(?:^|/)(?:test_[\w.-]+|[\w.-]+_test|[\w.-]+\.(?:test|spec))\.\w+$", re.IGNORECASE)
# "every package" patterns (go ./..., cargo --workspace): dropping one narrows the run
_ALL_PACKAGES = {"./...", "...", "--workspace", "--all"}


def _scan_text(command: str) -> str:
    """The command as the lax and write patterns read it: quoted words blanked, ``python -m`` dropped."""
    return _PYTHON_M_RE.sub("", _QUOTED_RE.sub("''", command or ""))


def _words(command: str) -> List[str]:
    try:
        return shlex.split(command, posix=True)
    except ValueError:
        return command.split()


def programs(command: str) -> List[str]:
    """The programs a shell command runs (``python -m pytest`` -> ``pytest``, ``npm run test`` ->
    ``npm:test``, ``bash ci/run.sh`` -> ``run.sh``), without ``cd``/``export`` and env prefixes."""
    out: List[str] = []
    for segment in _SEPARATORS_RE.split(command or ""):
        words = _words(segment)
        while words and (_ENV_ASSIGN_RE.match(words[0]) or words[0] in _PREFIXES):
            prefix = words[0] in _PREFIXES
            words = words[1:]
            while prefix and words and (words[0].startswith("-") or words[0][:1].isdigit()):  # timeout -k 5 300 …
                words = words[1:]
        if not words or words[0] in {"cd", "export", "pushd", "popd", "source", "."}:
            continue
        while len(words) > 1 and (words[0], words[1]) in _RUN_WRAPPERS:
            words = words[2:]
        if words and words[0] == "npx":
            words = [w for w in words[1:] if not w.startswith("-")] or words
        if not words:
            continue
        head = words[0].rsplit("/", 1)[-1]
        head = _SAME_PROGRAM.get(head, head)
        if re.fullmatch(r"python(?:3(?:\.\d+)?)?", head) and len(words) > 2 and words[1] == "-m":
            out.append(words[2])
        elif head in {"bash", "sh", "zsh", "python", "python3", "node", "deno", "bun", "ruby"} and len(words) > 1 \
                and not words[1].startswith("-"):
            out.append(words[1].rsplit("/", 1)[-1])
        elif head in {"npm", "pnpm", "yarn"} and len(words) > 1:
            rest, skip = [], False
            for word in words[1:]:  # npm --prefix web test == cd web && npm test
                if skip:
                    skip = False
                elif word in _PM_VALUE_OPTIONS:
                    skip = True
                elif not word.startswith("-"):
                    rest.append(word)
            if rest[:1] == ["run"]:
                rest = rest[1:]
            out.append(f"{head}:{rest[0]}" if rest else head)
        else:
            out.append(head)
    return out


def _test_paths(command: str) -> List[str]:
    """Arguments of a command that name test files or folders."""
    return [w for w in _words(command) if not w.startswith("-") and (_TEST_DIR_RE.search(w) or _TEST_FILE_RE.search(w))]


def _path_key(path: str) -> str:
    """``./test/`` and ``test`` name the same folder: a narrower path (``test/test_a.py``) does not."""
    key = path.strip().strip("'\"")
    while key.startswith("./"):
        key = key[2:]
    return key.rstrip("/") or key


def command_weakening(before: str, after: str, *, exists: Optional[Callable[[str], bool]] = None) -> List[str]:
    """Why a new command for a check proves less than the old one ([] when it does not).

    ``exists(path)`` tells whether a path named by the old command exists: a test path that exists
    must stay, one that does not (the reason a repair fixes a command) may change."""
    before, after = str(before or ""), str(after or "")
    if before.strip() == after.strip():
        return []
    issues: List[str] = []
    scan_before, scan_after = _scan_text(before), _scan_text(after)
    for regex, reason in _LAX_RES:
        if regex.search(scan_after) and not regex.search(scan_before):
            issues.append(reason)
    if _WRITE_RE.search(scan_after) and not _WRITE_RE.search(scan_before):
        issues.append("the command can rewrite files")
    issues += [f"inline {issue}" for issue in _env_weakening(inline_env(before), inline_env(after))]
    plugins_before, plugins_after = (_HARMLESS_PLUGIN_OFF_RE.sub(" ", t) for t in (scan_before, scan_after))
    if "pytest" in programs(after) and _PYTEST_OVERRIDE_RE.search(plugins_after) and not _PYTEST_OVERRIDE_RE.search(plugins_before):
        issues.append("the runner's configuration or plugins overridden")
    old_programs, new_programs = programs(before), programs(after)
    missing = [p for p in old_programs if p not in new_programs and p not in _NOOP_PROGRAMS]
    if missing:
        issues.append(f"runner no longer run: {', '.join(dict.fromkeys(missing))}")
    scripts = [p for p in new_programs if p not in old_programs and _SCRIPT_RE.search(p)]
    if scripts:
        issues.append(f"runs a new script: {', '.join(dict.fromkeys(scripts))}")
    noops = [p for p in new_programs if p in _NOOP_PROGRAMS and p not in old_programs]
    if noops and not [p for p in new_programs if p not in _NOOP_PROGRAMS]:
        issues.append("the command runs nothing")
    kept = {_path_key(p) for p in _test_paths(after)}
    dropped = [p for p in _test_paths(before) if _path_key(p) not in kept and (exists is None or exists(p))]
    if dropped:
        issues.append(f"test path dropped: {', '.join(dict.fromkeys(dropped))}")
    old_words, new_words = set(_words(before)), set(_words(after))
    if (old_words & _ALL_PACKAGES) - new_words:
        issues.append("no longer runs every package")
    if not _test_paths(before) and _test_paths(after) and set(programs(before)) & set(programs(after)):
        # the runner found every test by itself; now it is told which ones
        issues.append(f"tests narrowed to: {', '.join(dict.fromkeys(_test_paths(after)))}")
    return issues


def inline_env(command: str) -> Dict[str, str]:
    """Variables a command sets for its programs (``PYTEST_ADDOPTS=-k x pytest``, ``env X=1 jest``)."""
    out: Dict[str, str] = {}
    for segment in _SEPARATORS_RE.split(command or ""):
        words = _words(segment)
        if words[:1] == ["export"]:
            words = words[1:]
        while words and (words[0] == "env" or _ENV_ASSIGN_RE.match(words[0])):
            if words[0] != "env":
                name, _, value = words[0].partition("=")
                out[name] = value
            words = words[1:]
    return out


def _env_weakening(before: Dict[str, Any], after: Dict[str, Any]) -> List[str]:
    before = {str(k): str(v) for k, v in (before or {}).items()} if isinstance(before, dict) else {}
    after = {str(k): str(v) for k, v in (after or {}).items()} if isinstance(after, dict) else {}
    changed = sorted(k for k in set(before) | set(after) if before.get(k) != after.get(k) and k not in _FREE_ENV)
    return [f"environment changed: {', '.join(changed)}"] if changed else []


def _keyed_checks(ltc: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    """``checks`` keyed for comparison: a check without an id or a name (the runner names it by its
    command) is keyed by its position, so fixing its command does not read as removing it."""
    out: Dict[str, Dict[str, Any]] = {}
    for index, (name, case) in enumerate(checks(ltc).items(), start=1):
        unnamed = name.split("#")[0] == str(case.get("run") or "") or re.fullmatch(r"(?:case|command)::\d+", name)
        out[f"check {index}" if unnamed else name] = case
    return out


def weakening(before_text: str, after_text: str, *, exists: Optional[Callable[[str], bool]] = None,
              strict_commands: bool = False) -> List[str]:
    """Why a new LTC profile weakens the acceptance of the old one.

    ``strict_commands``: any changed command is reported (``check command changed: <name>``), as at
    the gate, where nothing but an audited amendment may change the locked profile. Otherwise (a
    repair) a changed command is reported only when it proves less (``command_weakening``)."""
    old_doc, new_doc = parse(before_text), parse(after_text)
    old, new = _keyed_checks(old_doc), _keyed_checks(new_doc)
    issues = [f"check removed: {k}" for k in old if k not in new]
    for name in (k for k in old if k in new):
        a, b = old[name], new[name]
        if a["blocking"] and not b["blocking"]:
            issues.append(f"check made non-blocking: {name}")
        if a["expect"] != b["expect"]:
            issues.append(f"check expects another exit code: {name}")
        if set(map(str, b["environment_requirements"] or [])) - set(map(str, a["environment_requirements"] or [])):
            issues.append(f"check environment requirement added: {name}")
        issues += [f"{issue}: {name}" for issue in _env_weakening(a["env"], b["env"])]
        if str(a.get("cwd") or ".") != str(b.get("cwd") or "."):
            # the folder a check runs in decides what it finds: it may change only when it does not exist
            if strict_commands or exists is None or exists(str(a.get("cwd") or ".")):
                issues.append(f"check working directory changed: {name}")
        for field in ("run", "setup"):
            old_cmd, new_cmd = str(a.get(field) or ""), str(b.get(field) or "")
            if old_cmd == new_cmd:
                continue
            label = "check command changed" if field == "run" else "check setup changed"
            if strict_commands:
                issues.append(f"{label}: {name}")
            else:
                issues += [f"{label}: {name} ({why})" for why in command_weakening(old_cmd, new_cmd, exists=exists)]
    old_setup = set(setup_commands(old_doc))
    for command in setup_commands(new_doc):
        if command in old_setup:
            continue
        if strict_commands:
            issues.append("profile setup changed")
            break
        why = [w for w in command_weakening("", command) if not w.startswith("runner no longer run")]
        issues += [f"profile setup changed ({w})" for w in why]
    if _env_weakening(old_doc.get("env") or {}, new_doc.get("env") or {}):
        issues += [f"profile {issue}" for issue in _env_weakening(old_doc.get("env") or {}, new_doc.get("env") or {})]
    return issues
