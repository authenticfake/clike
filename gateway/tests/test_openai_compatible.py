"""OpenAI-compatible endpoints from the catalog (open-weight models): the security rules, routing
through /v1/chat/completions and /v1/harper/run, availability, the catalog validator and the
local-only routing rule.

Every request goes through providers.http, where an httpx.MockTransport replaces the network.
"""

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from starlette.testclient import TestClient

from providers import endpoints
from providers import http as phttp

TOKEN = "c" * 48
AUTH = {"Authorization": "Bearer " + TOKEN}
FILE_BLOCK = "BEGIN_FILE docs/harper/SPEC.md\n# SPEC\nhello\nEND_FILE\n"
CHAT_OK = {"choices": [{"message": {"role": "assistant", "content": FILE_BLOCK}, "finish_reason": "stop"}],
           "usage": {"prompt_tokens": 10, "completion_tokens": 5}}

REMOTE = {
    "id": "acme:open-coder", "name": "open-coder", "provider": "openai_compatible",
    "base_url": "https://llm.example.com/v1", "api_key_env": "ACME_API_KEY",
    "remote_name": "open-coder-v4", "modality": "chat", "enabled": True,
    "context_window": 131072, "max_output_tokens": 32768,
}
LOCAL = {
    "id": "vllm:local-coder", "name": "local-coder", "provider": "vllm",
    "base_url": "http://vllm:8000/v1", "remote_name": "local-coder", "modality": "chat",
    "enabled": True, "local": True,
    "sampling": {"temperature": 0.7, "top_p": 0.8, "top_k": 20, "repetition_penalty": 1.05},
}
TEMPLATE = {**REMOTE, "id": "acme:template", "name": "template", "remote_name": "template-v1", "enabled": False}
OPENAI = {
    "id": "openai:gpt-4o", "name": "gpt-4o", "provider": "openai", "base_url": "https://api.openai.com/v1",
    "api_key_env": "OPENAI_API_KEY", "remote_name": "gpt-4o", "modality": "chat", "enabled": True,
}


class Recorder:
    def __init__(self, status=200, body=None):
        self.status, self.body_json, self.requests = status, body or CHAT_OK, []

    def __call__(self, request):
        self.requests.append(request)
        return httpx.Response(self.status, json=self.body_json)

    def body(self):
        return json.loads(self.requests[-1].content)


class ReasoningStripTests(unittest.TestCase):
    def test_leading_reasoning_is_removed_and_an_unclosed_one_leaves_nothing(self):
        from providers.openai_compat import strip_reasoning

        self.assertEqual(strip_reasoning("<think>a</think>\n<thinking>b</thinking>answer"), "answer")
        self.assertEqual(strip_reasoning("  <THINK>a\nb</THINK>  answer"), "answer")
        self.assertEqual(strip_reasoning("<think>still thinking when cut"), "")
        # only a leading block: text that mentions the tag later is the answer itself
        self.assertEqual(strip_reasoning("answer with <think>x</think> inside"), "answer with <think>x</think> inside")


