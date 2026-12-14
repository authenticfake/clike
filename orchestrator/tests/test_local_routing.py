"""never_send_source_to_cloud / prefer_local_for_codegen: what counts as a local model.

Ollama is local; an OpenAI-compatible server (open-weight models) only when the catalog declares
``local: true``, the same rule the gateway applies.
"""

import sys
import unittest
from pathlib import Path

ORCHESTRATOR_ROOT = Path(__file__).resolve().parents[1]
if str(ORCHESTRATOR_ROOT) not in sys.path:
    sys.path.insert(0, str(ORCHESTRATOR_ROOT))

from services.llm_contracts import _apply_routing_policies, _is_local_entry  # noqa: E402

REMOTE = {"id": "acme:open-coder", "provider": "openai_compatible", "base_url": "https://llm.example.com/v1"}
VLLM_DECLARED = {"id": "vllm:coder", "provider": "vllm", "base_url": "http://vllm:8000/v1", "local": True}
VLLM_UNDECLARED = {"id": "vllm:vpc-coder", "provider": "vllm", "base_url": "http://10.0.0.7:8000/v1"}
OLLAMA = {"id": "ollama:llama4", "provider": "ollama"}
OPENAI = {"id": "openai:gpt-4o", "provider": "openai"}


class LocalRoutingTests(unittest.TestCase):
    def test_local_is_declared_for_openai_compatible_servers(self):
        self.assertTrue(_is_local_entry(OLLAMA))
        self.assertTrue(_is_local_entry(VLLM_DECLARED))
        self.assertTrue(_is_local_entry({**REMOTE, "local": True}))  # the gateway validator checks the URL
        self.assertFalse(_is_local_entry(VLLM_UNDECLARED), "a provider name alone is not a residency guarantee")
        self.assertFalse(_is_local_entry(REMOTE))
        self.assertFalse(_is_local_entry(OPENAI))

    def test_never_send_source_to_cloud_keeps_only_local_entries(self):
        catalog = {"routing": {"never_send_source_to_cloud": True}}
        kept = _apply_routing_policies(catalog, "harper", [OPENAI, REMOTE, VLLM_UNDECLARED, VLLM_DECLARED])
        self.assertEqual([m["id"] for m in kept], ["vllm:coder"])


    def test_without_a_local_model_the_policy_fails_closed(self):
        from services.llm_contracts import ModelSelectionError

        catalog = {"routing": {"never_send_source_to_cloud": True}}
        with self.assertRaises(ModelSelectionError):
            _apply_routing_policies(catalog, "harper", [OPENAI, REMOTE, VLLM_UNDECLARED])
        # free chat is not covered by the policy (no source), and off is unchanged
        self.assertEqual(len(_apply_routing_policies(catalog, "free", [OPENAI])), 1)
        self.assertEqual(len(_apply_routing_policies({}, "harper", [OPENAI])), 1)


if __name__ == "__main__":
    unittest.main()
