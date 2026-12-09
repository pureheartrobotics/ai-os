from __future__ import annotations

import json
import re
from pathlib import Path

from .config import settings

_SAFE_USER = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")

DEFAULT_PROFILE = """# Profile

- Preferred language: zh-CN
- Timezone: Asia/Shanghai
- Agent name: Charm
"""

DEFAULT_MEMORY = """# Memory

（Agent 会把你交代过的长期事项记在这里。）
"""


def require_user_id(user_id: str) -> str:
    if not _SAFE_USER.match(user_id):
        raise ValueError("user_id must match [a-zA-Z0-9_-]{1,64}")
    return user_id


class UserWorkspace:
    def __init__(self, user_id: str) -> None:
        self.user_id = require_user_id(user_id)
        self.root = settings.data_dir / "users" / self.user_id
        self.notes_dir = self.root / "notes"
        self.profile_path = self.root / "profile.md"
        self.memory_path = self.root / "memory.md"
        self.sessions_path = self.root / "sessions.jsonl"
        self.approvals_path = self.root / "approvals.json"
        self.reminders_path = self.root / "reminders.json"

    def ensure(self) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        self.notes_dir.mkdir(exist_ok=True)
        if not self.profile_path.exists():
            self.profile_path.write_text(DEFAULT_PROFILE, encoding="utf-8")
        if not self.memory_path.exists():
            self.memory_path.write_text(DEFAULT_MEMORY, encoding="utf-8")
        if not self.approvals_path.exists():
            self.approvals_path.write_text("[]", encoding="utf-8")
        if not self.reminders_path.exists():
            self.reminders_path.write_text("[]", encoding="utf-8")

    def read_profile(self) -> str:
        self.ensure()
        return self.profile_path.read_text(encoding="utf-8")

    def read_memory(self) -> str:
        self.ensure()
        return self.memory_path.read_text(encoding="utf-8")

    def write_memory(self, text: str) -> None:
        self.ensure()
        self.memory_path.write_text(text, encoding="utf-8")

    def append_session(self, record: dict) -> None:
        self.ensure()
        with self.sessions_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")

    def load_approvals(self) -> list[dict]:
        self.ensure()
        return json.loads(self.approvals_path.read_text(encoding="utf-8"))

    def save_approvals(self, items: list[dict]) -> None:
        self.ensure()
        self.approvals_path.write_text(
            json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8"
        )

    def load_reminders(self) -> list[dict]:
        self.ensure()
        return json.loads(self.reminders_path.read_text(encoding="utf-8"))

    def save_reminders(self, items: list[dict]) -> None:
        self.ensure()
        self.reminders_path.write_text(
            json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8"
        )
