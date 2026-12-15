# gateway/routes/chat.py
import os, httpx, json, logging
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field
from typing import List, Dict, Any, Optional, Union

from providers import openai_compat as oai
from providers import anthropic as anth
from providers import endpoints
from config import load_models_cfg
from model_resolver import LocalOnlyPolicyError, check_local_only

OPENAI_BASE = os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
OPENAI_API_KEY = os.getenv("OPENAI_API_KEY")
ANTHROPIC_API_KEY = os.getenv("ANTHROPIC_API_KEY")
ANTHROPIC_BASE= os.getenv("ANTHROPIC_BASE_URL", "https://api.anthropic.com/v1").rstrip("/")
OLLAMA_BASE = os.getenv("OLLAMA_BASE_URL", "http://ollama:11434").rstrip("/")
# Ollama (and any OpenAI-compatible local server) is served through openai_compat (decision D3).
OLLAMA_OPENAI_BASE = OLLAMA_BASE if OLLAMA_BASE.endswith("/v1") else f"{OLLAMA_BASE}/v1"
DEFAULT_CHAT_TIMEOUT_S = float(os.getenv("CHAT_TIMEOUT_S", "240"))


def provider_error_status(result: Any) -> int:
    """HTTP status for a failed unified provider result: 429 stays 429, everything else is 502."""
    raw = (result or {}).get("raw") if isinstance(result, dict) else None
    upstream = (raw or {}).get("status_code") if isinstance(raw, dict) else None
    return 429 if upstream == 429 else 502


def provider_not_configured(provider: str, env: str | None = None) -> HTTPException:
    """The gateway has no credentials for ``provider``: a server configuration problem (503), not a
    client authentication failure, so it is never reported as 401 (the extension reserves 401/503
    with a top-level ``code`` for the service token)."""
    env = env or {"openai": "OPENAI_API_KEY", "anthropic": "ANTHROPIC_API_KEY"}.get(provider, f"{provider.upper()}_API_KEY")
    return HTTPException(503, detail={
        "code": "provider_not_configured",
        "message": f"provider '{provider}' is not configured on the gateway ({env} is not set)",
    })


def raise_for_provider_failure(result: Any, model: str) -> Any:
    """Unified results with ok=False become HTTP errors (they used to be returned as 200)."""
    if isinstance(result, dict) and result.get("ok") is False:
        errors = result.get("errors") or []
        raise HTTPException(
            provider_error_status(result),
            detail={"message": f"provider call failed for model={model}", "errors": errors[:5]},
        )
    return result


def catalog_endpoint(entry: dict | None, provider: str) -> endpoints.Endpoint:
    """The OpenAI-compatible endpoint of a catalog entry: 503 when its key is not set, 400 when the
    entry is missing or misconfigured (the endpoint never comes from the request)."""
    try:
        return endpoints.resolve_endpoint(entry)
    except endpoints.EndpointError as e:
        if e.missing_key:
            raise provider_not_configured(provider, e.missing_key)
        raise HTTPException(400, detail={"code": "model_endpoint_invalid", "message": str(e)})


router = APIRouter()
log = logging.getLogger("gateway.chat")


# Preferred snapshots for OpenAI (if available)
SNAPSHOT_ALIAS = {
    "gpt-5": "gpt-5-2025-08-07",
    "gpt-5-mini": "gpt-5-mini-2025-08-07",
    "gpt-5-nano": "gpt-5-nano-2025-08-07",
}

_models_cache = {"ts": 0.0, "ids": []}  # list for JSON-friendliness


