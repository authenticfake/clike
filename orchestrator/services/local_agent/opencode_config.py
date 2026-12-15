"""The catalog's local models, as OpenCode configuration (clike.opencode_config.v1).

OpenCode reads extra configuration from the OPENCODE_CONFIG_CONTENT variable. The extension and the
benchmark put this document there when they start it, so a model declared once in CLike's catalog is
also an OpenCode model (``clike/<catalog name>``): nothing to paste in the agent's own files, the
same sampling as the cloud execution, and one place to change it.

Only local servers are exported (a remote endpoint stays on the cloud execution), and a key is only
named, never copied: OpenCode reads ``{env:NAME}`` from its own environment. The catalog describes URLs as the gateway container
sees them; the host aliases of the container runtimes are the host's loopback here.
"""

from __future__ import annotations

import ipaddress
import re
from typing import Any, Dict, Iterable, List
from urllib.parse import urlsplit, urlunsplit

from services.llm_contracts import _is_local_entry

SCHEMA_VERSION = "clike.opencode_config.v1"
PROVIDER_ID = "clike"
# The AI SDK package OpenCode uses for any OpenAI-compatible server.
_COMPATIBLE_NPM = "@ai-sdk/openai-compatible"
# How the gateway container reaches the host (Podman, Docker): the same server is 127.0.0.1 here.
_CONTAINER_HOST_ALIASES = frozenset({"host.containers.internal", "host.docker.internal"})
# A local server with no key still needs a bearer value (as the gateway sends).
_NO_KEY = "EMPTY"
# The catalog's own rule for key variables (gateway providers/endpoints.py): never a CLIKE_* secret.
_KEY_ENV = re.compile(r"^(?!CLIKE_)[A-Z][A-Z0-9_]*_API_KEY$")


def host_base_url(base_url: Any) -> str:
    """The catalog URL as the host sees it, or "" when the host cannot reach it by that name
    (a compose service name resolves only inside the containers' network)."""
    parts = urlsplit(str(base_url or "").strip())
    host = (parts.hostname or "").lower()
    if parts.scheme not in {"http", "https"} or not host:
        return ""
    if host in _CONTAINER_HOST_ALIASES:
        host = "127.0.0.1"
    elif host != "localhost":
        try:
            ipaddress.ip_address(host)
        except ValueError:
            if "." not in host:
                return ""
    netloc = host + (f":{parts.port}" if parts.port else "")
    return urlunsplit((parts.scheme, netloc, parts.path.rstrip("/"), "", ""))


def _slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def opencode_config(models: Iterable[Dict[str, Any]]) -> Dict[str, Any]:
    """{"schema_version", "config": OpenCode configuration, "models": ["clike/<name>", ...]}."""
    groups: Dict[str, Dict[str, Any]] = {}
    refs: List[str] = []
    for m in models or []:
        if not isinstance(m, dict) or m.get("enabled") is not True or m.get("available", True) is False:
            continue
        if not _is_local_entry(m) or str(m.get("provider") or "").lower() == "ollama":
            continue
        if str(m.get("modality") or "chat") != "chat":
            continue
        url = host_base_url(m.get("base_url"))
        name = str(m.get("name") or "").strip()
        remote = str(m.get("remote_name") or name).strip()
        if not url or not name:
            continue
        if url not in groups:
            # one provider per server: the first is "clike", the others are named by their address
            pid = PROVIDER_ID if not groups else f"{PROVIDER_ID}-{_slug(urlsplit(url).netloc)}"
            key_env = str(m.get("api_key_env") or "").strip()
            # a key is named, never copied: OpenCode reads it from its own environment ({env:NAME})
            groups[url] = {"id": pid, "models": {},
                           "key": f"{{env:{key_env}}}" if _KEY_ENV.match(key_env) else _NO_KEY}
        model: Dict[str, Any] = {"id": remote, "name": f"{name} (CLike catalog)"}
        limit = {k: int(m[src]) for k, src in (("context", "context_window"), ("output", "max_output_tokens"))
                 if isinstance(m.get(src), int) and not isinstance(m.get(src), bool) and m[src] > 0}
        if limit:
            model["limit"] = limit
        sampling = m.get("sampling")
        if isinstance(sampling, dict) and sampling:
            # the request body gets these keys as written: the same names the gateway sends
            model["options"] = dict(sampling)
        groups[url]["models"][name] = model
        refs.append(f"{groups[url]['id']}/{name}")
    providers = {
        g["id"]: {
            "npm": _COMPATIBLE_NPM,
            "name": "CLike catalog" + ("" if g["id"] == PROVIDER_ID else f" ({urlsplit(url).netloc})"),
            "options": {"baseURL": url, "apiKey": g["key"]},
            "models": g["models"],
        }
        for url, g in groups.items()
    }
    return {"schema_version": SCHEMA_VERSION, "config": {"provider": providers} if providers else {}, "models": refs}