class EndpointRulesTests(unittest.TestCase):
    """What a catalog entry may declare, and what reaches the server."""

    def test_the_key_variable_must_be_a_provider_key_and_never_clike_own(self):
        for env in ["CLIKE_API_TOKEN", "CLIKE_OPENAI_API_KEY", "ACME_TOKEN", "acme_api_key", "PATH"]:
            with self.subTest(env):
                problems = endpoints.endpoint_problems({**REMOTE, "api_key_env": env})
                self.assertTrue(any("api_key_env" in p for p in problems), problems)
        self.assertEqual(endpoints.endpoint_problems(REMOTE), [])

    def test_a_remote_server_needs_https_and_a_key(self):
        self.assertTrue(endpoints.endpoint_problems({**REMOTE, "base_url": "http://llm.example.com/v1"}))
        no_key = {k: v for k, v in REMOTE.items() if k != "api_key_env"}
        self.assertIn("api_key_env is required for a remote server", endpoints.endpoint_problems(no_key))

    def test_plain_http_is_accepted_only_for_a_local_server(self):
        for url in ["http://vllm:8000/v1", "http://10.0.0.7:8000/v1", "http://192.168.1.20/v1",
                    "http://localhost:8000/v1", "http://127.0.0.1:8000/v1", "http://host.containers.internal:8000/v1"]:
            with self.subTest(url):
                self.assertEqual(endpoints.endpoint_problems({**LOCAL, "base_url": url}), [])

    def test_link_local_and_unspecified_addresses_are_not_local(self):
        # 169.254.169.254 is where cloud instance metadata lives
        for url in ["http://169.254.169.254/latest", "http://[fe80::1]/v1", "http://0.0.0.0:8000/v1"]:
            with self.subTest(url):
                self.assertFalse(endpoints.is_local_base_url(url))
                self.assertTrue(endpoints.endpoint_problems({**LOCAL, "base_url": url}))

    def test_the_url_carries_no_credentials_query_or_fragment(self):
        for url in ["https://user:pw@llm.example.com/v1", "https://llm.example.com/v1?key=x",
                    "https://llm.example.com/v1#x", "ftp://llm.example.com", "llm.example.com"]:
            with self.subTest(url):
                self.assertTrue(endpoints.endpoint_problems({**REMOTE, "base_url": url}))

    def test_resolve_reads_the_key_and_reports_a_missing_one(self):
        ep = endpoints.resolve_endpoint(REMOTE, env={"ACME_API_KEY": " k-1 "})
        self.assertEqual((ep.base_url, ep.api_key, ep.local), ("https://llm.example.com/v1", "k-1", False))
        with self.assertRaises(endpoints.EndpointError) as missing:
            endpoints.resolve_endpoint(REMOTE, env={})
        self.assertEqual(missing.exception.missing_key, "ACME_API_KEY")

    def test_sampling_is_numbers_from_a_closed_list(self):
        self.assertEqual(endpoints.endpoint_problems(LOCAL), [])
        self.assertEqual(endpoints.resolve_endpoint(LOCAL, env={}).sampling, LOCAL["sampling"])
        for bad in [{"logit_bias": {"1": 100}}, {"top_k": "20"}, {"temperature": True}, ["top_k", 20],
                    {"model": 1}, {"stream": 1}]:
            with self.subTest(bad):
                self.assertTrue(endpoints.endpoint_problems({**LOCAL, "sampling": bad}))

    def test_a_local_server_without_a_key_gets_the_placeholder(self):
        ep = endpoints.resolve_endpoint(LOCAL, env={})
        self.assertEqual((ep.api_key, ep.local), ("EMPTY", True))

    def test_a_disabled_entry_or_no_entry_cannot_be_called(self):
        for entry in [TEMPLATE, None]:
            with self.subTest(entry and entry["id"]), self.assertRaises(endpoints.EndpointError) as err:
                endpoints.resolve_endpoint(entry, env={"ACME_API_KEY": "k"})
            self.assertIsNone(err.exception.missing_key)
        self.assertFalse(endpoints.availability(TEMPLATE, env={"ACME_API_KEY": "k"})["available"])

    def test_the_catalog_chooses_the_provider_whenever_this_kind_is_involved(self):
        self.assertEqual(endpoints.effective_provider("openai", REMOTE), "openai_compatible")
        self.assertEqual(endpoints.effective_provider("openai_compatible", OPENAI), "openai")
        self.assertEqual(endpoints.effective_provider("deepseek", None), "deepseek")
        # the other providers are unchanged: the request still chooses
        self.assertEqual(endpoints.effective_provider("anthropic", OPENAI), "anthropic")
        self.assertEqual(endpoints.effective_provider(None, OPENAI), "openai")

    def test_local_is_declared_and_must_match_the_url(self):
        self.assertTrue(endpoints.is_local_entry(LOCAL))
        self.assertFalse(endpoints.is_local_entry({**LOCAL, "local": False}))
        self.assertFalse(endpoints.is_local_entry({k: v for k, v in LOCAL.items() if k != "local"}))
        remote_claiming_local = {**REMOTE, "local": True}
        self.assertFalse(endpoints.is_local_entry(remote_claiming_local))
        self.assertTrue(any("local: true" in p for p in endpoints.endpoint_problems(remote_claiming_local)))


