"""The catalog's local models as OpenCode configuration (services/local_agent/opencode_config.py)."""

import sys
import unittest
from pathlib import Path

ORCHESTRATOR_ROOT = Path(__file__).resolve().parents[1]
if str(ORCHESTRATOR_ROOT) not in sys.path:
    sys.path.insert(0, str(ORCHESTRATOR_ROOT))

from services.local_agent.opencode_config import host_base_url, opencode_config  # noqa: E402

LOCAL = {
    "id": "local:coder", "name": "local-coder", "provider": "openai_compatible",
    "base_url": "http://host.containers.internal:8100/v1", "remote_name": "default_model", "local": True,
    "enabled": True, "modality": "chat", "context_window": 65536, "max_output_tokens": 16384,
    "sampling": {"temperature": 0.7, "top_p": 0.8, "top_k": 20, "repetition_penalty": 1.05},
}
REMOTE = {
    "id": "acme:open-coder", "name": "open-coder", "provider": "openai_compatible",
    "base_url": "https://llm.example.com/v1", "api_key_env": "ACME_API_KEY", "remote_name": "open-coder-v4",
    "enabled": True, "modality": "chat",
}


class HostUrlTests(unittest.TestCase):
    def test_the_container_aliases_are_the_host_loopback(self):
        for alias in ["host.containers.internal", "host.docker.internal"]:
            self.assertEqual(host_base_url(f"http://{alias}:8100/v1/"), "http://127.0.0.1:8100/v1")

    def test_addresses_the_host_reaches_are_kept_and_compose_names_are_not(self):
        self.assertEqual(host_base_url("http://10.0.0.7:8000/v1"), "http://10.0.0.7:8000/v1")
        self.assertEqual(host_base_url("http://localhost:8100/v1"), "http://localhost:8100/v1")
        self.assertEqual(host_base_url("http://gpu.lan.example:8000/v1"), "http://gpu.lan.example:8000/v1")
        self.assertEqual(host_base_url("http://vllm:8000/v1"), "", "a compose service name resolves only in the containers")
        self.assertEqual(host_base_url("http://user:pw@127.0.0.1:8100/v1?x=1"), "http://127.0.0.1:8100/v1")
        self.assertEqual(host_base_url("file:///etc/passwd"), "")


class OpencodeConfigTests(unittest.TestCase):
    def test_a_local_entry_is_an_opencode_model_with_its_sampling_and_limits(self):
        doc = opencode_config([LOCAL])
        self.assertEqual(doc["models"], ["clike/local-coder"])
        provider = doc["config"]["provider"]["clike"]
        self.assertEqual(provider["npm"], "@ai-sdk/openai-compatible")
        self.assertEqual(provider["options"], {"baseURL": "http://127.0.0.1:8100/v1", "apiKey": "EMPTY"})
        model = provider["models"]["local-coder"]
        self.assertEqual(model["id"], "default_model", "the server's own model name goes in the request")
        self.assertEqual(model["limit"], {"context": 65536, "output": 16384})
        self.assertEqual(model["options"], LOCAL["sampling"])

    def test_only_enabled_available_local_chat_entries_are_exported(self):
        others = [
            REMOTE,
            {**LOCAL, "name": "off", "enabled": False},
            {**LOCAL, "name": "down", "available": False},
            {**LOCAL, "name": "undeclared", "local": False},
            {**LOCAL, "name": "embed", "modality": "embeddings"},
            {**LOCAL, "name": "ollama", "provider": "ollama"},
            {**LOCAL, "name": "compose", "base_url": "http://vllm:8000/v1"},
        ]
        self.assertEqual(opencode_config(others), {"schema_version": "clike.opencode_config.v1", "config": {}, "models": []})

    def test_a_key_is_named_never_copied(self):
        keyed = {**LOCAL, "api_key_env": "LAN_API_KEY"}
        provider = opencode_config([keyed])["config"]["provider"]["clike"]
        self.assertEqual(provider["options"]["apiKey"], "{env:LAN_API_KEY}")
        for bad in ["CLIKE_API_TOKEN", "CLIKE_X_API_KEY", "PATH", "lan_api_key"]:
            provider = opencode_config([{**LOCAL, "api_key_env": bad}])["config"]["provider"]["clike"]
            self.assertEqual(provider["options"]["apiKey"], "EMPTY", bad)

    def test_one_provider_per_server(self):
        second = {**LOCAL, "name": "lan-coder", "base_url": "http://192.168.1.20:8000/v1", "remote_name": "coder"}
        doc = opencode_config([LOCAL, {**LOCAL, "name": "local-small", "remote_name": "small"}, second])
        self.assertEqual(doc["models"], ["clike/local-coder", "clike/local-small", "clike-192-168-1-20-8000/lan-coder"])
        self.assertEqual(sorted(doc["config"]["provider"]["clike"]["models"]), ["local-coder", "local-small"])


if __name__ == "__main__":
    unittest.main()
