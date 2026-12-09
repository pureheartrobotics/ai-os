from __future__ import annotations

from pathlib import Path

import pytest

from charm_agent import approvals
from charm_agent.connectors import apply_allowed, dispatch_tool
from charm_agent.workspace import UserWorkspace


@pytest.fixture()
def ws(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> UserWorkspace:
    monkeypatch.setenv("CHARM_DATA_DIR", str(tmp_path))
    # Reload settings path via constructing workspace after env set
    from charm_agent import config

    config.settings.data_dir = tmp_path
    w = UserWorkspace("demo_user")
    w.ensure()
    return w


def test_workspace_isolation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CHARM_DATA_DIR", str(tmp_path))
    from charm_agent import config

    config.settings.data_dir = tmp_path
    a = UserWorkspace("alice")
    b = UserWorkspace("bob")
    a.ensure()
    b.ensure()
    a.write_memory("# Memory\n- alice secret\n")
    assert "alice secret" not in b.read_memory()
    assert a.root != b.root


@pytest.mark.asyncio
async def test_notes_require_approval(ws: UserWorkspace) -> None:
    result = await dispatch_tool(
        ws, "notes_write", {"title": "买菜", "body": "番茄鸡蛋"}
    )
    assert result["pending_approval"] is True
    pending = approvals.list_pending(ws)
    assert len(pending) == 1
    assert list(ws.notes_dir.glob("*.md")) == []

    item = approvals.resolve(ws, pending[0]["id"], allow=True)
    applied = apply_allowed(ws, item)
    assert applied["ok"] is True
    assert list(ws.notes_dir.glob("*.md"))


@pytest.mark.asyncio
async def test_deny_approval(ws: UserWorkspace) -> None:
    result = await dispatch_tool(
        ws, "reminders_add", {"text": "订四人桌", "when": "周五晚上"}
    )
    aid = result["approval_id"]
    approvals.resolve(ws, aid, allow=False)
    assert ws.load_reminders() == []
    assert approvals.list_pending(ws) == []


def test_bad_user_id() -> None:
    with pytest.raises(ValueError):
        UserWorkspace("../etc")