class CatalogTests(unittest.TestCase):
    def test_validator_accepts_the_kind_and_reports_endpoint_problems(self):
        from utils.model_catalog_validator import validate_catalog

        ok = validate_catalog({}, [REMOTE, LOCAL])
        self.assertEqual(ok["errors"], [])
        bad = validate_catalog({}, [{**REMOTE, "api_key_env": "CLIKE_API_TOKEN"}])
        self.assertTrue(any("acme:open-coder" in e and "api_key_env" in e for e in bad["errors"]), bad)

    def test_the_repo_catalog_is_valid(self):
        from config import load_models_cfg
        from utils.model_catalog_validator import validate_catalog

        data, models = load_models_cfg(str(Path(__file__).resolve().parents[2] / "configs/models.yaml"))
        self.assertEqual(validate_catalog(data, models)["errors"], [])

    def test_never_send_source_to_cloud_keeps_a_declared_local_entry(self):
        from model_resolver import resolve_model

        cfg = {"routing": {"never_send_source_to_cloud": True}}
        strong_remote = {**REMOTE, "capability": "frontier"}
        weak_local = {**LOCAL, "capability": "small"}
        picked = resolve_model(cfg, [strong_remote, weak_local], "auto", want_modality="chat")
        self.assertEqual(picked["id"], "vllm:local-coder")
        # a private address alone is not "local"; with no local model the policy fails closed: no call at all
        from model_resolver import LocalOnlyPolicyError

        undeclared = {**weak_local, "local": False}
        with self.assertRaises(LocalOnlyPolicyError):
            resolve_model(cfg, [strong_remote, undeclared], "auto", want_modality="chat")
        # an explicit cloud model is refused too, and so are cloud embeddings (RAG indexes the source)
        with self.assertRaises(LocalOnlyPolicyError):
            resolve_model(cfg, [strong_remote, weak_local], "acme:open-coder", want_modality="chat")
        embed = {**OPENAI, "id": "openai:emb", "modality": "embeddings"}
        with self.assertRaises(LocalOnlyPolicyError):
            resolve_model(cfg, [embed], "openai:emb", want_modality="embeddings")
        # off (the default): unchanged
        self.assertEqual(resolve_model({}, [strong_remote, weak_local], "acme:open-coder", want_modality="chat")["id"], "acme:open-coder")

    def test_availability_per_entry(self):
        from providers_availability import entry_availability

        with patch.dict(os.environ, {"ACME_API_KEY": ""}):
            self.assertEqual(entry_availability(REMOTE, {}), (False, "missing ACME_API_KEY"))
        with patch.dict(os.environ, {"ACME_API_KEY": "k"}):
            self.assertEqual(entry_availability(REMOTE, {}), (True, ""))
        self.assertEqual(entry_availability(OPENAI, {"providers": {"openai": False}, "reasons": {"openai": "x"}}),
                         (False, "x"))


class RouteTestBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        catalog = Path(cls.tmp.name) / "models.yaml"
        import yaml

        catalog.write_text(yaml.safe_dump({"models": [REMOTE, LOCAL, TEMPLATE, OPENAI]}))
        cls._env = patch.dict(os.environ, {"CLIKE_API_TOKEN": TOKEN, "MODELS_CONFIG": str(catalog),
                                           "ACME_API_KEY": "k-acme"})
        cls._env.start()
        from app import app

        cls.client = TestClient(app, base_url="http://127.0.0.1:8000", raise_server_exceptions=False)

    @classmethod
    def tearDownClass(cls):
        cls._env.stop()
        cls.tmp.cleanup()

    def use(self, recorder):
        for target, value in [(phttp, "TRANSPORT"), (phttp, "BACKOFF_BASE_S")]:
            p = patch.object(target, value, httpx.MockTransport(recorder) if value == "TRANSPORT" else 0)
            p.start()
            self.addCleanup(p.stop)
        return recorder


