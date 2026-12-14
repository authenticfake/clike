#!/bin/sh
# uv in the CLike eval sandbox: the shared, content-addressed cache of the eval volume.
#
# KIT scripts written before CLike provided this cache point UV_CACHE_DIR at their per-run temp
# folder: a cold cache, every package downloaded and unpacked again by every REQ of every
# regression (lead-generation: 23 installs per eval, 16-62 s each). With the shared cache the
# same wheels, verified by hash and copied into a fresh venv (UV_LINK_MODE=copy), install in about
# a second. Only a cache inside the eval volume or /tmp is redirected; an explicit --cache-dir,
# --no-cache or UV_NO_CACHE is respected, and outside an eval (no CLIKE_EVAL_UV_CACHE_DIR) uv runs
# unchanged.
if [ -n "${CLIKE_EVAL_UV_CACHE_DIR:-}" ]; then
  case "${UV_CACHE_DIR:-}" in
    "" | "${CLIKE_EVAL_BASE_DIR:-/nonexistent}"/* | /tmp/*)
      UV_CACHE_DIR="$CLIKE_EVAL_UV_CACHE_DIR"
      export UV_CACHE_DIR
      ;;
  esac
fi
exec "${CLIKE_UV_BIN:-/usr/local/bin/uv-bin}" "$@"
