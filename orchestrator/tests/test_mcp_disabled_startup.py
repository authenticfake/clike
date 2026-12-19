"""CLIKE_MCP_SERVER_ENABLED=false: the orchestrator starts without the MCP server (it raised at startup)."""

import importlib
import os
import sys
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def test_the_orchestrator_starts_with_the_mcp_server_off():
    from starlette.testclient import TestClient

    with patch.dict(os.environ, {"CLIKE_API_TOKEN": "m" * 48, "CLIKE_MCP_SERVER_ENABLED": "false"}):
        import app as app_module

        app_module = importlib.reload(app_module)
        try:
            with TestClient(app_module.app, base_url="http://127.0.0.1:8080") as client:  # runs the lifespan
                assert client.get("/health").status_code == 200
                assert not any(getattr(r, "path", "") == "/mcp" for r in app_module.app.routes)
        finally:
            os.environ["CLIKE_MCP_SERVER_ENABLED"] = "true"
            importlib.reload(app_module)
