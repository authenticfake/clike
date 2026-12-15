"""The Harper benchmark's numbers: tokens counted whatever the provider calls them (an Anthropic
usage has no total), cost from the input/output split, models side by side."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "benchmark"))

import run_benchmark as rb  # noqa: E402


def _results(usage):
    return [{"project": "p", "plan_reqs": 1, "steps": [{"phase": "spec", "status": 200, "usage": usage}],
             "reqs": [{"kit_ok": True, "eval": {"result": "PASS"}, "gate": {"result": "PASS"}}]}]


def test_tokens_are_counted_for_every_provider_shape():
    assert rb.usage_tokens({"input_tokens": 10, "output_tokens": 5}) == (10, 5, 15)  # no total (Anthropic)
    assert rb.usage_tokens({"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}) == (3, 2, 5)
    assert rb.usage_tokens(None) == (0, 0, 0)
    summary = rb.summarize(_results({"input_tokens": 1000, "output_tokens": 500}), "no-such-model")
    assert (summary["totals"]["tokens"], summary["totals"]["input_tokens"], summary["totals"]["output_tokens"]) == (1500, 1000, 500)
    assert summary["cost_upper_bound_usd"] is None  # no catalog price, no invented cost


def test_cost_uses_the_input_and_output_prices(monkeypatch):
    monkeypatch.setattr(rb, "_pricing", lambda model: {"input_per_1k": 0.001, "output_per_1k": 0.005})
    summary = rb.summarize(_results({"input_tokens": 1000, "output_tokens": 500}), "m")
    assert summary["cost_upper_bound_usd"] == 0.0035


def test_models_side_by_side():
    a = rb.summarize(_results({"input_tokens": 10, "output_tokens": 5}), "model-a")
    b = rb.summarize(_results({"input_tokens": 20, "output_tokens": 10}), "model-b")
    table = rb.render_comparison([a, b], "T")
    assert "| `model-a` | 1 | 1 | 1 | 1 | 0 | 0 | 10 | 5 |" in table
    assert "| `model-b` | 1 | 1 | 1 | 1 | 0 | 0 | 20 | 10 |" in table


class _Resp:
    def __init__(self, status, body):
        self.status_code, self._body = status, body

    def json(self):
        return self._body


class _Http:
    def __init__(self, resp):
        self.resp, self.urls = resp, []

    def get(self, url):
        self.urls.append(url)
        return self.resp


class _Client:
    def __init__(self, resp):
        self.http = _Http(resp)


def test_opencode_gets_the_catalog_local_models_as_the_extension_does():
    import json

    provider = {"clike": {"options": {"baseURL": "http://127.0.0.1:8100/v1"}, "models": {"local-coder": {"id": "m"}}}}
    client = _Client(_Resp(200, {"config": {"provider": provider}, "models": ["clike/local-coder"]}))
    env = rb.opencode_env(client, {})
    assert client.http.urls[-1].endswith("/v1/agents/opencode/config")
    assert json.loads(env["OPENCODE_CONFIG_CONTENT"]) == {"provider": provider}
    mine = {"theme": "x", "provider": {"clike": {"options": {"baseURL": "http://mine"}}}}
    merged = json.loads(rb.opencode_env(client, {"OPENCODE_CONFIG_CONTENT": json.dumps(mine)})["OPENCODE_CONFIG_CONTENT"])
    assert merged["theme"] == "x" and merged["provider"]["clike"] == mine["provider"]["clike"]
    assert rb.opencode_env(client, {"OPENCODE_CONFIG_CONTENT": "{bad"}) == {}
    assert rb.opencode_env(_Client(_Resp(502, {})), {}) == {}
