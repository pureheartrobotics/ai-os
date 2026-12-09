#!/usr/bin/env python3
"""Text-only smoke against a running Charm server (no audio required)."""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request

BASE = os.environ.get("CHARM_BASE", "http://127.0.0.1:8787").rstrip("/")
USER = os.environ.get("CHARM_USER", "demo")


def call(method: str, path: str, body: dict | None = None) -> dict:
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        f"{BASE}{path}",
        data=data,
        method=method,
        headers={"Content-Type": "application/json"} if body is not None else {},
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.URLError as e:
        print(f"无法连接 {BASE}: {e}", file=sys.stderr)
        print("先启动: cd charm/server && uvicorn charm_agent.main:app --port 8787", file=sys.stderr)
        sys.exit(1)


def main() -> None:
    health = call("GET", "/health")
    print("health:", health)
    if not health.get("has_api_key"):
        print("警告: 服务端未设置 DEEPSEEK_API_KEY，chat 会失败。", file=sys.stderr)

    chat = call(
        "POST",
        f"/v1/users/{USER}/chat",
        {
            "text": "帮我记一条提醒：周五晚上订四人桌。先走审批流程即可。",
            "speak": False,
        },
    )
    print("reply:", chat.get("reply"))
    print("pending:", chat.get("pending_approvals"))

    pending = call("GET", f"/v1/users/{USER}/approvals").get("pending") or []
    if pending:
        aid = pending[0]["id"]
        decided = call(
            "POST",
            f"/v1/users/{USER}/approvals/{aid}",
            {"allow": True},
        )
        print("approved:", decided.get("applied"))

    mem = call("GET", f"/v1/users/{USER}/memory")
    print("memory preview:\n", (mem.get("memory") or "")[:400])


if __name__ == "__main__":
    main()
