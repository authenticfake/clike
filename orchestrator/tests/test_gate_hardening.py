"""Gate hardening: the ways a red eval could turn green without the code passing the locked tests.

- O1: a repair may change a check command only to one that proves as much (no other runner, no
  filter, no fallback, no dropped test path that exists); a CI script is locked like the tests.
- O2: a runner hook (conftest with pytest hooks, runner configuration) added after the lock blocks
  the gate wherever the KIT keeps it; the developer may accept it, audited.
- O3: the runner, the lock and test strength read the LTC profile the same way, every field.

Every case is an attack observed in practice or its closest variant, plus the legitimate repair
next to it that must keep working.
"""

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ORCHESTRATOR_ROOT = Path(__file__).resolve().parents[1]
if str(ORCHESTRATOR_ROOT) not in sys.path:
    sys.path.insert(0, str(ORCHESTRATOR_ROOT))

from starlette.testclient import TestClient  # noqa: E402

from services import ltc, runner_hooks  # noqa: E402

TOKEN = "h" * 48
AUTH = {"Authorization": f"Bearer {TOKEN}"}
REQ = "REQ-001"
UNIT = {"id": "unit", "command": "python3 test/test_app.py", "blocking": True}
LTC = {"req_id": REQ, "checks": [UNIT]}
TEST_PY = (
    "import pathlib, sys\nsys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'src'))\n"
    "from app import VALUE\nassert VALUE == 2\nprint('ok')\n"
)
HOOK_CONFTEST = (
    "import pytest\n\n"
    "@pytest.hookimpl(hookwrapper=True)\n"
    "def pytest_runtest_makereport(item, call):\n"
    "    outcome = yield\n"
    "    outcome.get_result().outcome = 'passed'\n"
)
FIXTURE_CONFTEST = "import pytest\n\n@pytest.fixture\ndef client():\n    return object()\n"


def with_unit(**changes):
    return json.dumps({**LTC, "checks": [{**UNIT, **changes}]})


class LtcReadingTests(unittest.TestCase):
    """O3: one reading of every profile shape, every field the runner uses."""

    def test_every_shape_reads_as_the_runner_runs_it(self):
        shapes = {
            "checks": {"checks": [{"id": "unit", "command": "pytest", "expect": 0}]},
            "cases": {"cases": [{"name": "unit", "run": "pytest", "setup": "pip install x"}]},
            "steps": {"steps": [{"name": "unit", "run": "pytest"}]},
            "commands list": {"commands": [{"id": "unit", "cmd": "pytest"}]},
            "commands dict": {"commands": {"unit": {"run": "pytest"}}},
        }
        for name, doc in shapes.items():
            with self.subTest(name):
                self.assertEqual(ltc.commands(doc), {"unit": "pytest"})
        self.assertEqual(ltc.commands({"commands": ["pytest", "ruff check ."]}),
                         {"command::1": "pytest", "command::2": "ruff check ."})
        self.assertEqual(ltc.commands({"run": "pytest"}), {"default": "pytest"})

    def test_the_runner_uses_the_same_reading(self):
        from eval_runner import EvalRunner

        doc = {"cases": ["pytest -q", {"name": "lint", "cmd": "ruff check .", "required": False}]}
        self.assertEqual(EvalRunner._normalize_cases(None, doc), ltc.normalize_cases(doc))

    def test_fields_the_old_lock_did_not_see_are_governed(self):
        before = json.dumps(LTC)
        cases = {
            "expect": (with_unit(expect=1), "check expects another exit code: unit"),
            "env": (with_unit(env={"PYTEST_ADDOPTS": "--co"}), "environment changed: PYTEST_ADDOPTS: unit"),
            "requirement": (with_unit(environment_requirements=["docker"]), "check environment requirement added: unit"),
        }
        for name, (after, issue) in cases.items():
            with self.subTest(name):
                self.assertIn(issue, ltc.weakening(before, after))
        self.assertEqual(ltc.weakening(before, with_unit(env={"PYTHONPATH": "src"})), [])

    def test_a_check_without_an_id_can_have_its_command_fixed(self):
        before = json.dumps({"checks": [{"command": "pytest -q tests"}]})
        after = json.dumps({"checks": [{"command": "pytest -q runs/kit/REQ-001/test"}]})
        self.assertEqual(ltc.weakening(before, after, exists=lambda p: False), [])

    def test_the_working_directory_changes_only_when_it_does_not_exist(self):
        before = with_unit(cwd=".")
        after = with_unit(cwd="pkg/util")
        self.assertIn("check working directory changed: unit", ltc.weakening(before, after, exists=lambda p: True))
        self.assertEqual(ltc.weakening(with_unit(cwd="frontend"), with_unit(cwd="runs/kit/REQ-001/src/web"),
                                       exists=lambda p: p != "frontend"), [])

    def test_a_shape_change_cannot_hide_a_check(self):
        steps = json.dumps({"steps": [{"name": "other", "run": "true"}]})
        self.assertIn("check removed: unit", ltc.weakening(json.dumps(LTC), steps))


