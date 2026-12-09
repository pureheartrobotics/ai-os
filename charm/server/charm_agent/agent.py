from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any

from .config import settings
from .connectors import CONNECTOR_TOOLS, dispatch_tool
from .deepseek import (
    DeepSeekClient,
    assistant_text_from_chat,
    tool_calls_from_chat,
)
from .workspace import UserWorkspace

SYSTEM_TEMPLATE = """你是 Charm，用户的随身个人助手。模型后端是 DeepSeek。
用简洁、口语化的中文回复，适合语音播报（短句，少用 markdown）。

当前时间（UTC）：{now}

## 用户档案
{profile}

## 长期记忆
{memory}

## 工具规则
- 读写笔记、提醒、长期记忆请调用提供的 function tools。
- 会改动用户数据的操作会进入审批队列；告诉用户「需要你确认一下」。
- 不要假装已经完成尚未批准的写入。
"""


def build_system(ws: UserWorkspace) -> str:
    return SYSTEM_TEMPLATE.format(
        now=datetime.now(timezone.utc).isoformat(),
        profile=ws.read_profile(),
        memory=ws.read_memory(),
    )


def deepseek_server_tools() -> list[dict[str, Any]]:
    if not settings.enable_web_tools:
        return []
    return [
        {"type": "deepseek_web_search"},
        {"type": "deepseek_read_url"},
    ]


async def run_text_turn(
    ws: UserWorkspace,
    user_text: str,
    *,
    client: DeepSeekClient | None = None,
    history: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    ws.ensure()
    ds = client or DeepSeekClient()
    messages: list[dict[str, Any]] = [
        {"role": "system", "content": build_system(ws)},
    ]
    if history:
        messages.extend(history)
    messages.append({"role": "user", "content": user_text})

    tools = deepseek_server_tools() + CONNECTOR_TOOLS
    pending_approvals: list[str] = []
    tool_trace: list[dict[str, Any]] = []

    # Up to a few tool rounds for local connectors.
    for _ in range(4):
        resp = await ds.chat(messages, tools=tools, thinking=False)
        calls = tool_calls_from_chat(resp)
        text = assistant_text_from_chat(resp)

        if not calls:
            ws.append_session(
                {
                    "ts": datetime.now(timezone.utc).isoformat(),
                    "user": user_text,
                    "assistant": text,
                    "approvals": pending_approvals,
                    "tools": tool_trace,
                }
            )
            return {
                "reply": text,
                "pending_approvals": pending_approvals,
                "tool_trace": tool_trace,
            }

        assistant_msg = (resp.get("choices") or [{}])[0].get("message") or {
            "role": "assistant",
            "content": text,
            "tool_calls": calls,
        }
        messages.append(assistant_msg)

        for call in calls:
            fn = call.get("function") or {}
            name = fn.get("name") or ""
            # DeepSeek server tools are executed server-side; only handle our functions.
            if name.startswith("deepseek_"):
                continue
            result = await dispatch_tool(ws, name, fn.get("arguments"))
            tool_trace.append({"name": name, "result": result})
            if result.get("pending_approval") and result.get("approval_id"):
                pending_approvals.append(str(result["approval_id"]))
            messages.append(
                {
                    "role": "tool",
                    "tool_call_id": call.get("id"),
                    "content": json.dumps(result, ensure_ascii=False),
                }
            )

    # Fallback if tool loop exhausted
    final = "我这边工具调用有点绕，你再说一次想做什么？"
    ws.append_session(
        {
            "ts": datetime.now(timezone.utc).isoformat(),
            "user": user_text,
            "assistant": final,
            "approvals": pending_approvals,
            "tools": tool_trace,
        }
    )
    return {
        "reply": final,
        "pending_approvals": pending_approvals,
        "tool_trace": tool_trace,
    }
