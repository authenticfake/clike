# A local open-weight model

A model that runs on your machine: the project's sources never leave it, and a run costs no tokens. CLike
uses it in either execution:

- **Cloud execution** (through the gateway): the model is an entry of the catalog
  (`configs/models.yaml`, provider kind `openai_compatible`, `local: true`), chosen like any cloud model. It
  writes every Harper phase's files; CLike validates and writes them, then eval and gate as always.
- **Agent execution**: the third local agent (`opencode`) runs in the workspace with that model: it reads
  the files, runs the checks and corrects itself, under the same write guard, locked tests, eval and gate as
  the other agents ([local agents](local-agents.md#the-third-local-agent-opencode)).

The model is **not** part of the compose stack and **never** in the repository: it lives in the Hugging Face
cache of your user (`~/.cache/huggingface/`), and its server is started by hand when you need it.

## Download and serve

`scripts/local-model.sh` (macOS, Linux) and `scripts/local-model.ps1` (Windows) do everything:

```bash
scripts/local-model.sh download   # once: fetch the model into the Hugging Face cache
scripts/local-model.sh serve      # serve it on 127.0.0.1:8100 (foreground; Ctrl-C stops it)
scripts/local-model.sh check      # from another terminal: one short answer, with its time
```

The engine follows the machine:

| Machine | Engine | Needs |
|---|---|---|
| Mac with Apple silicon | an MLX server (`mlx-lm`) | `uv` — the script installs `mlx-lm` with `uv tool install` |
| Intel Mac, Linux | `llama-server` with a GGUF model | `llama.cpp` (`brew install llama.cpp`, a package or the release binaries), `uv` for the download |
| Windows | `llama-server` with a GGUF model | `llama.cpp` (`winget install llama.cpp` or the release binaries), `uv` |

On Linux and Windows with an NVIDIA or AMD GPU, `LLAMA_ARGS="-ngl 99"` puts the model on the GPU (a CUDA or
Vulkan build of `llama-server`).

The scripts default to a 30-billion-parameter mixture-of-experts coding model at 4 bit: about 17 GB of
disk, and a machine with 48 GB of memory or more (only a small part of the model is active per token, so it
answers fast). A smaller machine: set `MLX_MODEL` / `GGUF_MODEL` to a smaller model of the same family; as
a rule a 4-bit model takes its parameter count in billions × 0.6 GB, plus room for the context (`CTX`,
65536 by default). `PORT` changes the port (8100 by default; 8000 and 8080 are the CLike services).

The model is always served under the name `default_model`, so the configuration below is the same on every
machine and with either engine.

## Use it in CLike

**Cloud execution.** `scripts/local-model.sh catalog` prints the catalog entry: add it to
`configs/models.yaml` and choose `local:coder` as the cloud model. The gateway runs in a container and
reaches your machine at `host.containers.internal` (Podman) or `host.docker.internal` (Docker). With
`routing.never_send_source_to_cloud` in the catalog, this is the only kind of model CLike calls.

**Agent execution.** `scripts/local-model.sh opencode` prints the provider block for the agent's own
configuration (`~/.config/opencode/opencode.json`; on Windows `%USERPROFILE%\.config\opencode\opencode.json`).
Then set `clike.opencode.model` to `local/default_model` (or `/agent-model opencode local/default_model`) and
choose the agent with `/agent-default opencode`.

## What to expect

A local model is slower and less capable than the frontier models: it is the way to keep the sources on the
machine and the cost at zero, not a replacement for every task. The eval and the gate judge its work exactly as
any other model's: a KIT that does not deliver its acceptance criteria is not promoted, and the repair loop
goes on as usual. Measure it on your projects with the Harper benchmark (`benchmark/README.md`, `--models` for
the cloud execution, `--runner agent --executor opencode` for the agent).

## Troubleshooting

| Symptom | Fix |
|---|---|
| `scripts/local-model.sh check`: no server | start `serve` first; another program on the port → `PORT=8101` for both |
| the gateway cannot reach the model (connection refused) | the server must be up before the call; with Docker use `host.docker.internal` in the catalog entry |
| very slow first answer | the first request loads the model into memory (tens of seconds); the following ones are fast |
| out of memory | a smaller model (`MLX_MODEL` / `GGUF_MODEL`) or a smaller `CTX` |
| `LOCAL_AGENT_MODEL_INVALID` | `clike.opencode.model` must be `provider/model`, e.g. `local/default_model` |