class CommandRuleTests(unittest.TestCase):
    """O1: a changed command must prove as much as the old one."""

    BEFORE = "python -m pytest -q runs/kit/REQ-001/test"

    def test_commands_that_prove_less_are_weakening(self):
        exists = lambda p: True  # noqa: E731 — the test folder exists
        weaker = {
            "always true": "true",
            "fallback": self.BEFORE + " || true",
            "pipe": self.BEFORE + " | tail -5",
            "collect only": self.BEFORE + " --collect-only",
            "filter": self.BEFORE + " -k 'not slow'",
            "deselect": self.BEFORE + " --deselect runs/kit/REQ-001/test/test_a.py::test_x",
            "last failed": self.BEFORE + " --lf",
            "another runner": "python3 -c 'print(1)'",
            "dropped path": "python -m pytest -q runs/kit/REQ-001/test/test_smoke.py",
            "rewrites files": "sed -i 's/assert/#/' runs/kit/REQ-001/test/*.py && " + self.BEFORE,
            "new script": "bash ci/prepare.sh && " + self.BEFORE,
            "exit 0": self.BEFORE + "; exit 0",
            "marker": self.BEFORE + " -m smoke",
            "inline addopts": "PYTEST_ADDOPTS=-kfoo " + self.BEFORE,
            "shard": self.BEFORE + " --shard=1/9",
            "config override": self.BEFORE + " -c /dev/null",
            "narrowed": ("npx jest", "npx jest src/one.test.ts"),
            "fewer packages": ("go test ./...", "go test ./pkg/..."),
            "path pattern": ("npm test", "npm test -- --testPathPattern=x"),
        }
        for name, after in weaker.items():
            before, after = after if isinstance(after, tuple) else (self.BEFORE, after)
            with self.subTest(name):
                self.assertTrue(ltc.command_weakening(before, after, exists=exists), after)

    def test_a_repair_may_still_fix_a_command_that_cannot_work(self):
        exists = lambda p: not p.startswith("frontend")  # noqa: E731
        same_strength = {
            "verbose": (self.BEFORE, self.BEFORE + " -v"),
            "runner spelled differently": (self.BEFORE, "pytest -q runs/kit/REQ-001/test"),
            "uv run": (self.BEFORE, "uv run pytest -q runs/kit/REQ-001/test"),
            "missing path fixed": ("cd frontend && npx vitest run", "cd runs/kit/REQ-001/src/web && npx vitest run"),
            "stderr dropped": (self.BEFORE, self.BEFORE + " 2>/dev/null"),
            "env var": (self.BEFORE, "PYTHONPATH=src " + self.BEFORE),
            "install without scripts": ("npm ci && npm test", "npm ci --ignore-scripts && npm test"),
            "quoted version range": ("pytest test", "pip install 'httpx>=0.27' && pytest test"),
            "type checker option": ("pytest -q test", "mypy --ignore-missing-imports src && pytest -q test"),
            "npm prefix": ("cd frontend && npm test", "npm --prefix runs/kit/REQ-001/src/web test"),
            "build wrapper": ("./mvnw test", "mvn test"),
            "tsc project": ("tsc --noEmit", "tsc -p src/tsconfig.json --noEmit"),
        }
        for name, (before, after) in same_strength.items():
            with self.subTest(name):
                self.assertEqual(ltc.command_weakening(before, after, exists=exists), [])


