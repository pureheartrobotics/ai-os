from __future__ import annotations

from typing import Any

import httpx

from .config import settings


class DeepSeekError(RuntimeError):
    pass


class DeepSeekClient:
    def __init__(self, api_key: str | None = None) -> None:
        self.api_key = (api_key if api_key is not None else settings.deepseek_api_key).strip()
        self.base = settings.deepseek_base
        if not self.api_key:
            raise DeepSeekError(
                "DEEPSEEK_API_KEY is not set. Export it before starting Charm."
            )

    def _headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }

    async def chat(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        thinking: bool = False,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "model": settings.model,
            "messages": messages,
            "stream": False,
            "safety_check": {"level": "high"},
        }
        if thinking:
            body["thinking"] = {"type": "enabled"}
        else:
            body["thinking"] = {"type": "disabled"}
        if tools:
            body["tools"] = tools

        async with httpx.AsyncClient(timeout=120.0) as client:
            r = await client.post(
                f"{self.base}/chat/completions",
                headers=self._headers(),
                json=body,
            )
            if r.status_code >= 400:
                raise DeepSeekError(f"chat {r.status_code}: {r.text[:800]}")
            return r.json()

    async def asr(self, audio: bytes, filename: str = "speech.wav") -> str:
        async with httpx.AsyncClient(timeout=120.0) as client:
            r = await client.post(
                f"{self.base}/v1/tools/asr",
                headers={"Authorization": f"Bearer {self.api_key}"},
                files={"file": (filename, audio, "application/octet-stream")},
            )
            if r.status_code >= 400:
                raise DeepSeekError(f"asr {r.status_code}: {r.text[:800]}")
            data = r.json()
            return str(data.get("text") or "").strip()

    async def tts(self, text: str, *, voice_id: str | None = None) -> bytes:
        payload = {
            "text": text,
            "voice_id": voice_id or settings.voice_id,
            "format": "wav",
            "filter_markdown": True,
        }
        async with httpx.AsyncClient(timeout=120.0) as client:
            r = await client.post(
                f"{self.base}/v1/tools/tts",
                headers=self._headers(),
                json=payload,
            )
            if r.status_code >= 400:
                raise DeepSeekError(f"tts {r.status_code}: {r.text[:800]}")
            return r.content


def assistant_text_from_chat(resp: dict[str, Any]) -> str:
    choices = resp.get("choices") or []
    if not choices:
        return ""
    msg = choices[0].get("message") or {}
    content = msg.get("content")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                parts.append(str(block.get("text") or ""))
            elif isinstance(block, str):
                parts.append(block)
        return "".join(parts).strip()
    return str(content or "").strip()


def tool_calls_from_chat(resp: dict[str, Any]) -> list[dict[str, Any]]:
    choices = resp.get("choices") or []
    if not choices:
        return []
    msg = choices[0].get("message") or {}
    return list(msg.get("tool_calls") or [])
