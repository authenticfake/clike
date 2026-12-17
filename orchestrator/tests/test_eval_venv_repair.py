"""A venv left half-made (a run cancelled while `python -m venv` installed pip) is made again. No LLM."""
import os
import sys
from pathlib import Path

import pytest

from eval_runner import EvalRunner


@pytest.mark.skipif(os.name == "nt", reason="POSIX venv layout")
def test_a_venv_without_pip_is_made_again(tmp_path: Path, monkeypatch):
    project = tmp_path / "proj"
    project.mkdir()
    (project / "requirements.txt").write_text("")
    monkeypatch.delenv("CLIKE_EVAL_ROOT", raising=False)
    monkeypatch.setenv("CLIKE_EVAL_BASE_DIR", str(tmp_path / "vol"))
    (tmp_path / "vol").mkdir()
    runner = EvalRunner(project)
    venv_dir = runner._venv_dir("REQ-001")
    # what a cancelled `python -m venv` leaves: python linked, no pip, no activate scripts
    (venv_dir / "bin").mkdir(parents=True)
    (venv_dir / "bin" / "python").symlink_to(sys.executable)
    assert not runner._venv_has_pip(venv_dir)

    _env, cases = runner._ensure_eval_venv(req_id="REQ-001", requirements_file="requirements.txt", env=dict(os.environ), cwd=project)

    names = {c.name: c.passed for c in cases}
    assert names.get("env::venv-create") is True, names
    assert names.get("env::pip-install") is True, [(c.name, c.stderr[-300:]) for c in cases]
    assert runner._venv_has_pip(venv_dir)