def _sanitize_mode_contract_payload(provider: str, mode_contract: dict | None, response_format, tools, tool_choice) -> dict:
    contract = dict(mode_contract or {})
    mode = str(contract.get("mode") or "free").lower()
    allow_file_output = bool(contract.get("allow_file_output", False))

    rf = response_format
    tl = tools
    tc = tool_choice

    if mode == "free" and not allow_file_output:
        rf = None
        tl = None
        tc = None

    prov = str(provider or "").lower().strip()

    # In free chat, never allow file-generation contract.
    # In coding/harper, do NOT strip tools for OpenAI, because GPT-5 family
    # is more reliable with tool-calling than with long textual JSON output.
    if mode == "free" and prov in {"openai", "azure_openai"} and tl:
        tl = None
        tc = None

    # Tool-oriented providers should not receive response_format.
    # (OpenAI-compatible servers differ on json_schema, so the file contract travels in the prompt.)
    if (prov in {"anthropic", "ollama"} or endpoints.is_openai_compatible(prov)) and rf:
        rf = None

    return {
        "response_format": rf,
        "tools": tl,
        "tool_choice": tc,
    }
# --- Schemas ---------------------------------------------------------------

class ChatMessage(BaseModel):
    role: str
    content: str

class ChatRequest(BaseModel):
    model: str
    messages: List[ChatMessage]
    temperature: Optional[float] = None
    max_tokens: Optional[int] = None
    response_format: Optional[Dict[str, Any]] = None
    tools: Optional[List[Dict[str, Any]]] = None
    tool_choice: Optional[Union[str, Dict[str, Any]]] = None
    profile: Optional[str] = None
    timeout: Optional[float] = None

    provider: Optional[str] = Field(None, description="openai|anthropic|ollama|openai_compatible")
    base_url: Optional[str] = None
    remote_name: Optional[str] = None
    max_completion_tokens: Optional[int] = Field(None, description="GPT-5 style")
    mode_contract: Optional[Dict[str, Any]] = None

# ---------- Utils ----------

def _infer_provider(model: str) -> str:
    m = (model or "").lower()
    # typical prefixes coming from models.yaml as id
    if m.startswith("ollama:"): return "ollama"
    return "openai"

def _json(obj: Any) -> str:
    try:
        return json.dumps(obj, ensure_ascii=False)
    except Exception:
        return str(obj)

def _load_model_catalog() -> list[dict]:
    try:
        _, models = load_models_cfg(os.getenv("MODELS_CONFIG", "/workspace/configs/models.yaml"))
        return models or []
    except Exception:
        return []

def match_catalog_entry(models: list[dict], model_name: str) -> dict | None:
    """The catalog entry for a model: by id first, then by name or remote name. The id is unique,
    while two hosts can serve the same remote model (one name, two prices and two keys)."""
    wanted = (model_name or "").strip().lower()
    if not wanted:
        return None
    for m in models:
        if str(m.get("id") or "").strip().lower() == wanted:
            return m
    for m in models:
        names = {str(m.get(k) or "").strip().lower() for k in ("name", "remote_name")}
        if wanted in names:
            return m
    return None


def _match_model_entry(model_name: str) -> dict | None:
    return match_catalog_entry(_load_model_catalog(), model_name)


def enforce_source_policy(entry: dict | None) -> None:
    """routing.never_send_source_to_cloud fails closed: a request for a model that is not local is
    refused (409 source_stays_local) before anything is sent."""
    try:
        cfg, _ = load_models_cfg(os.getenv("MODELS_CONFIG", "/workspace/configs/models.yaml"))
    except Exception:
        cfg = {}
    try:
        check_local_only(cfg or {}, entry)
    except LocalOnlyPolicyError as e:
        raise HTTPException(409, {"code": e.code, "message": str(e)})
