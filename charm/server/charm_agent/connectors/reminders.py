from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from ..workspace import UserWorkspace


def list_reminders(ws: UserWorkspace) -> list[dict[str, Any]]:
    return ws.load_reminders()


def add_reminder(ws: UserWorkspace, *, text: str, when: str = "") -> dict[str, Any]:
    items = ws.load_reminders()
    item = {
        "id": f"rem_{uuid.uuid4().hex[:10]}",
        "text": text,
        "when": when,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "done": False,
    }
    items.append(item)
    ws.save_reminders(items)
    return item
