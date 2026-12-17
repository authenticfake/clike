"""Native agent chat (H1): a resumed agent session gets only the context and the new user turn."""

import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from routes.v1 import _agent_turn_messages  # noqa: E402

MSGS = [
    {"role": "system", "content": "instructions"},
    {"role": "user", "content": "first"},
    {"role": "assistant", "content": "answer"},
    {"role": "system", "content": "RAG context"},
    {"role": "user", "content": "second"},
]


class AgentTurnTests(unittest.TestCase):
    def test_new_session_gets_the_whole_conversation(self):
        self.assertEqual(_agent_turn_messages(MSGS, {}), MSGS)

    def test_a_request_sent_again_after_a_failed_turn_is_kept_once(self):
        msgs = [{"role": "user", "content": "sqrt"}, {"role": "user", "content": "sqrt "}, {"role": "user", "content": "sqrt"}]
        self.assertEqual(_agent_turn_messages(msgs, {}), msgs[:1])
        answered = [{"role": "user", "content": "a"}, {"role": "assistant", "content": "ok"}, {"role": "user", "content": "a"}]
        self.assertEqual(_agent_turn_messages(answered, {}), answered)

    def test_earlier_turns_are_context_and_the_latest_message_is_the_request(self):
        # a flat User:/Assistant: dialogue made a local model copy CLike's file note in a loop, writing nothing
        from routes.v1 import _local_agent_prompt
        msgs = [
            {"role": "system", "content": "instructions"},
            {"role": "user", "content": "sqrt"},
            {"role": "assistant", "content": "[CLike note: in that turn the agent wrote these files on disk: generated/a/s.py]"},
            {"role": "user", "content": "primes"},
            {"role": "assistant", "content": "Here:\nis_prime"},
            {"role": "user", "content": "sqrt again"},
        ]
        prompt = _local_agent_prompt(msgs, {})
        self.assertNotIn("Assistant:", prompt)
        self.assertNotIn("CLike note", prompt)
        self.assertIn("- User: sqrt\n  Done: the agent wrote generated/a/s.py\n- User: primes\n  Answer: Here:\n  is_prime", prompt)
        self.assertIn("Current request (do it now, with your tools):\nsqrt again\n\n", prompt)
        self.assertTrue(prompt.startswith("instructions\n\nEarlier turns of this chat"))
        # a first turn keeps the plain form
        self.assertEqual(_local_agent_prompt(msgs[:2], {}).split("\n\n")[:2], ["System:\ninstructions", "User:\nsqrt"])

    def test_resumed_session_gets_context_and_the_new_turn(self):
        self.assertEqual(
            [m["content"] for m in _agent_turn_messages(MSGS, {"agentSessionResume": True})],
            ["instructions", "RAG context", "second"],
        )


class LocalChatPackageTests(unittest.TestCase):
    """Free text with an agent: Q&A stays read-only, Harper may write under the generated root."""

    TOKEN = "f" * 48

    @classmethod
    def setUpClass(cls):
        cls._env = patch.dict(os.environ, {"CLIKE_API_TOKEN": cls.TOKEN})
        cls._env.start()
        from starlette.testclient import TestClient

        from app import app

        cls.client = TestClient(app, base_url="http://127.0.0.1:8080", raise_server_exceptions=False)

    @classmethod
    def tearDownClass(cls):
        cls._env.stop()

    def _chat(self, mode):
        body = {"mode": mode, "model": "auto", "project_id": "p", "executionPreference": "local_agent_only",
                "localAgentExecutor": "codex", "messages": [{"role": "user", "content": "create factorial.py"}]}
        r = self.client.post("/v1/chat", json=body, headers={"Authorization": f"Bearer {self.TOKEN}"})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_free_is_read_only(self):
        pkg = self._chat("free")
        self.assertEqual(pkg["mode"], "free")
        self.assertNotIn("output_root", pkg)

    def test_harper_writes_only_under_the_generated_root(self):
        pkg = self._chat("harper")
        self.assertEqual(pkg["mode"], "harper")
        self.assertRegex(pkg["output_root"], r"^generated/[0-9a-f]{8}$")
        self.assertIn(f"under the directory '{pkg['output_root']}/'", pkg["prompt"])
        self.assertIn("create factorial.py", pkg["prompt"])

    def test_every_agent_prompt_asks_for_the_language_of_the_user(self):
        from routes.v1 import LANGUAGE_REMINDER, REPLY_LANGUAGE

        for mode in ["free", "harper"]:
            prompt = self._chat(mode)["prompt"]
            self.assertIn(REPLY_LANGUAGE, prompt, mode)
            # "create factorial.py" does not make its language clear: the generic reminder, after the turn
            self.assertTrue(prompt.endswith(LANGUAGE_REMINDER), mode)
            self.assertLess(prompt.index("create factorial.py"), prompt.index(LANGUAGE_REMINDER), "after the user's turn")
        r = self.client.post("/v1/generate", json={
            "mode": "coding", "model": "auto", "project_id": "p", "executionPreference": "local_agent_only",
            "localAgentExecutor": "codex", "messages": [{"role": "user", "content": "crea factorial.py"}],
        }, headers={"Authorization": f"Bearer {self.TOKEN}"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIn(REPLY_LANGUAGE, r.json()["prompt"])
        self.assertTrue(r.json()["prompt"].endswith(LANGUAGE_REMINDER))

    def test_a_coding_agent_is_not_told_to_answer_through_a_tool_it_does_not_have(self):
        # the cloud's emit_files rule ("never write normal content") made a local model answer with text only
        r = self.client.post("/v1/generate", json={
            "mode": "coding", "model": "auto", "project_id": "p", "executionPreference": "local_agent_only",
            "localAgentExecutor": "opencode", "messages": [{"role": "user", "content": "crea factorial.py"}],
        }, headers={"Authorization": f"Bearer {self.TOKEN}"})
        self.assertEqual(r.status_code, 200, r.text)
        prompt = r.json()["prompt"]
        self.assertNotIn("emit_files", prompt)
        self.assertIn(f"under the directory '{r.json()['output_root']}/'", prompt)
        self.assertIn("crea factorial.py", prompt)

    def test_the_language_of_the_latest_message_is_named_whatever_came_before(self):
        body = {"mode": "free", "model": "auto", "project_id": "p", "executionPreference": "local_agent_only",
                "localAgentExecutor": "opencode", "messages": [
                    {"role": "user", "content": "ciao, come stai?"},
                    {"role": "assistant", "content": "Ciao! Come posso aiutarti?"},
                    {"role": "user", "content": "Thanks. In one sentence: what can you do for me?"}]}
        for resume in [False, True]:
            r = self.client.post("/v1/chat", json={**body, "agentSessionResume": resume}, headers={"Authorization": f"Bearer {self.TOKEN}"})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertTrue(r.json()["prompt"].endswith("(The user's latest message is in English: reply in English.)"), resume)


if __name__ == "__main__":
    unittest.main()