# ---------- Endpoint ----------
@router.post("/v1/chat/completions")
async def chat_completions(req: ChatRequest,  request: Request):
    resolved_entry = _match_model_entry(req.model)
    enforce_source_policy(resolved_entry)

    provider = endpoints.effective_provider(
        req.provider or request.headers.get("X-CLike-Provider"), resolved_entry
    ) or _infer_provider(req.model)

    model = (
        req.remote_name
        or (resolved_entry or {}).get("remote_name")
        or (resolved_entry or {}).get("name")
        or req.model
    )
    if endpoints.is_openai_compatible(provider):
        # the catalog decides which model the gateway's key pays for
        model = (resolved_entry or {}).get("remote_name") or (resolved_entry or {}).get("name") or req.model
    # Convert ChatMessage (pydantic) -> dict
    messages = []
    for m in (req.messages or []):
        try:
            messages.append(m.dict() if hasattr(m, "dict") else dict(m))
        except Exception:
            # extra-safe fallback
            messages.append({"role": getattr(m, "role", "user"), "content": getattr(m, "content", "")})

    temperature = 0.4 if req.temperature is None else req.temperature  # 0 is a valid value
    max_tokens = req.max_tokens
    response_format = req.response_format
    tools = req.tools
    tool_choice = req.tool_choice
    sanitized = _sanitize_mode_contract_payload(
        provider=provider,
        mode_contract=req.mode_contract,
        response_format=response_format,
        tools=tools,
        tool_choice=tool_choice,
    )
    response_format = sanitized["response_format"]
    tools = sanitized["tools"]
    tool_choice = sanitized["tool_choice"]
    remote = (req.remote_name or model)
    timeout = req.timeout or DEFAULT_CHAT_TIMEOUT_S  # never unlimited

    # Log only JSON-safe types (avoid pydantic objects)
    log.info(
        "chat payload (safe) %s",
        _json({
            "provider": provider,
            "req_model": req.model,
            "resolved_model": model,
            "messages_len": len(messages),
            "has_tools": bool(tools),
            "has_tool_choice": bool(tool_choice),
            "has_response_format": bool(response_format),
            "max_tokens": max_tokens,
        })
    )


    # Routing by provider
    if provider == "openai":
        if not OPENAI_API_KEY:
            raise provider_not_configured("openai")
        data = await oai.chat(OPENAI_BASE, OPENAI_API_KEY, model, messages, temperature=temperature,
                                                                            max_tokens=max_tokens,
                                                                            tools=tools,
                                                                            tool_choice=tool_choice,
                                                                            response_format=response_format,
                                                                            timeout=timeout) 
        return raise_for_provider_failure(data, model)
    if provider == "ollama":
        data = await oai.chat(OLLAMA_OPENAI_BASE, "ollama", model, messages, temperature=temperature,
                              max_tokens=max_tokens, tools=tools, tool_choice=tool_choice,
                              response_format=response_format, timeout=timeout)
        return raise_for_provider_failure(data, model)
    if endpoints.is_openai_compatible(provider):
        ep = catalog_endpoint(resolved_entry, provider)
        data = await oai.chat(ep.base_url, ep.api_key, model, messages, temperature=temperature,
                              max_tokens=max_tokens, tools=tools, tool_choice=tool_choice,
                              response_format=response_format, timeout=timeout, compatible=True,
                              sampling=dict(ep.sampling))
        return raise_for_provider_failure(data, model)
    elif provider == "anthropic":
        if not ANTHROPIC_API_KEY:
            raise provider_not_configured("anthropic")
            
        try:
            data = await anth.chat(
                ANTHROPIC_BASE, 
                ANTHROPIC_API_KEY, 
                model, 
                messages, 
                temperature=temperature,
                max_tokens=max_tokens,
                tools=tools,
                tool_choice=tool_choice,
                response_format=response_format,
                timeout=timeout)
            return raise_for_provider_failure(data, model)
        except httpx.HTTPStatusError as e:
            txt = e.response.text if e.response is not None else str(e)
            code = e.response.status_code if e.response is not None else 502
            raise HTTPException(code, detail=f"provider error for model={model}: {txt}")
        except httpx.HTTPError as e:
            raise HTTPException(502, detail=f"provider connection error: {e}")
    else:
        raise HTTPException(400, f"unsupported provider for chat: {provider} for model '{req.model}")

