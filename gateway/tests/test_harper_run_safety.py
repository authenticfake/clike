"""/v1/harper/run never turns an incomplete or failed call into files.

- G1: an answer cut at the output limit is rejected as ``output_truncated`` on every provider
  (OpenAI chat and Responses, Anthropic), with nothing written.
- G3: a /kit with the deps_only RAG strategy and no plan.json runs (no unbound-variable 500).

Every request goes through providers.http, where an httpx.MockTransport replaces the network.
"""

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
import yaml
from starlette.testclient import TestClient

from providers import http as phttp

TOKEN = "c" * 48
AUTH = {"Authorization": "Bearer " + TOKEN}
SPEC_BLOCK = (  # no END_FILE: the answer was cut
    "BEGIN_FILE docs/harper/SPEC.md\n# SPEC\n\n## Functional Requirements\n- greet\n\n"
    "## Non-Functional Requirements\n- constraint: fast\n\n## Acceptance Criteria\n- says hello\n"
)
KIT_FILES = {
    "runs/kit/REQ-001/src/app.py": "print('ok')",
    "runs/kit/REQ-001/docs/README_REQ-001.md": "# README REQ-001",
    "runs/kit/REQ-001/docs/KIT_REQ-001.md": "# KIT REQ-001",
    "runs/kit/REQ-001/ci/LTC.json": json.dumps({"checks": [{"name": "unit", "run": "pytest -q", "blocking": True}]}),
    "runs/kit/REQ-001/ci/HOWTO.md": "# HOWTO",
    "runs/kit/REQ-001/docs/ACCEPTANCE.json": json.dumps({"req_id": "REQ-001", "criteria": []}),
}
KIT_BLOCK = "".join(f"BEGIN_FILE {path}\n{body}\nEND_FILE\n" for path, body in KIT_FILES.items())

MODELS = [
    {"id": "openai:gpt-4o", "name": "gpt-4o", "provider": "openai", "base_url": "https://api.openai.com/v1",
     "api_key_env": "OPENAI_API_KEY", "remote_name": "gpt-4o", "modality": "chat", "enabled": True},
    {"id": "anthropic:sonnet", "name": "sonnet", "provider": "anthropic", "base_url": "https://api.anthropic.com/v1",
     "api_key_env": "ANTHROPIC_API_KEY", "remote_name": "sonnet-x", "modality": "chat", "enabled": True},
]


def openai_chat(text, finish):
    return {"choices": [{"message": {"role": "assistant", "content": text}, "finish_reason": finish}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5}}


def openai_responses(text, status="completed", reason=None):
    body = {"status": status, "output": [{"type": "message", "content": [{"type": "output_text", "text": text}]}],
            "usage": {"input_tokens": 10, "output_tokens": 5}}
    if reason:
        body["incomplete_details"] = {"reason": reason}
    return body


def anthropic_message(text, stop):
    return {"type": "message", "role": "assistant", "content": [{"type": "text", "text": text}],
            "stop_reason": stop, "usage": {"input_tokens": 10, "output_tokens": 5}}


class Upstream:
    """Answers every provider call with the same body (and status) and records the requests."""

    def __init__(self, body, status=200):
        self.body, self.status, self.requests = body, status, []

    def __call__(self, request):
        self.requests.append(request)
        return httpx.Response(self.status, json=self.body)


class HarperRunSafetyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        catalog = Path(cls.tmp.name) / "models.yaml"
        catalog.write_text(yaml.safe_dump({"models": MODELS}))
        cls._env = patch.dict(os.environ, {"CLIKE_API_TOKEN": TOKEN, "MODELS_CONFIG": str(catalog)})
        cls._env.start()
        from app import app

        cls.client = TestClient(app, base_url="http://127.0.0.1:8000", raise_server_exceptions=False)

    @classmethod
    def tearDownClass(cls):
        cls._env.stop()
        cls.tmp.cleanup()

    def setUp(self):
        from routes import harper

        self.harper = harper
        patches = [
            patch.object(harper, "OPENAI_API_KEY", "k-openai"),
            patch.object(harper, "ANTHROPIC_API_KEY", "k-anthropic"),
            patch.object(harper, "TELEMETRY_DIR", self.tmp.name),
            patch.object(phttp, "BACKOFF_BASE_S", 0),
        ]
        patches += [patch.object(harper, name, lambda *a, **k: None)
                    for name in ["_write_prompt_debug", "_dump_llm_provider_raw", "_dump_llm_response"]]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def upstream(self, body):
        up = Upstream(body)
        p = patch.object(phttp, "TRANSPORT", httpx.MockTransport(up))
        p.start()
        self.addCleanup(p.stop)
        return up

    def run_phase(self, phase, model, gen=None, core_blobs=None, **extra):
        return self.client.post("/v1/harper/run", headers=AUTH, json={
            "cmd": phase, "phase": phase, "model": model, "docRoot": "docs/harper", "project_id": "p1",
            "idea_md": "# IDEA", "core_blobs": {"IDEA.md": "# IDEA", **(core_blobs or {})},
            "gen": gen or {"max_tokens": 4000},
            "composed_messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "u"}],
            **extra,
        })

    # --- G1 -------------------------------------------------------------------------------------

    def assert_truncated(self, response):
        self.assertEqual(response.status_code, 200, response.text)
        out = response.json()
        self.assertIs(out["ok"], False)
        self.assertEqual(out["error_code"], "output_truncated")
        self.assertEqual(out["files"], [], "nothing of a cut answer is written")
        self.assertIn("output limit", out["text"])

    def test_a_cut_answer_is_rejected_on_every_provider(self):
        cases = [
            ("openai chat", "openai:gpt-4o", {"max_tokens": 4000, "api": "chat"}, openai_chat(SPEC_BLOCK, "length")),
            ("openai responses", "openai:gpt-4o", {"max_tokens": 4000, "api": "responses"},
             openai_responses(SPEC_BLOCK, "incomplete", "max_output_tokens")),
            ("anthropic", "anthropic:sonnet", None, anthropic_message(SPEC_BLOCK, "max_tokens")),
            ("anthropic context window", "anthropic:sonnet", None,
             anthropic_message(SPEC_BLOCK, "model_context_window_exceeded")),
        ]
        for name, model, gen, body in cases:
            with self.subTest(name):
                up = self.upstream(body)
                self.assert_truncated(self.run_phase("spec", model, gen=gen))
                self.assertEqual(len(up.requests), 1)

    def test_a_complete_answer_is_still_accepted(self):
        complete = SPEC_BLOCK + "END_FILE\n"
        cases = [
            ("openai chat", "openai:gpt-4o", {"max_tokens": 4000, "api": "chat"}, openai_chat(complete, "stop")),
            ("anthropic", "anthropic:sonnet", None, anthropic_message(complete, "end_turn")),
        ]
        for name, model, gen, body in cases:
            with self.subTest(name):
                self.upstream(body)
                r = self.run_phase("spec", model, gen=gen)
                self.assertEqual(r.status_code, 200, r.text)
                out = r.json()
                self.assertNotEqual(out.get("error_code"), "output_truncated")
                self.assertIn("docs/harper/SPEC.md", [f["path"] for f in out["files"]])

    def test_the_message_names_the_tokens_produced(self):
        self.upstream(openai_chat(SPEC_BLOCK, "length"))
        out = self.run_phase("spec", "openai:gpt-4o", gen={"max_tokens": 4000, "api": "chat"}).json()
        self.assertIn("after 5 output tokens", out["text"])

    def test_a_provider_error_stops_every_phase_with_its_message(self):
        # /extend (and /idea) went on with an empty placeholder file: the chat then reported a plan error
        credit = {"type": "error", "error": {"type": "invalid_request_error", "message": "Your credit balance is too low"}}
        for phase in ["extend", "spec"]:
            with self.subTest(phase):
                up = Upstream(credit, status=400)
                with patch.object(phttp, "TRANSPORT", httpx.MockTransport(up)):
                    r = self.run_phase(phase, "anthropic:sonnet", extend={"rawInput": "csv export"})
                self.assertEqual(r.status_code, 502, r.text)
                self.assertIn("credit balance is too low", r.text)

    # --- one output format, every provider ----------------------------------------------------

    def test_begin_file_blocks_reach_the_files_identical_on_every_provider(self):
        readme = "# README REQ-001\n\nRun:\n\n```bash\npytest -q\n```\n"
        code = 'def f():\n    """Example:\n\n    ```python\n    f()\n    ```\n    """\n    return 1\n'
        files = {**KIT_FILES, "runs/kit/REQ-001/docs/README_REQ-001.md": readme.rstrip("\n"),
                 "runs/kit/REQ-001/src/app.py": code.rstrip("\n")}
        answer = "".join(f"BEGIN_FILE {path}\n{body}\nEND_FILE\n" for path, body in files.items())
        contract = {"req_id": "REQ-001", "lane": "python", "title": "Greeter"}
        requirements = {"required_outputs": ["runs/kit/REQ-001/src/app.py"]}
        blobs = {"TARGET_CONTRACT.json": json.dumps(contract), "FILE_REQUIREMENTS.json": json.dumps(requirements)}
        cases = [
            ("openai chat", "openai:gpt-4o", {"max_tokens": 4000, "api": "chat"}, openai_chat(answer, "stop")),
            ("openai responses", "openai:gpt-4o", {"max_tokens": 4000, "api": "responses"}, openai_responses(answer)),
            ("anthropic", "anthropic:sonnet", None, anthropic_message(answer, "end_turn")),
        ]
        for name, model, gen, body in cases:
            with self.subTest(name):
                self.upstream(body)
                r = self.run_phase("kit", model, gen=gen, targets=["REQ-001"], core_blobs=blobs)
                self.assertEqual(r.status_code, 200, r.text)
                got = {f["path"]: f["content"] for f in r.json()["files"]}
                self.assertEqual(got.get("runs/kit/REQ-001/docs/README_REQ-001.md"), readme)
                self.assertEqual(got.get("runs/kit/REQ-001/src/app.py"), code)
                self.assertTrue(set(files) <= set(got), set(files) - set(got))

    # --- G3 -------------------------------------------------------------------------------------

    def test_kit_with_deps_only_and_no_plan_json_runs(self):
        self.upstream(openai_chat(KIT_BLOCK, "stop"))
        contract = {"req_id": "REQ-001", "lane": "python", "title": "Greeter"}
        requirements = {"required_outputs": ["runs/kit/REQ-001/src/app.py"]}
        r = self.run_phase("kit", "openai:gpt-4o", gen={"max_tokens": 4000, "api": "chat"},
                           targets=["REQ-001"], rag_strategy="deps_only",
                           core_blobs={"TARGET_CONTRACT.json": json.dumps(contract),
                                       "FILE_REQUIREMENTS.json": json.dumps(requirements)})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIn("runs/kit/REQ-001/src/app.py", [f["path"] for f in r.json()["files"]])


if __name__ == "__main__":
    unittest.main()


class ProviderPrivacyTests(unittest.TestCase):
    def test_openai_responses_are_not_stored_by_the_provider(self):
        from providers import openai_compat as oai

        payload = oai._build_responses_payload("gpt-x", [{"role": "system", "content": "s"}, {"role": "user", "content": "u"}], {})
        self.assertIs(payload["store"], False)
