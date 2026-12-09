from __future__ import annotations

import re
from datetime import datetime, timezone
from pathlib import Path

from ..workspace import UserWorkspace

_SAFE = re.compile(r"[^a-zA-Z0-9\u4e00-\u9fff_-]+")


def list_notes(ws: UserWorkspace) -> list[dict[str, str]]:
    ws.ensure()
    out: list[dict[str, str]] = []
    for path in sorted(ws.notes_dir.glob("*.md")):
        out.append(
            {
                "id": path.stem,
                "title": path.stem,
                "body": path.read_text(encoding="utf-8"),
            }
        )
    return out


def write_note(ws: UserWorkspace, *, title: str, body: str) -> Path:
    ws.ensure()
    stem = _SAFE.sub("-", title).strip("-")[:40] or "note"
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    path = ws.notes_dir / f"{stamp}-{stem}.md"
    path.write_text(f"# {title}\n\n{body}\n", encoding="utf-8")
    return path
