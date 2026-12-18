#!/usr/bin/env bash
# A local open-weight model for CLike, outside the compose stack, on this machine (macOS, Linux).
#
#   scripts/local-model.sh download   # fetch the model into the Hugging Face cache (never into the repository)
#   scripts/local-model.sh serve      # serve it on 127.0.0.1:${PORT} with the OpenAI chat API (foreground)
#   scripts/local-model.sh check      # is the server up? one short completion, with its time
#   scripts/local-model.sh catalog    # the entry for configs/models.yaml (cloud execution, and OpenCode's model)
#
# The engine follows the machine: on Apple silicon an MLX server (mlx-lm, installed with `uv tool`), elsewhere
# llama.cpp's llama-server with a GGUF model (install it first: `brew install llama.cpp` on an Intel Mac,
# your distribution's package or the release binaries on Linux). Windows: scripts/local-model.ps1.
#
# Env: PORT (8100; 8000 and 8080 are the CLike services), CTX (context tokens, 65536), PROMPT_CACHE (prompt caches
# the MLX server keeps, 2) and PROMPT_CACHE_GB (their memory, 4),
# MLX_MODEL (mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit, ~17 GB, 48 GB of memory or more),
# GGUF_MODEL (unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF:Q4_K_M, ~18 GB), LLAMA_ARGS (extra llama-server flags,
# e.g. "-ngl 99" to offload to a GPU). A smaller machine: pick a smaller model of the same family.
# The model is always served under the name `default_model`, so CLike's configuration is the same everywhere.
set -euo pipefail

PORT="${PORT:-8100}"
CTX="${CTX:-65536}"
# The MLX server keeps past prompts' caches in memory (10 by default: several GB, until the GPU runs out);
# two are enough for a chat and a phase in progress.
PROMPT_CACHE="${PROMPT_CACHE:-2}"
PROMPT_CACHE_GB="${PROMPT_CACHE_GB:-4}"
MLX_MODEL="${MLX_MODEL:-mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit}"
GGUF_MODEL="${GGUF_MODEL:-unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF:Q4_K_M}"
NAME="default_model"

engine() {
  if [ "$(uname -s)" = "Darwin" ] && [ "$(uname -m)" = "arm64" ]; then echo mlx; else echo llama; fi
}

need() {
  command -v "$1" >/dev/null 2>&1 || { echo "missing: $1 — $2" >&2; exit 1; }
}

ensure_mlx() {
  if ! command -v mlx_lm.server >/dev/null 2>&1; then
    need uv "install uv first: https://docs.astral.sh/uv/"
    uv tool install mlx-lm
  fi
}

download() {
  if [ "$(engine)" = mlx ]; then
    ensure_mlx
    py="$(dirname "$(readlink -f "$(command -v mlx_lm.server)")")/python"
    "$py" -c "from huggingface_hub import snapshot_download as d; print(d('$MLX_MODEL'))"
  else
    need uvx "install uv first: https://docs.astral.sh/uv/"
    repo="${GGUF_MODEL%%:*}"; quant="${GGUF_MODEL##*:}"
    uvx --from huggingface_hub hf download "$repo" --include "*${quant}*.gguf"
  fi
}

serve() {
  if [ "$(engine)" = mlx ]; then
    ensure_mlx
    # the MLX server on the next port, behind a small proxy on $PORT that turns a tool call the model wrote as
    # text (Qwen3-Coder, after a sentence of its own, without <tool_call>) into a real one (local_model_proxy.py)
    local inner=$(( PORT + 1 ))
    echo "serving $MLX_MODEL on http://127.0.0.1:$PORT/v1 as $NAME (Ctrl-C stops it)"
    mlx_lm.server --model "$MLX_MODEL" --host 127.0.0.1 --port "$inner" \
      --prompt-cache-size "$PROMPT_CACHE" --prompt-cache-bytes "$(( PROMPT_CACHE_GB * 1024 * 1024 * 1024 ))" &
    local server=$!
    trap 'kill "$server" 2>/dev/null' EXIT INT TERM
    python3 "$(dirname "$0")/local_model_proxy.py" --port "$PORT" --upstream "http://127.0.0.1:$inner"
  else
    need llama-server "install llama.cpp (brew install llama.cpp, a package, or the release binaries)"
    echo "serving $GGUF_MODEL on http://127.0.0.1:$PORT/v1 as $NAME (Ctrl-C stops it)"
    # shellcheck disable=SC2086
    exec llama-server -hf "$GGUF_MODEL" --host 127.0.0.1 --port "$PORT" --alias "$NAME" -c "$CTX" --jinja ${LLAMA_ARGS:-}
  fi
}

check() {
  need curl "curl is required"
  start=$(date +%s)
  out=$(curl -fsS "http://127.0.0.1:$PORT/v1/chat/completions" -H 'Content-Type: application/json' \
    -d "{\"model\":\"$NAME\",\"messages\":[{\"role\":\"user\",\"content\":\"Reply with the single word: ready\"}],\"max_tokens\":20}") \
    || { echo "no server on 127.0.0.1:$PORT (scripts/local-model.sh serve)" >&2; exit 1; }
  echo "$out" | head -c 400; echo
  echo "answered in $(( $(date +%s) - start )) s"
}

catalog_entry() {
  cat <<EOF
Add to configs/models.yaml (models:). It is then local:coder in the cloud model selector and clike/local-coder
in the Agent model menu of OpenCode (CLike gives OpenCode the catalog's local models: nothing to configure there).
The gateway runs in a container: it reaches this machine at host.containers.internal (Podman) or
host.docker.internal (Docker). sampling: what the makers of the default model recommend; change it with the model.
  - id: local:coder
    name: local-coder
    provider: openai_compatible
    base_url: http://host.containers.internal:$PORT/v1
    remote_name: $NAME
    local: true
    sampling: { temperature: 0.7, top_p: 0.8, top_k: 20, repetition_penalty: 1.05 }
    modality: chat
    capability: medium
    latency: medium
    cost: ultra-low
    pricing: { input_per_1k: 0.0, output_per_1k: 0.0 }
    privacy: high
    enabled: true
    context_window: $CTX
    max_output_tokens: 16384
    tags: [open-weight, local, coding]
EOF
}

case "${1:-}" in
  download) download ;;
  serve) serve ;;
  check) check ;;
  catalog) catalog_entry ;;
  *) sed -n '2,7p' "$0"; exit 2 ;;
esac
