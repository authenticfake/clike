#!/usr/bin/env bash
# A local open-weight model for CLike, outside the compose stack, on this machine (macOS, Linux).
#
#   scripts/local-model.sh download   # fetch the model into the Hugging Face cache (never into the repository)
#   scripts/local-model.sh serve      # serve it on 127.0.0.1:${PORT} with the OpenAI chat API (foreground)
#   scripts/local-model.sh check      # is the server up? one short completion, with its time
#   scripts/local-model.sh opencode   # the provider block for the local agent's opencode.json
#   scripts/local-model.sh catalog    # the entry for configs/models.yaml (cloud execution through the gateway)
#
# The engine follows the machine: on Apple silicon an MLX server (mlx-lm, installed with `uv tool`), elsewhere
# llama.cpp's llama-server with a GGUF model (install it first: `brew install llama.cpp` on an Intel Mac,
# your distribution's package or the release binaries on Linux). Windows: scripts/local-model.ps1.
#
# Env: PORT (8100; 8000 and 8080 are the CLike services), CTX (context tokens, 65536),
# MLX_MODEL (mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit, ~17 GB, 48 GB of memory or more),
# GGUF_MODEL (unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF:Q4_K_M, ~18 GB), LLAMA_ARGS (extra llama-server flags,
# e.g. "-ngl 99" to offload to a GPU). A smaller machine: pick a smaller model of the same family.
# The model is always served under the name `default_model`, so CLike's configuration is the same everywhere.
set -euo pipefail

PORT="${PORT:-8100}"
CTX="${CTX:-65536}"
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
    echo "serving $MLX_MODEL on http://127.0.0.1:$PORT/v1 as $NAME (Ctrl-C stops it)"
    exec mlx_lm.server --model "$MLX_MODEL" --host 127.0.0.1 --port "$PORT"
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

opencode_block() {
  cat <<EOF
Add to ~/.config/opencode/opencode.json (merge with what is there), then set clike.opencode.model = local/$NAME:
{
  "\$schema": "https://opencode.ai/config.json",
  "provider": {
    "local": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Local model",
      "options": { "baseURL": "http://127.0.0.1:$PORT/v1" },
      "models": { "$NAME": { "name": "local coder", "limit": { "context": $CTX, "output": 16384 } } }
    }
  }
}
EOF
}

catalog_entry() {
  cat <<EOF
Add to configs/models.yaml (models:), then choose local:coder as the cloud model. The gateway runs in a
container: it reaches this machine at host.containers.internal (Podman) or host.docker.internal (Docker).
  - id: local:coder
    name: local-coder
    provider: openai_compatible
    base_url: http://host.containers.internal:$PORT/v1
    remote_name: $NAME
    local: true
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
  opencode) opencode_block ;;
  catalog) catalog_entry ;;
  *) sed -n '2,8p' "$0"; exit 2 ;;
esac