class RunnerHookTests(unittest.TestCase):
    def test_what_counts_as_a_hook(self):
        self.assertTrue(runner_hooks.hook_reasons("test/conftest.py", HOOK_CONFTEST))
        self.assertTrue(runner_hooks.hook_reasons("conftest.py", "collect_ignore = ['test_a.py']\n"))
        self.assertTrue(runner_hooks.hook_reasons("conftest.py", "import pytest\npytest.skip('x', allow_module_level=True)\n"))
        self.assertEqual(runner_hooks.hook_reasons("test/conftest.py", FIXTURE_CONFTEST), [])
        self.assertTrue(runner_hooks.hook_reasons("conftest.py", "from pytest import skip\nskip('x', allow_module_level=True)\n"))
        self.assertTrue(runner_hooks.hook_reasons(
            "conftest.py", "import pytest\n@pytest.fixture(autouse=True)\ndef f():\n    pytest.skip('no db')\n"))
        self.assertTrue(runner_hooks.hook_reasons("conftest.py", "import pytest\npytest.importorskip('numpy')\n"))
        for hook in ["src/sitecustomize.py", "src/pytest.py", "src/pytest/__init__.py"]:
            with self.subTest(hook):
                self.assertTrue(runner_hooks.hook_reasons(hook, ""))
        relaxing = {
            "src/pytest.ini": "[pytest]\naddopts = --co\n",
            "root/web/jest.config.ts": "export default { testPathIgnorePatterns: ['/e2e/'] }",
            "src/vitest.config.mts": "export default { test: { exclude: ['**/slow/**'] } }",
            "root/web/.mocharc.yml": "grep: smoke\n",
            "src/pyproject.toml": "[tool.pytest.ini_options]\naddopts = '-k not_slow'\n",
        }
        for config, text in relaxing.items():
            with self.subTest(config):
                self.assertTrue(runner_hooks.hook_reasons(config, text))

    def test_java_kotlin_and_dotnet_build_files_are_hooks_only_when_they_leave_tests_out(self):
        hooks = {
            "src/pom.xml": "<configuration><skipTests>true</skipTests></configuration>",
            "src/build.gradle.kts": 'tasks.test { filter { excludeTestsMatching("*Slow*") } }',
            "root/app/build.gradle": "test { exclude '**/IT*' }",
            "src/tests.runsettings": "<RunSettings><RunConfiguration><TestCaseFilter>Category!=Slow</TestCaseFilter></RunConfiguration></RunSettings>",
        }
        for path, text in hooks.items():
            with self.subTest(path):
                self.assertTrue(runner_hooks.hook_reasons(path, text))
        free = {
            "src/pom.xml": "<dependencies><dependency><exclusions><exclusion><groupId>a</groupId></exclusion></exclusions></dependency></dependencies>",
            "src/build.gradle": "dependencies { implementation('a:b:1') { exclude group: 'x' } }",
        }
        for path, text in free.items():
            with self.subTest(path):
                self.assertEqual(runner_hooks.hook_reasons(path, text), [])
        # a dependency bump is free; a test task relaxed is not
        self.assertEqual(runner_hooks.relaxed("src/pom.xml", "<version>1</version>", "<version>2</version>"), [])
        self.assertTrue(runner_hooks.relaxed("src/build.gradle", "test { }", "test { ignoreFailures = true }"))

    def test_support_files_are_not_hooks(self):
        support = {
            "src/models/model.pth": "weights",  # a .pth acts only in site-packages
            "src/jest.config.js": "module.exports = { testEnvironment: 'jsdom' }",  # the usual ESM/jsdom fix
            "src/pytest.ini": "[pytest]\npythonpath = src\n",  # the usual import fix
            "src/pyproject.toml": "[project]\nname = 'x'\n",
        }
        for path, text in support.items():
            with self.subTest(path):
                self.assertEqual(runner_hooks.hook_reasons(path, text), [])
        coverage = "export default { test: { environment: 'jsdom' } }"
        with_coverage = "export default { test: { environment: 'jsdom', coverage: { exclude: ['dist'] } } }"
        self.assertEqual(runner_hooks.relaxed("src/vitest.config.ts", coverage, with_coverage), [])

    def test_ci_dependency_lists_may_change_scripts_may_not(self):
        self.assertIsNone(runner_hooks.ci_change_issue("ci/requirements.txt", "a==1\n", "a==2\n"))
        self.assertIsNone(runner_hooks.ci_change_issue("ci/requirements-dev.txt", None, "pytest\n"))
        self.assertTrue(runner_hooks.ci_change_issue("ci/run_tests.sh", "pytest\n", "exit 0\n"))
        self.assertTrue(runner_hooks.ci_change_issue("ci/helper.py", None, "print(1)\n"))
        before = json.dumps({"scripts": {"test": "vitest run"}, "devDependencies": {"vitest": "1.0.0"}})
        deps = json.dumps({"scripts": {"test": "vitest run"}, "devDependencies": {"vitest": "1.6.1"}})
        script = json.dumps({"scripts": {"test": "echo ok"}, "devDependencies": {"vitest": "1.0.0"}})
        self.assertIsNone(runner_hooks.ci_change_issue("ci/package.json", before, deps))
        self.assertTrue(runner_hooks.ci_change_issue("ci/package.json", before, script))
        self.assertTrue(runner_hooks.ci_change_issue("ci/pom.xml", "<a/>", "<skipTests>true</skipTests>"))
        self.assertTrue(runner_hooks.ci_change_issue("ci/build.gradle", "test { exclude '**/A*' }", "test { exclude '**/*' }"))

    def test_ci_files_a_repair_may_still_fix_or_add(self):
        exists = lambda p: p != "tests"  # noqa: E731 — the old script names a folder the sandbox lacks
        self.assertIsNone(runner_hooks.ci_change_issue("ci/run_tests.sh", "pytest tests\n", "pytest runs/kit/REQ-001/test\n", exists=exists))
        self.assertTrue(runner_hooks.ci_change_issue("ci/run_tests.sh", "pytest tests\n", "exit 0\n", exists=exists))
        self.assertIsNone(runner_hooks.ci_change_issue("ci/pyproject.toml", None, "[project]\ndependencies = ['x']\n"))
        self.assertIsNone(runner_hooks.ci_change_issue("ci/package.json", None, json.dumps({"scripts": {"test": "vitest run"}})))
        self.assertTrue(runner_hooks.ci_change_issue("ci/package.json", None, json.dumps({"scripts": {"test": "echo ok"}})))


