# A local open-weight model

A model that runs on your machine: the project's sources never leave it, and a run costs no tokens. CLike
uses it in either execution:

- **Cloud execution** (through the gateway): the model is an entry of the catalog
  (`configs/models.yaml`, provider kind `openai_compatible`, `local: true`), chosen like any cloud model. It
  writes every Harper phase's files; CLike validates and writes them, then eval and gate as always.
- **Agent execution**: the third local agent (`opencode`) runs in the workspace with that model: it reads
  the files, runs the checks and corrects itself, under the same write guard, locked tests, eval and gate as
  the other agents ([local agents](local-agents.md#the-third-local-agent-opencode)).

The model is **not** part of the compose stack and **never** in the repository: it lives in your user's
model cache (`~/.cache/huggingface/`), and its server is started by hand when you need it.

## Download and serve

`scripts/local-model.sh` (macOS, Linux) and `scripts/local-model.ps1` (Windows) do everything:

```bash
scripts/local-model.sh download   # once: fetch the model into your user's model cache
scripts/local-model.sh serve      # serve it on 127.0.0.1:8100 (foreground; Ctrl-C stops it)
scripts/local-model.sh check      # from another terminal: one short answer, with its time
```

The engine follows the machine:

| Machine | Engine | Needs |
|---|---|---|
| Mac with Apple silicon | an MLX server (`mlx-lm`) | `uv` — the script installs `mlx-lm` with `uv tool install` |
| Intel Mac, Linux | `llama-server` with a GGUF model | `llama.cpp` (`brew install llama.cpp`, a package or the release binaries), `uv` for the download |
| Windows | `llama-server` with a GGUF model | `llama.cpp` (`winget install llama.cpp` or the release binaries), `uv` |

On Linux and Windows with a discrete GPU, `LLAMA_ARGS="-ngl 99"` puts the model on it (a GPU build of
`llama-server`).

The scripts default to a 30-billion-parameter mixture-of-experts coding model at 4 bit: about 17–18 GB of
disk, and a machine with 48 GB of memory or more (only a small part of the model is active per token, so it
answers fast). A smaller machine: set `MLX_MODEL` / `GGUF_MODEL` to a smaller model of the same family; as
a rule a 4-bit model takes its parameter count in billions × 0.6 GB, plus room for the context (`CTX`,
65536 by default). `PORT` changes the port (8100 by default; 8000 and 8080 are the CLike services).
On Apple silicon the server keeps at most two past prompts' caches in memory, 4 GB in all (`PROMPT_CACHE`,
`PROMPT_CACHE_GB`): its default of ten grew to several GB during a chat, until the GPU ran out of memory.
When memory is tight (the machine swaps, every answer takes minutes), restart the server with smaller
caches: `PROMPT_CACHE=1 PROMPT_CACHE_GB=2 scripts/local-model.sh serve`.

On Apple silicon the MLX server runs on the next port (8101) behind a small proxy on 8100
(`scripts/local_model_proxy.py`, standard library only): after a sentence of its own the model sometimes
writes a tool call without its opening `<tool_call>` tag, and the server then returned it as text — the agent
never ran it and the phase wrote nothing. The proxy turns such text into a real tool call; a request without
tools passes through unchanged.

The model is always served under the name `default_model`, so the configuration below is the same on every
machine and with either engine.

## Use it in CLike

`scripts/local-model.sh catalog` prints the catalog entry: add it to `configs/models.yaml`. That one entry
serves both executions.

- **Cloud execution.** Choose `local:coder` in the cloud model selector. The gateway runs in a container and
  reaches your machine at `host.containers.internal` (Podman) or `host.docker.internal` (Docker). With
  `routing.never_send_source_to_cloud` in the catalog, only local models are called; a cloud model is refused
  (`409 source_stays_local`) and nothing is sent.
- **Agent execution.** Choose **OpenCode** in the Agent selector of the Cockpit (or `/agent-default opencode`),
  then `clike/local-coder` in the Agent model menu. CLike gives OpenCode the catalog's local models each time it
  starts it, so there is nothing to write in OpenCode's own configuration, and the model runs with the same
  sampling and limits as in the cloud execution.

The entry's `sampling` sets the values the model's makers recommend. Many open-weight models repeat themselves at
the low temperatures CLike asks for, until the output limit runs out; with `sampling`, the model's own values
replace the phase's temperature, in both executions.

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
| `Insufficient Memory` in the server's output, answers stop | the GPU ran out of memory: stop the server (Ctrl-C) and start it again; keep `PROMPT_CACHE` low, close other heavy programs |
| the answer mixes languages (an Italian sentence goes on in English) | the default model is made for code and writes other languages less well; CLike asks every model to reply in the language of your latest message and names it, which a general-purpose model follows |
| out of memory, the machine swaps | the model's memory grows with the prompt: a long phase (a plan, a KIT) can take 10 GB or more on top of the model. Stop the server when you do not use it, close other heavy programs, or set a smaller `CTX` (e.g. `CTX=32768`) or a smaller model |
| a phase stops at the output limit, the text repeats | add the model's recommended `sampling` to its catalog entry (see above) |
| the Agent model menu says OpenCode is not installed | install it (`npm i -g opencode-ai`) or set `clike.opencode.command` to its path |
| `clike/local-coder` is not in the Agent model menu | the entry must be `enabled: true` and `local: true`, with a `base_url` your machine reaches (a compose service name is reachable only inside the containers) |
| `LOCAL_AGENT_MODEL_INVALID` | the model is not one OpenCode lists: choose it in the Agent model menu (`/agent-model list` shows them) |
| free the disk | the model is in your user's model cache: `~/.cache/huggingface/hub/` (delete its folder there) |
