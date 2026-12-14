# A local open-weight model for CLike on Windows, outside the compose stack (same as local-model.sh).
#
#   scripts/local-model.ps1 download   # fetch the GGUF model into the Hugging Face cache (never into the repository)
#   scripts/local-model.ps1 serve      # serve it on 127.0.0.1:$Port with the OpenAI chat API (foreground)
#   scripts/local-model.ps1 check      # is the server up? one short completion, with its time
#   scripts/local-model.ps1 opencode   # the provider block for the local agent's opencode.json
#   scripts/local-model.ps1 catalog    # the entry for configs/models.yaml (cloud execution through the gateway)
#
# Engine: llama.cpp's llama-server with a GGUF model (winget install llama.cpp, or the release binaries;
# CUDA or Vulkan builds use the GPU with -ngl 99 in $env:LLAMA_ARGS). Downloads need uv (uvx).
# Env: PORT (8100; 8000 and 8080 are the CLike services), CTX (65536),
# GGUF_MODEL (unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF:Q4_K_M, ~18 GB), LLAMA_ARGS.
param([Parameter(Position = 0)][ValidateSet('download', 'serve', 'check', 'opencode', 'catalog')][string]$Action = 'check')
$ErrorActionPreference = 'Stop'
$Port = if ($env:PORT) { $env:PORT } else { '8100' }
$Ctx = if ($env:CTX) { $env:CTX } else { '65536' }
$Gguf = if ($env:GGUF_MODEL) { $env:GGUF_MODEL } else { 'unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF:Q4_K_M' }
$Name = 'default_model'

function Need($cmd, $hint) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) { throw "missing: $cmd - $hint" }
}

switch ($Action) {
  'download' {
    Need 'uvx' 'install uv first: https://docs.astral.sh/uv/'
    $repo, $quant = $Gguf.Split(':')
    uvx --from huggingface_hub hf download $repo --include "*$quant*.gguf"
  }
  'serve' {
    Need 'llama-server' 'install llama.cpp (winget install llama.cpp, or the release binaries)'
    Write-Host "serving $Gguf on http://127.0.0.1:$Port/v1 as $Name (Ctrl-C stops it)"
    $extra = if ($env:LLAMA_ARGS) { $env:LLAMA_ARGS.Split(' ') } else { @() }
    & llama-server -hf $Gguf --host 127.0.0.1 --port $Port --alias $Name -c $Ctx --jinja @extra
  }
  'check' {
    $body = @{ model = $Name; max_tokens = 20; messages = @(@{ role = 'user'; content = 'Reply with the single word: ready' }) } | ConvertTo-Json -Depth 4
    $t = Measure-Command { $out = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/v1/chat/completions" -ContentType 'application/json' -Body $body }
    $out.choices[0].message.content
    "answered in $([int]$t.TotalSeconds) s"
  }
  'opencode' {
@"
Add to %USERPROFILE%\.config\opencode\opencode.json (merge with what is there), then set clike.opencode.model = local/$Name:
{
  "`$schema": "https://opencode.ai/config.json",
  "provider": {
    "local": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Local model",
      "options": { "baseURL": "http://127.0.0.1:$Port/v1" },
      "models": { "$Name": { "name": "local coder", "limit": { "context": $Ctx, "output": 16384 } } }
    }
  }
}
"@
  }
  'catalog' {
@"
Add to configs/models.yaml (models:), then choose local:coder as the cloud model. The gateway runs in a
container: it reaches this machine at host.containers.internal (Podman) or host.docker.internal (Docker).
  - id: local:coder
    name: local-coder
    provider: openai_compatible
    base_url: http://host.containers.internal:$Port/v1
    remote_name: $Name
    local: true
    modality: chat
    capability: medium
    latency: medium
    cost: ultra-low
    pricing: { input_per_1k: 0.0, output_per_1k: 0.0 }
    privacy: high
    enabled: true
    context_window: $Ctx
    max_output_tokens: 16384
    tags: [open-weight, local, coding]
"@
  }
}
