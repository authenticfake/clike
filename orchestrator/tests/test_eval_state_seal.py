"""O5: the judge's state on the eval volume (the checks can write it) is sealed: a planted
"already failing" baseline or a planted regression result is ignored, and the checks run again."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

ORCHESTRATOR_ROOT = Path(__file__).resolve().parents[1]
if str(ORCHESTRATOR_ROOT) not in sys.path:
    sys.path.insert(0, str(ORCHESTRATOR_ROOT))

import eval_runner  # noqa: E402
import eval_state_seal  # noqa: E402
from eval_runner import EvalCase  # noqa: E402


class EvalStateSealTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)

    def test_a_sealed_text_round_trips_and_any_change_breaks_it(self):
        text = eval_state_seal.dumps({"results": {"unit": True}})
        self.assertEqual(eval_state_seal.loads(text), {"results": {"unit": True}})
        outer = json.loads(text)
        outer["body"] = outer["body"].replace("true", "false")
        self.assertIsNone(eval_state_seal.loads(json.dumps(outer)))
        self.assertIsNone(eval_state_seal.loads(json.dumps({"results": {"unit": True}})))  # unsealed
        self.assertIsNone(eval_state_seal.loads("not json"))

    def test_a_planted_already_failing_baseline_is_ignored(self):
        path = self.dir / "REQ-002.json"
        # what a check could write: the regression of REQ-002 "already fails" on the promoted tree
        path.write_text(json.dumps({"digest": "d1", "at": 9e12, "results": {"unit": True},
                                    "history": {"unit": 9e12}, "errors": {"unit": ["assertionerror"]}}))
        cache = eval_runner._BaselineCache(path, "d1")
        self.assertIsNone(cache.result("unit"))
        self.assertIsNone(cache.failed_before("unit"))
        # what the sandbox itself writes is read back
        cache.store({"unit": True}, {"unit": ["assertionerror"]})
        self.assertTrue(eval_runner._BaselineCache(path, "d1").result("unit"))

    def test_a_planted_regression_result_is_not_reused(self):
        path = self.dir / "REQ-005" / "REQ-002.json"
        path.parent.mkdir()
        passed = {"name": "regression::REQ-002::unit", "passed": True, "code": 0, "blocking": True}
        path.write_text(json.dumps({"digest": "w1", "at": 9e12, "cases": [passed]}))
        reuse = eval_runner._RegressionReuse(path, "k")
        self.assertIsNone(reuse.load("w1"))
        reuse.save("w1", [EvalCase(name="regression::REQ-002::unit", passed=True, code=0, stdout="ok", stderr="", blocking=True)])
        self.assertEqual([c["name"] for c in eval_runner._RegressionReuse(path, "k").load("w1")], ["regression::REQ-002::unit"])

    def test_protect_process_is_a_no_op_outside_linux(self):
        if sys.platform.startswith("linux"):
            self.skipTest("Linux: covered by the sandbox image")
        self.assertFalse(eval_state_seal.protect_process())


if __name__ == "__main__":
    unittest.main()
