"""The eval sandbox's uv wrapper (docker/uv-shared-cache.sh): a per-run cache a KIT script asks for
is replaced by the shared cache of the eval volume; anything explicit is respected."""

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

WRAPPER = Path(__file__).resolve().parents[1] / "docker" / "uv-shared-cache.sh"


class UvSharedCacheTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        fake = Path(self.tmp.name) / "uv-bin"
        fake.write_text('#!/bin/sh\necho "cache=${UV_CACHE_DIR:-} args=$*"\n')
        fake.chmod(0o755)
        self.base = {"PATH": os.environ["PATH"], "CLIKE_UV_BIN": str(fake)}

    def uv(self, *args, **env):
        out = subprocess.run(["sh", str(WRAPPER), *args], env={**self.base, **env}, capture_output=True, text=True, check=True)
        return out.stdout.strip()

    def test_a_per_run_cache_in_the_eval_volume_or_tmp_becomes_the_shared_one(self):
        eval_env = {"CLIKE_EVAL_UV_CACHE_DIR": "/var/clike-eval/.cache/uv", "CLIKE_EVAL_BASE_DIR": "/var/clike-eval"}
        for per_run in ["/var/clike-eval/lg/REQ-026/regression/REQ-010/work/ci/local-eval-workspaces/lg-req010/uv-cache",
                        "/tmp/x/uv-cache", ""]:
            with self.subTest(per_run):
                self.assertEqual(self.uv("pip", "install", "-r", "r.txt", UV_CACHE_DIR=per_run, **eval_env),
                                 "cache=/var/clike-eval/.cache/uv args=pip install -r r.txt")

    def test_anything_else_is_unchanged(self):
        eval_env = {"CLIKE_EVAL_UV_CACHE_DIR": "/var/clike-eval/.cache/uv", "CLIKE_EVAL_BASE_DIR": "/var/clike-eval"}
        self.assertEqual(self.uv("sync", UV_CACHE_DIR="/opt/cache", **eval_env), "cache=/opt/cache args=sync")
        # outside an eval (the image's own build, the orchestrator): uv as it is
        self.assertEqual(self.uv("sync", UV_CACHE_DIR="/tmp/c"), "cache=/tmp/c args=sync")
        # explicit flags reach uv untouched (a --cache-dir or --no-cache wins over the variable)
        self.assertIn("args=pip install --no-cache x", self.uv("pip", "install", "--no-cache", "x", **eval_env))


if __name__ == "__main__":
    unittest.main()