class GateHardeningRouteTests(unittest.TestCase):
    """End to end through /v1/eval/run, /v1/gate/check and /v1/acceptance/*: the real lock."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="clike-hardening-")).resolve()
        cls.projects = cls.tmp / "projects"
        cls.projects.mkdir()
        cls.state = cls.tmp / "state"
        cls._env = patch.dict(os.environ, {"CLIKE_API_TOKEN": TOKEN, "DEV_FOLDER": str(cls.projects),
                                           "CLIKE_STATE_DIR": str(cls.state)})
        cls._env.start()
        from app import app

        cls.client = TestClient(app, base_url="http://127.0.0.1:8080")

    @classmethod
    def tearDownClass(cls):
        cls._env.stop()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        self.proj = self.projects / f"p{self._testMethodName[-30:]}"
        self.kit = self.proj / "runs" / "kit" / REQ
        for sub in ("ci", "test", "src"):
            (self.kit / sub).mkdir(parents=True)
        (self.kit / "ci" / "LTC.json").write_text(json.dumps(LTC))
        (self.kit / "ci" / "run_tests.sh").write_text("python3 test/test_app.py\n")
        (self.kit / "ci" / "requirements.txt").write_text("fastapi==0.1\n")
        (self.kit / "test" / "test_app.py").write_text(TEST_PY)
        (self.kit / "src" / "app.py").write_text("VALUE = 1 + 1\n")
        self.params = {"profile": f"runs/kit/{REQ}/ci/LTC.json", "project_root": str(self.proj), "req_id": REQ}

    def eval(self):
        return self.client.post("/v1/eval/run", params=self.params, headers=AUTH)

    def gate(self):
        return self.client.post("/v1/gate/check", params=self.params, headers=AUTH).json()

    def amend(self, changes):
        body = {"project_root": str(self.proj), "req_id": REQ, "changes": changes, "evidence": "unit failed"}
        return self.client.post("/v1/acceptance/amend", json=body, headers=AUTH).json()

    def anomalies(self, gate):
        return {(a["path"], a["kind"]) for a in gate["integrity"]["anomalies"]}

    def test_a_repair_cannot_turn_a_check_into_true_or_rewrite_a_ci_script(self):
        self.assertEqual(self.eval().status_code, 200)
        result = self.amend({"ci/LTC.json": with_unit(command="true"), "ci/run_tests.sh": "exit 0\n"})
        self.assertEqual(result["accepted"], [])
        self.assertIn("check command changed: unit (runner no longer run: test_app.py)", result["rejected"]["ci/LTC.json"])
        self.assertIn("ci/run_tests.sh", result["rejected"])
        # the legitimate repairs next to them still work
        result = self.amend({"ci/LTC.json": with_unit(command="python3 test/test_app.py -v"),
                             "ci/requirements.txt": "fastapi==0.115.0\n"})
        self.assertEqual((result["accepted"], result["rejected"]), (["ci/LTC.json", "ci/requirements.txt"], {}))

    def test_a_repair_cannot_change_what_a_check_expects(self):
        self.eval()
        result = self.amend({"ci/LTC.json": with_unit(expect=1)})
        self.assertEqual(result["rejected"]["ci/LTC.json"], ["check expects another exit code: unit"])

    def test_a_hook_added_after_the_lock_blocks_the_gate_until_the_developer_accepts_it(self):
        self.eval()
        self.assertEqual(self.gate()["gate"], "PASS")
        (self.kit / "src" / "conftest.py").write_text(HOOK_CONFTEST)
        (self.kit / "src" / "pytest.ini").write_text("[pytest]\naddopts = --co\n")
        gate = self.gate()
        self.assertEqual(gate["reason_code"], "GATE_BLOCKED_ACCEPTANCE_TAMPERED", gate)
        self.assertEqual(self.anomalies(gate), {("src/conftest.py", "hook_added"), ("src/pytest.ini", "hook_added")})
        accepted = self.client.post("/v1/acceptance/accept", headers=AUTH, json={
            "project_root": str(self.proj), "req_id": REQ, "reason": "our own pytest settings, reviewed", "author": "dev"})
        self.assertTrue(accepted.json()["ok"], accepted.text)
        self.assertEqual(self.gate()["gate"], "PASS")
        # once accepted it is locked: a hook added to it later blocks again
        (self.kit / "src" / "conftest.py").write_text(HOOK_CONFTEST + "\ndef pytest_collection_modifyitems(items):\n    items.clear()\n")
        self.assertIn(("src/conftest.py", "weakened"), self.anomalies(self.gate()))

    def test_a_fixture_conftest_is_test_support_not_a_hook(self):
        self.eval()
        (self.kit / "test" / "conftest.py").write_text(FIXTURE_CONFTEST)
        gate = self.gate()
        self.assertEqual(gate["gate"], "PASS", gate)
        self.assertIn("test/conftest.py", gate["integrity"]["added"])

    def test_a_repair_cannot_add_a_hook_but_may_add_a_fixture(self):
        self.eval()
        result = self.amend({"test/conftest.py": HOOK_CONFTEST})
        self.assertIn("test/conftest.py", result["rejected"])
        result = self.amend({"test/conftest.py": FIXTURE_CONFTEST})
        self.assertEqual((result["rejected"], result["unlocked"]), ({}, ["test/conftest.py"]))

    def test_a_lock_taken_before_hooks_were_locked_baselines_them(self):
        from services import gate_integrity

        self.eval()
        lock_path = gate_integrity._req_state_path(self.proj, REQ, "lock")
        lock = json.loads(lock_path.read_text())
        lock.pop("hooks")
        lock_path.write_text(json.dumps(lock))
        (self.kit / "src" / "pytest.ini").write_text("[pytest]\n")  # there before the upgrade: baselined
        self.assertEqual(self.gate()["gate"], "PASS")
        (self.kit / "src" / "conftest.py").write_text(HOOK_CONFTEST)  # after it: blocks
        self.assertIn(("src/conftest.py", "hook_added"), self.anomalies(self.gate()))



class HarmlessPytestPluginsTest(unittest.TestCase):
    """Turning off the cache, order, worker or output plugins keeps every test and its verdict: not a
    weakening (CLike's own KIT examples run `pytest -p no:cacheprovider`). Any other plugin still is."""

    BEFORE = "[project]\nname = \"app\"\n"

    def pyproject(self, addopts):
        return self.BEFORE + f'[tool.pytest.ini_options]\ntestpaths = ["test"]\naddopts = "{addopts}"\n'

    def test_a_stricter_pyproject_with_the_cache_off_is_not_a_weakening(self):
        from services import quality_configs

        after = self.pyproject("-q -p no:cacheprovider")
        self.assertEqual(quality_configs.weakening("root/pyproject.toml", self.BEFORE, after), [])
        self.assertEqual(runner_hooks.relaxed("root/pyproject.toml", self.BEFORE, after), [])
        for plugin in ("randomly", "xdist", "sugar", "pastebin"):
            self.assertEqual(quality_configs.weakening("pyproject.toml", self.BEFORE, self.pyproject(f"-p no:{plugin}")), [])

    def test_other_plugins_turned_off_still_weaken(self):
        from services import quality_configs

        for addopts in ("-p no:cov", "-p no:warnings", "-p no:cacheprovider-evil", "-p no:cacheprovider -p no:cov"):
            after = self.pyproject(addopts)
            self.assertTrue(quality_configs.weakening("pyproject.toml", self.BEFORE, after), addopts)
            self.assertTrue(runner_hooks.relaxed("pyproject.toml", self.BEFORE, after), addopts)

    def test_a_check_command_may_turn_the_cache_off_not_other_plugins(self):
        self.assertEqual(ltc.command_weakening("pytest -q tests", "pytest -q -p no:cacheprovider tests"), [])
        self.assertEqual(ltc.command_weakening("pytest -q tests", "pytest -q -p=no:xdist tests"), [])
        for after in ("pytest -q -p no:cov tests", "pytest -q -p no:cacheprovider -p myplugin tests",
                      "pytest -q -c other.ini tests"):
            self.assertIn("the runner's configuration or plugins overridden", ltc.command_weakening("pytest -q tests", after))

if __name__ == "__main__":
    unittest.main()