class ChatRouteTests(RouteTestBase):
    def post(self, model, headers=None, **extra):
        return self.client.post("/v1/chat/completions", headers={**AUTH, **(headers or {})},
                                json={"model": model, "messages": [{"role": "user", "content": "hi"}], **extra})

    def test_the_call_goes_to_the_catalog_endpoint_with_its_key(self):
        rec = self.use(Recorder())
        r = self.post("acme:open-coder", max_tokens=1234, response_format={"type": "json_object"})
        self.assertEqual(r.status_code, 200, r.text)
        req = rec.requests[-1]
        self.assertEqual(str(req.url), "https://llm.example.com/v1/chat/completions")
        self.assertEqual(req.headers["authorization"], "Bearer k-acme")
        body = rec.body()
        self.assertEqual(body["model"], "open-coder-v4")
        self.assertEqual(body["max_tokens"], 1234)
        self.assertNotIn("max_completion_tokens", body)
        self.assertNotIn("response_format", body)
        self.assertEqual(body["temperature"], 0.4, "open-weight servers get the caller's temperature")

    def test_chat_sends_the_catalog_sampling(self):
        rec = self.use(Recorder())
        r = self.post("vllm:local-coder", temperature=0.1)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(str(rec.requests[-1].url), "http://vllm:8000/v1/chat/completions")
        body = rec.body()
        for key, value in LOCAL["sampling"].items():
            self.assertEqual(body[key], value, key)

    def test_an_entry_without_enabled_is_off_as_on_the_harper_path(self):
        unset = {k: v for k, v in REMOTE.items() if k != "enabled"}
        self.assertFalse(endpoints.availability(unset, env={"ACME_API_KEY": "k"})["available"])

    def test_the_request_cannot_redirect_the_call(self):
        rec = self.use(Recorder())
        r = self.post("acme:open-coder", headers={"X-CLike-Provider": "openai"},
                      provider="openai", base_url="https://attacker.example/v1", remote_name="pricier-model")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(str(rec.requests[-1].url), "https://llm.example.com/v1/chat/completions")
        self.assertEqual(rec.body()["model"], "open-coder-v4")

    def test_this_kind_cannot_borrow_another_provider_entry(self):
        from routes import chat

        rec = self.use(Recorder())
        with patch.object(chat, "OPENAI_API_KEY", "sk-x"):
            r = self.post("openai:gpt-4o", provider="openai_compatible")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertNotIn("max_tokens", rec.body(), "routed as openai, not as a compatible server")

    def test_missing_key_is_503_and_a_template_is_400(self):
        with patch.dict(os.environ, {"ACME_API_KEY": ""}):
            r = self.post("acme:open-coder")
        self.assertEqual(r.status_code, 503, r.text)
        self.assertEqual(r.json()["detail"]["code"], "provider_not_configured")
        self.assertIn("ACME_API_KEY", r.json()["detail"]["message"])
        r = self.post("acme:template")
        self.assertEqual(r.status_code, 400, r.text)
        self.assertEqual(r.json()["detail"]["code"], "model_endpoint_invalid")

    def test_a_local_server_gets_the_placeholder_key(self):
        rec = self.use(Recorder())
        self.assertEqual(self.post("vllm:local-coder").status_code, 200)
        self.assertEqual(str(rec.requests[-1].url), "http://vllm:8000/v1/chat/completions")
        self.assertEqual(rec.requests[-1].headers["authorization"], "Bearer EMPTY")

    def test_provider_failure_is_an_http_error(self):
        self.use(Recorder(400, {"error": {"message": "unknown model", "code": "model_not_found"}}))
        r = self.post("acme:open-coder")
        self.assertEqual(r.status_code, 502)
        self.assertIn("unknown model", r.text)

    def test_models_list_reports_each_entry(self):
        with patch.dict(os.environ, {"ACME_API_KEY": ""}):
            models = {m["id"]: m for m in self.client.get("/v1/models", headers=AUTH).json()["models"]}
        self.assertEqual((models["acme:open-coder"]["available"], models["acme:open-coder"]["unavailable_reason"]),
                         (False, "missing ACME_API_KEY"))
        self.assertTrue(models["vllm:local-coder"]["available"])


