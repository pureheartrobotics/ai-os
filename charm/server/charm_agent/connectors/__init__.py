from __future__ import annotations

import json
from typing import Any

from .. import approvals
from ..workspace import UserWorkspace
from . import notes, reminders

CONNECTOR_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "notes_write",
            "description": "Save a short note for the user. Requires approval before writing.",
            "parameters": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "body": {"type": "string"},
                },
                "required": ["title", "body"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "notes_list",
            "description": "List the user's saved notes.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "reminders_add",
            "description": "Add a reminder. Requires approval before saving.",
            "parameters": {
                "type": "object",
                "properties": {
                    "text": {"type": "string"},
                    "when": {
                        "type": "string",
                        "description": "Human-readable time, e.g. 周五晚上",
                    },
                },
                "required": ["text"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "reminders_list",
            "description": "List pending reminders.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "memory_append",
            "description": "Append a lasting fact to the user's memory.md. Requires approval.",
            "parameters": {
                "type": "object",
                "properties": {"line": {"type": "string"}},
                "required": ["line"],
            },
        },
    },
]


def _args(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        return json.loads(raw or "{}")
    return {}


async def dispatch_tool(
    ws: UserWorkspace, name: str, arguments: Any
) -> dict[str, Any]:
    args = _args(arguments)

    if name == "notes_list":
        return {"ok": True, "notes": notes.list_notes(ws)}

    if name == "reminders_list":
        return {"ok": True, "reminders": reminders.list_reminders(ws)}

    if name == "notes_write":
        item = approvals.enqueue(
            ws,
            connector="notes",
            action="write",
            payload=args,
            summary=f"写笔记：{args.get('title', '')}",
        )
        return {
            "ok": True,
            "pending_approval": True,
            "approval_id": item["id"],
            "message": "已创建审批，确认后才会写入笔记。",
        }

    if name == "reminders_add":
        item = approvals.enqueue(
            ws,
            connector="reminders",
            action="add",
            payload=args,
            summary=f"提醒：{args.get('text', '')} ({args.get('when', '未指定时间')})",
        )
        return {
            "ok": True,
            "pending_approval": True,
            "approval_id": item["id"],
            "message": "已创建审批，确认后才会保存提醒。",
        }

    if name == "memory_append":
        item = approvals.enqueue(
            ws,
            connector="memory",
            action="append",
            payload=args,
            summary=f"写入记忆：{args.get('line', '')}",
        )
        return {
            "ok": True,
            "pending_approval": True,
            "approval_id": item["id"],
            "message": "已创建审批，确认后才会写入长期记忆。",
        }

    return {"ok": False, "error": f"unknown tool: {name}"}


def apply_allowed(ws: UserWorkspace, approval: dict[str, Any]) -> dict[str, Any]:
    connector = approval.get("connector")
    action = approval.get("action")
    payload = approval.get("payload") or {}

    if connector == "notes" and action == "write":
        path = notes.write_note(
            ws, title=str(payload.get("title") or "untitled"), body=str(payload.get("body") or "")
        )
        return {"ok": True, "path": str(path)}

    if connector == "reminders" and action == "add":
        item = reminders.add_reminder(
            ws, text=str(payload.get("text") or ""), when=str(payload.get("when") or "")
        )
        return {"ok": True, "reminder": item}

    if connector == "memory" and action == "append":
        line = str(payload.get("line") or "").strip()
        if line:
            current = ws.read_memory().rstrip() + "\n- " + line + "\n"
            ws.write_memory(current)
        return {"ok": True}

    return {"ok": False, "error": "no handler for approval"}
