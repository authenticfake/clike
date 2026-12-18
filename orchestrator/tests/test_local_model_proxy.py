"""scripts/local_model_proxy.py: a tool call the local model wrote as text (Qwen3-Coder without `<tool_call>`,
seen on an /extend with OpenCode) reaches the client as a real tool call; requests without tools pass through."""

import importlib.util
import json
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SPEC = importlib.util.spec_from_file_location("local_model_proxy", Path(__file__).resolve().parents[2] / "scripts" / "local_model_proxy.py")
proxy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(proxy)

TOOLS = [{"type": "function", "function": {"name": "glob", "parameters": {"type": "object", "properties": {"pattern": {"type": "string"}}}}},
         {"type": "function", "function": {"name": "read", "parameters": {"type": "object", "properties": {"filePath": {"type": "string"}, "limit": {"type": "integer"}}}}}]
TEXT_CALL = ("Let me first check what files exist.\n\n<function=glob>\n<parameter=pattern>\ndocs/harper/*.md\n</parameter>\n"
             "</function>\n</tool_call>")


def test_a_call_written_as_text_becomes_a_tool_call():
    content, calls = proxy.text_tool_calls(TEXT_CALL, TOOLS)
    assert content == "Let me first check what files exist."
    assert [c["function"]["name"] for c in calls] == ["glob"]
    assert json.loads(calls[0]["function"]["arguments"]) == {"pattern": "docs/harper/*.md"}
    # with the opening tag too, several calls, typed parameters
    two = "<tool_call>\n<function=read>\n<parameter=filePath>\na.py\n</parameter>\n<parameter=limit>\n20\n</parameter>\n</function>\n</tool_call>" \
          "<tool_call>\n<function=glob>\n<parameter=pattern>\n*.md\n</parameter>\n</function>\n</tool_call>"
    content, calls = proxy.text_tool_calls(two, TOOLS)
    assert content == "" and json.loads(calls[0]["function"]["arguments"]) == {"filePath": "a.py", "limit": 20}
    # a tool the request did not declare, or plain text, stays text
    assert proxy.text_tool_calls("<function=rm>\n</function>", TOOLS)[1] == []
    assert proxy.text_tool_calls("no call here", TOOLS) == ("no call here", [])


class _Upstream(BaseHTTPRequestHandler):
    seen = []

    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        _Upstream.seen.append(body)
        if body.get("tools"):
            payload = {"id": "x", "created": 1, "model": "m", "usage": {"prompt_tokens": 5, "completion_tokens": 3},
                       "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": TEXT_CALL}}]}
            data, ctype = json.dumps(payload).encode(), "application/json"
        else:
            data, ctype = b'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', "text/event-stream"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def _serve(handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def _post(port, body):
    req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return r.headers.get("Content-Type"), r.read().decode()


def test_through_the_proxy_streamed_and_not():
    upstream = _serve(_Upstream)
    proxy.Proxy.upstream = f"http://127.0.0.1:{upstream.server_port}"
    front = _serve(proxy.Proxy)
    try:
        msgs = [{"role": "user", "content": "list"}]
        _, text = _post(front.server_port, {"model": "m", "messages": msgs, "tools": TOOLS})
        message = json.loads(text)["choices"][0]
        assert message["finish_reason"] == "tool_calls" and message["message"]["tool_calls"][0]["function"]["name"] == "glob"
        assert "stream" not in _Upstream.seen[-1], "the server answers whole when tools are declared"

        ctype, text = _post(front.server_port, {"model": "m", "messages": msgs, "tools": TOOLS, "stream": True,
                                                "stream_options": {"include_usage": True}})
        assert ctype == "text/event-stream"
        chunks = [json.loads(line[6:]) for line in text.split("\n\n") if line.startswith("data: {")]
        deltas = [c["choices"][0]["delta"] for c in chunks if c["choices"]]
        assert any(d.get("tool_calls") for d in deltas) and chunks[-1]["usage"]["completion_tokens"] == 3
        assert text.rstrip().endswith("data: [DONE]")
        assert [c["choices"][0]["finish_reason"] for c in chunks if c["choices"]][-1] == "tool_calls"

        # without tools: passed through as the server streams it
        ctype, text = _post(front.server_port, {"model": "m", "messages": msgs, "stream": True})
        assert ctype == "text/event-stream" and '"content":"hi"' in text
    finally:
        front.shutdown()
        upstream.shutdown()