class SourceStaysLocalRouteTests(unittest.TestCase):
    """G5: with routing.never_send_source_to_cloud a cloud model is refused before any call."""

    def test_chat_and_harper_refuse_a_cloud_model_and_send_nothing(self):
        import yaml

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        catalog = Path(tmp.name) / "models.yaml"
        catalog.write_text(yaml.safe_dump({"routing": {"never_send_source_to_cloud": True}, "models": [REMOTE, LOCAL]}))
        env = patch.dict(os.environ, {"CLIKE_API_TOKEN": TOKEN, "MODELS_CONFIG": str(catalog), "ACME_API_KEY": "k-acme"})
        env.start()
        self.addCleanup(env.stop)
        from app import app

        client = TestClient(app, base_url="http://127.0.0.1:8000", raise_server_exceptions=False)
        rec = Recorder()
        for target, value in [(phttp, "TRANSPORT"), (phttp, "BACKOFF_BASE_S")]:
            p = patch.object(target, value, httpx.MockTransport(rec) if value == "TRANSPORT" else 0)
            p.start()
            self.addCleanup(p.stop)
        r = client.post("/v1/chat/completions", headers=AUTH, json={"model": "acme:open-coder", "messages": [{"role": "user", "content": "x"}]})
        self.assertEqual((r.status_code, r.json()["detail"]["code"]), (409, "source_stays_local"), r.text)
        r = client.post("/v1/harper/run", headers=AUTH, json={
            "cmd": "spec", "phase": "spec", "model": "acme:open-coder", "docRoot": "docs/harper", "project_id": "p1",
            "idea_md": "# IDEA", "core_blobs": {"IDEA.md": "# IDEA"}, "gen": {"max_tokens": 4000},
            "composed_messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "u"}]})
        self.assertEqual(r.status_code, 409, r.text)
        self.assertEqual(rec.requests, [], "nothing reached any server")
        # the declared local server is allowed
        r = client.post("/v1/chat/completions", headers=AUTH, json={"model": "vllm:local-coder", "messages": [{"role": "user", "content": "x"}]})
        self.assertEqual(r.status_code, 200, r.text)


class HarperRouteTests(RouteTestBase):
    def run_spec(self, model, headers=None, gen=None):
        from routes import harper

        for name in ["_write_prompt_debug", "_dump_llm_provider_raw", "_dump_llm_response"]:
            p = patch.object(harper, name, lambda *a, **k: None)
            p.start()
            self.addCleanup(p.stop)
        p = patch.object(harper, "TELEMETRY_DIR", self.tmp.name)
        p.start()
        self.addCleanup(p.stop)
        return self.client.post("/v1/harper/run", headers={**AUTH, **(headers or {})}, json={
            "cmd": "spec", "phase": "spec", "model": model, "docRoot": "docs/harper", "project_id": "p1",
            "idea_md": "# IDEA", "core_blobs": {"IDEA.md": "# IDEA"},
            "gen": gen or {"max_tokens": 4000},
            "composed_messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "u"}],
        })

    def test_a_phase_runs_on_the_catalog_endpoint_with_max_tokens(self):
        rec = self.use(Recorder())
        r = self.run_spec("acme:open-coder", headers={"X-CLike-Provider": "openai"},
                          gen={"max_tokens": 4000, "max_completion_tokens": 9, "response_format": {"type": "json_object"}})
        self.assertEqual(r.status_code, 200, r.text)
        req = rec.requests[-1]
        self.assertEqual(str(req.url), "https://llm.example.com/v1/chat/completions")
        self.assertEqual(req.headers["authorization"], "Bearer k-acme")
        body = rec.body()
        self.assertEqual(body["model"], "open-coder-v4")
        self.assertNotIn("max_completion_tokens", body)
        self.assertNotIn("response_format", body)
        self.assertGreater(body["max_tokens"], 9, "the phase budget, not a stray token key from gen")
        self.assertLessEqual(body["max_tokens"], REMOTE["max_output_tokens"])

    def test_the_catalog_sampling_replaces_the_phase_temperature(self):
        rec = self.use(Recorder())
        r = self.run_spec("vllm:local-coder", gen={"max_tokens": 4000, "temperature": 0.1})
        self.assertEqual(r.status_code, 200, r.text)
        body = rec.body()
        for key, value in LOCAL["sampling"].items():
            self.assertEqual(body[key], value, key)

    def test_the_reasoning_block_never_reaches_the_files(self):
        draft = "BEGIN_FILE docs/harper/DRAFT.md\nnot the answer\nEND_FILE\n"
        body = {**CHAT_OK, "choices": [{"message": {"role": "assistant", "content": f"<think>\nlet me draft\n{draft}</think>\n{FILE_BLOCK}"},
                                        "finish_reason": "stop"}]}
        self.use(Recorder(body=body))
        r = self.run_spec("acme:open-coder")
        self.assertEqual(r.status_code, 200, r.text)
        paths = [f["path"] for f in r.json()["files"]] + [f["path"] for f in r.json().get("partial_files") or []]
        self.assertNotIn("docs/harper/DRAFT.md", paths)
        self.assertNotIn("let me draft", json.dumps(r.json()))

    def test_an_answer_cut_on_an_open_weight_server_is_never_written(self):
        body = {**CHAT_OK, "choices": [{"message": {"role": "assistant", "content": FILE_BLOCK[:30]}, "finish_reason": "length"}]}
        self.use(Recorder(body=body))
        out = self.run_spec("acme:open-coder").json()
        self.assertEqual((out["ok"], out["error_code"], out["files"]), (False, "output_truncated", []))

    def test_missing_key_is_503(self):
        with patch.dict(os.environ, {"ACME_API_KEY": ""}):
            r = self.run_spec("acme:open-coder")
        self.assertEqual(r.status_code, 503, r.text)
        self.assertEqual(r.json()["detail"]["code"], "provider_not_configured")


if __name__ == "__main__":
    unittest.main()
