# Clike Gateway (FastAPI)

OpenAI-like endpoints backed by the providers of the model catalog — the cloud providers and any server
that speaks the OpenAI chat API (provider kind `openai_compatible`: a hosted open-weight API, a model router,
a local inference server) — Harper model calls on the messages composed by the orchestrator, and telemetry. Every endpoint except `/health` requires `Authorization: Bearer <CLIKE_API_TOKEN>`.

## Endpoints
- `GET  /health`
- `GET  /v1/models`, `GET /v1/models/validate`, `GET /v1/providers`
- `POST /v1/chat/completions`
- `POST /v1/embeddings`
- `POST /v1/harper/run`, `POST /v1/harper/telemetry`
- `/v1/metrics/*` (telemetry API and UI)

## Run
```bash
uv sync --frozen                      # Python 3.12, locked in uv.lock
export MODELS_CONFIG=$(pwd)/../configs/models.yaml CLIKE_API_TOKEN=…
uv run uvicorn main:app --host 127.0.0.1 --port 8000 --reload
uv run pytest -q                      # independent from orchestrator code
```

## models.yaml

The catalog is [`configs/models.yaml`](../configs/models.yaml), mounted read-only. An `openai_compatible`
entry gives `base_url`, `remote_name`, `api_key_env` (a `*_API_KEY` variable), prices, context and, if its
makers recommend it, `sampling`; the endpoint comes only from the catalog, never from a request, over
`https` unless the address is local, and a template without `enabled: true` cannot be called. An entry
that is not reachable or has no key is reported by `GET /v1/models` with the reason. In containers, use
service names (e.g. `http://ollama:11434`) or `host.containers.internal` for a server on the host, such as
the [local model](../docs/local-model.md). Details: [setup and runtime](../docs/setup-and-runtime.md).
