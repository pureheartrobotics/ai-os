from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from .workspace import UserWorkspace


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def list_pending(ws: UserWorkspace) -> list[dict[str, Any]]:
    return [a for a in ws.load_approvals() if a.get("status") == "pending"]


def enqueue(
    ws: UserWorkspace,
    *,
    connector: str,
    action: str,
    payload: dict[str, Any],
    summary: str,
) -> dict[str, Any]:
    items = ws.load_approvals()
    item = {
        "id": f"appr_{uuid.uuid4().hex[:12]}",
        "connector": connector,
        "action": action,
        "payload": payload,
        "summary": summary,
        "status": "pending",
        "created_at": _now(),
        "resolved_at": None,
    }
    items.append(item)
    ws.save_approvals(items)
    return item


def resolve(
    ws: UserWorkspace, approval_id: str, *, allow: bool
) -> dict[str, Any]:
    items = ws.load_approvals()
    for item in items:
        if item.get("id") == approval_id:
            if item.get("status") != "pending":
                raise ValueError("approval already resolved")
            item["status"] = "allowed" if allow else "denied"
            item["resolved_at"] = _now()
            ws.save_approvals(items)
            return item
    raise KeyError(approval_id)
