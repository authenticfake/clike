#!/usr/bin/env python3
"""A small proxy in front of the local MLX server (scripts/local-model.sh serve), on CLike's local-model port.

Qwen3-Coder sometimes writes a tool call after a sentence of its own without the opening `<tool_call>` tag
(`...Let me check.\\n<function=glob>\\n<parameter=pattern>\\n...\\n</parameter>\\n</function>\\n</tool_call>`).
The MLX server recognises a call only from that tag, so the call came back as text: OpenCode never ran it
and the phase wrote nothing. This proxy turns such text back into OpenAI `tool_calls`.

A request without tools passes through untouched, streamed as it comes. A request with tools is sent to the
server whole (not streamed); its answer is fixed when needed and returned in the shape the client asked for
(a JSON answer, or an SSE stream of the same content). Standard library only.

    python3 scripts/local_model_proxy.py --port 8100 --upstream http://127.0.0.1:8101
"""
from __future__ import annotations

import argparse
import json
import re
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional, Tuple

_FUNCTION_RE = re.compile(r"<function=([^>\s]+)>(.*?)</function>", re.DOTALL)
_PARAMETER_RE = re.compile(r"<parameter=([^>\s]+)>(.*?)</parameter>", re.DOTALL)
_TAG_RE = re.compile(r"</?tool_call>")


def _param_value(raw: str, schema: Dict[str, Any]) -> Any:
    """A parameter's value: as written for a string, parsed as JSON for the other types when it parses."""
    value = raw[1:] if raw.startswith("\n") else raw
    value = value[:-1] if value.endswith("\n") else value
    if str(schema.get("type") or "string").lower() in {"string", "str", "text"}:
        return value
    try:
        return json.loads(value)
    except (ValueError, TypeError):
        return value


def _tool_schemas(tools: Optional[List[Dict[str, Any]]]) -> Dict[str, Dict[str, Any]]:
    out: Dict[str, Dict[str, Any]] = {}
    for tool in tools or []:
        fn = tool.get("function") if isinstance(tool, dict) else None
        if isinstance(fn, dict) and fn.get("name"):
            out[str(fn["name"])] = ((fn.get("parameters") or {}).get("properties") or {})
    return out


def text_tool_calls(content: str, tools: Optional[List[Dict[str, Any]]]) -> Tuple[str, List[Dict[str, Any]]]:
    """The tool calls written as text in `content` (the Qwen3-Coder XML form, with or without `<tool_call>`),
    for tools the request declared, and the text before them. Returns (content, []) when there is none."""
    schemas = _tool_schemas(tools)
    calls: List[Dict[str, Any]] = []
    first = None
    for match in _FUNCTION_RE.finditer(content or ""):
        name = match.group(1).strip()
        if name not in schemas:
            continue
        first = match.start() if first is None else first
        props = schemas[name]
        args = {p.group(1).strip(): _param_value(p.group(2), props.get(p.group(1).strip()) or {})
                for p in _PARAMETER_RE.finditer(match.group(2))}
        calls.append({"id": f"call_{uuid.uuid4().hex[:24]}", "type": "function",
                      "function": {"name": name, "arguments": json.dumps(args, ensure_ascii=False)}})
    if not calls:
        return content, []
    before = _TAG_RE.sub("", content[:first]).rstrip()
    return before, calls


def fix_completion(answer: Dict[str, Any], tools: Optional[List[Dict[str, Any]]]) -> Dict[str, Any]:
    """A chat completion with the tool calls its text holds turned into `tool_calls` (unchanged otherwise)."""
    for choice in answer.get("choices") or []:
        message = choice.get("message") or {}
        if message.get("tool_calls") or "<function=" not in str(message.get("content") or ""):
            continue
        content, calls = text_tool_calls(str(message.get("content") or ""), tools)
        if calls:
            message["content"] = content or None
            message["tool_calls"] = calls
            choice["finish_reason"] = "tool_calls"
    return answer


