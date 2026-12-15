"""OpenAI-compatible endpoints from the model catalog: open-weight models and the hosts that serve them.

One provider kind, ``openai_compatible``, reaches every server that speaks the OpenAI chat API —
DeepSeek, Moonshot (Kimi), Z.ai (GLM), OpenRouter, Together, a local vLLM or SGLang — so adding an
open-weight model is a catalog entry, not code:

    - id: deepseek:deepseek-flash
      provider: openai_compatible
      base_url: https://api.deepseek.com
      api_key_env: DEEPSEEK_API_KEY
      remote_name: deepseek-flash

The endpoint comes only from the catalog (``configs/models.yaml``, mounted read-only), never from a
request, and three rules keep an entry from turning the gateway into an exfiltration channel for
the secrets in its environment:

1. the key is read from a variable named ``*_API_KEY`` that is not CLike's own (``CLIKE_*``), so no
   entry can send the service token or another non-key secret to the server it names (the catalog
   is trusted for which provider key goes to which host: it is mounted read-only);
2. a remote server is reached over ``https`` only; plain ``http`` is accepted for a local one — a
   loopback or private address, or a single-label host such as a compose service (``vllm``); a
   link-local address (where cloud instance metadata lives) is never local;
3. the URL carries no credentials, query or fragment.

The request never chooses where its tokens go: for an entry of this kind the provider and the
remote model name come from the catalog too, and a disabled entry (a template) cannot be called.

``deepseek`` and ``vllm`` were accepted by the catalog validator before but never routed: they are
now names of this same kind.
"""
from __future__ import annotations

import ipaddress
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

OPENAI_COMPATIBLE = "openai_compatible"
_KIND_NAMES = frozenset({OPENAI_COMPATIBLE, "deepseek", "vllm"})

_KEY_ENV_RE = re.compile(r"^[A-Z][A-Z0-9_]*_API_KEY$")
_RESERVED_ENV_PREFIX = "CLIKE_"
_LOCAL_HOSTNAMES = frozenset({"localhost", "host.containers.internal", "host.docker.internal"})
# A local server with no key still needs a bearer value; vLLM and SGLang document this one.
_NO_KEY = "EMPTY"
# Sampling a catalog entry may set for its model (the values its makers recommend; many open-weight
# models repeat themselves at the low temperatures CLike asks for). Numbers only, nothing else.
SAMPLING_KEYS = frozenset({"temperature", "top_p", "top_k", "min_p", "repetition_penalty",
                           "presence_penalty", "frequency_penalty"})


class EndpointError(ValueError):
    """A catalog entry that cannot be called: misconfigured, or its key is not set (``missing_key``)."""

    def __init__(self, message: str, *, missing_key: str | None = None):
        super().__init__(message)
        self.missing_key = missing_key


@dataclass(frozen=True)
class Endpoint:
    base_url: str
    api_key: str
    local: bool
    sampling: Mapping[str, float] = field(default_factory=dict)


def is_openai_compatible(provider: Any) -> bool:
    return str(provider or "").strip().lower() in _KIND_NAMES


def effective_provider(requested: Any, entry: Mapping[str, Any] | None) -> str:
    """The provider a call goes to. The catalog wins whenever either side is ``openai_compatible``,
    so a request can neither move a catalog model to another kind nor reach this kind with a model
    the catalog declares as something else; for the other providers the request still chooses."""
    catalog = str((entry or {}).get("provider") or "").strip().lower()
    asked = str(requested or "").strip().lower()
    if is_openai_compatible(catalog) or is_openai_compatible(asked):
        return catalog or asked
    return asked or catalog


def is_local_base_url(url: Any) -> bool:
    """True for a server on this machine or network: loopback, private or a single-label host.
    Link-local addresses (cloud instance metadata) and the unspecified address are not servers."""
    host = (urlsplit(str(url or "").strip()).hostname or "").lower()
    if not host:
        return False
    if host in _LOCAL_HOSTNAMES or host.endswith(".localhost"):
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return "." not in host  # a compose service or LAN name; public hosts always have a dot
    if ip.is_link_local or ip.is_unspecified:
        return False
    return ip.is_loopback or ip.is_private