def sse_events(answer: Dict[str, Any], include_usage: bool) -> List[Dict[str, Any]]:
    """The chunks of a streamed answer equivalent to a complete one (role, text, tool calls, finish, usage)."""
    base = {"id": answer.get("id") or f"chatcmpl-{uuid.uuid4().hex[:24]}", "object": "chat.completion.chunk",
            "created": answer.get("created") or int(time.time()), "model": answer.get("model") or "local"}
    choice = (answer.get("choices") or [{}])[0]
    message = choice.get("message") or {}
    chunks = [{**base, "choices": [{"index": 0, "delta": {"role": "assistant"}, "finish_reason": None}]}]
    if message.get("content"):
        chunks.append({**base, "choices": [{"index": 0, "delta": {"content": message["content"]}, "finish_reason": None}]})
    for i, call in enumerate(message.get("tool_calls") or []):
        chunks.append({**base, "choices": [{"index": 0, "finish_reason": None, "delta": {"tool_calls": [
            {"index": i, "id": call.get("id"), "type": "function", "function": call.get("function")}]}}]})
    chunks.append({**base, "choices": [{"index": 0, "delta": {}, "finish_reason": choice.get("finish_reason") or "stop"}]})
    if include_usage and answer.get("usage"):
        chunks.append({**base, "choices": [], "usage": answer["usage"]})
    return chunks


class Proxy(BaseHTTPRequestHandler):
    upstream = "http://127.0.0.1:8101"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:  # quiet: the server logs the work
        pass

    def _forward(self, body: Optional[bytes]) -> Any:
        req = urllib.request.Request(self.upstream + self.path, data=body, method=self.command,
                                     headers={"Content-Type": self.headers.get("Content-Type") or "application/json"})
        return urllib.request.urlopen(req, timeout=3600)

    def _send(self, status: int, payload: bytes, content_type: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _passthrough(self, body: Optional[bytes]) -> None:
        try:
            upstream = self._forward(body)
        except urllib.error.HTTPError as err:
            self._send(err.code, err.read(), err.headers.get("Content-Type") or "application/json")
            return
        self.send_response(upstream.status)
        self.send_header("Content-Type", upstream.headers.get("Content-Type") or "application/json")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        while True:
            chunk = upstream.read1(65536) if hasattr(upstream, "read1") else upstream.read(65536)
            if not chunk:
                break
            self.wfile.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
            self.wfile.flush()
        self.wfile.write(b"0\r\n\r\n")

    def do_GET(self) -> None:  # noqa: N802 (http.server naming)
        self._passthrough(None)

    def do_POST(self) -> None:  # noqa: N802
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        try:
            request = json.loads(body or b"{}")
        except ValueError:
            request = {}
        if not self.path.rstrip("/").endswith("/chat/completions") or not request.get("tools"):
            self._passthrough(body)
            return
        stream = bool(request.get("stream"))
        include_usage = bool((request.get("stream_options") or {}).get("include_usage"))
        whole = {k: v for k, v in request.items() if k not in ("stream", "stream_options")}
        try:
            answer = json.load(self._forward(json.dumps(whole).encode()))
        except urllib.error.HTTPError as err:
            self._send(err.code, err.read(), err.headers.get("Content-Type") or "application/json")
            return
        answer = fix_completion(answer, request.get("tools"))
        if not stream:
            self._send(200, json.dumps(answer).encode(), "application/json")
            return
        events = "".join(f"data: {json.dumps(c)}\n\n" for c in sse_events(answer, include_usage)) + "data: [DONE]\n\n"
        self._send(200, events.encode(), "text/event-stream")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--port", type=int, default=8100)
    parser.add_argument("--upstream", default="http://127.0.0.1:8101")
    args = parser.parse_args()
    Proxy.upstream = args.upstream.rstrip("/")
    ThreadingHTTPServer(("127.0.0.1", args.port), Proxy).serve_forever()


if __name__ == "__main__":
    main()