def is_local_entry(entry: Mapping[str, Any]) -> bool:
    """A catalog entry that keeps source code on this machine or network, for the routing rule
    ``never_send_source_to_cloud``. Declared, never guessed: ``local: true`` on an entry whose
    ``base_url`` is local too (a private address can still be a cloud VPC)."""
    return entry.get("local") is True and is_local_base_url(entry.get("base_url"))


def endpoint_problems(entry: Mapping[str, Any]) -> list[str]:
    """What makes this catalog entry unusable, environment aside (the catalog validator reports these)."""
    problems: list[str] = []
    base_url = str(entry.get("base_url") or "").strip()
    if not base_url:
        return ["base_url is required"]

    parts = urlsplit(base_url)
    if parts.scheme not in {"http", "https"} or not parts.hostname:
        problems.append(f"base_url '{base_url}' is not an http(s) URL")
    else:
        if parts.username or parts.password:
            problems.append("base_url must not carry credentials (use api_key_env)")
        if parts.query or parts.fragment:
            problems.append("base_url must not carry a query or a fragment")
        local = is_local_base_url(base_url)
        if parts.scheme == "http" and not local:
            problems.append(f"base_url '{base_url}' must use https (http only for a local server)")

    key_env = str(entry.get("api_key_env") or "").strip()
    if key_env:
        if not _KEY_ENV_RE.match(key_env) or key_env.startswith(_RESERVED_ENV_PREFIX):
            problems.append(
                f"api_key_env '{key_env}' must name a provider key (*_API_KEY, not {_RESERVED_ENV_PREFIX}*)"
            )
    elif parts.hostname and not is_local_base_url(base_url):
        problems.append("api_key_env is required for a remote server")
    if entry.get("local") is True and not is_local_base_url(base_url):
        problems.append(f"local: true but base_url '{base_url}' is not a local server")
    return problems + sampling_problems(entry.get("sampling"))


def sampling_problems(sampling: Any) -> list[str]:
    if sampling is None:
        return []
    if not isinstance(sampling, Mapping):
        return ["sampling must be a mapping of sampling parameters"]
    problems = [f"sampling: unknown parameter '{k}' (one of {', '.join(sorted(SAMPLING_KEYS))})"
                for k in sampling if k not in SAMPLING_KEYS]
    problems += [f"sampling: '{k}' must be a number" for k, v in sampling.items()
                 if k in SAMPLING_KEYS and (isinstance(v, bool) or not isinstance(v, (int, float)))]
    return problems


def resolve_endpoint(entry: Mapping[str, Any] | None, env: Mapping[str, str] | None = None) -> Endpoint:
    """The endpoint to call for a catalog entry, or EndpointError saying why it cannot be called."""
    if not isinstance(entry, Mapping):
        raise EndpointError("an openai_compatible model must be declared in the model catalog")
    if entry.get("enabled") is not True:  # same rule as the Harper path: a template stays off
        raise EndpointError(f"model '{entry.get('id')}' is disabled in the model catalog")
    problems = endpoint_problems(entry)
    if problems:
        raise EndpointError(f"model '{entry.get('id')}': " + "; ".join(problems))

    env = os.environ if env is None else env
    base_url = str(entry["base_url"]).strip().rstrip("/")
    key_env = str(entry.get("api_key_env") or "").strip()
    api_key = (env.get(key_env) or "").strip() if key_env else ""
    if key_env and not api_key:
        raise EndpointError(f"{key_env} is not set", missing_key=key_env)
    return Endpoint(base_url=base_url, api_key=api_key or _NO_KEY, local=is_local_base_url(base_url),
                    sampling=dict(entry.get("sampling") or {}))


def availability(entry: Mapping[str, Any], env: Mapping[str, str] | None = None) -> dict[str, Any]:
    """``{available, reason}`` for the model list, without calling the server."""
    try:
        resolve_endpoint(entry, env)
    except EndpointError as e:
        return {"available": False, "reason": f"missing {e.missing_key}" if e.missing_key else str(e)}
    return {"available": True, "reason": ""}
