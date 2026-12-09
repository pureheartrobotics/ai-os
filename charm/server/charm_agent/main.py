from __future__ import annotations

import base64
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Header, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import approvals
from .agent import run_text_turn
from .config import settings
from .connectors import apply_allowed
from .deepseek import DeepSeekClient, DeepSeekError
from .workspace import UserWorkspace, require_user_id

WEB_DIR = Path(__file__).resolve().parents[2] / "web"

app = FastAPI(
    title="Charm Cloud Agent",
    version="0.1.0",
    description="Muse Charm–style personal agent runtime powered by DeepSeek (minimal).",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _auth(authorization: str | None) -> None:
    if not settings.local_token:
        return
    expected = f"Bearer {settings.local_token}"
    if authorization != expected:
        raise HTTPException(status_code=401, detail="unauthorized")


def _ws(user_id: str) -> UserWorkspace:
    try:
        ws = UserWorkspace(user_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    ws.ensure()
    return ws


@app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "ok": True,
        "model": settings.model,
        "web_tools": settings.enable_web_tools,
        "has_api_key": bool(settings.deepseek_api_key),
    }


class ChatRequest(BaseModel):
    text: str = Field(..., min_length=1)
    speak: bool = False


class MemoryPut(BaseModel):
    memory: str


class ApprovalDecision(BaseModel):
    allow: bool


@app.post("/v1/users/{user_id}/chat")
async def chat(
    user_id: str,
    body: ChatRequest,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    _auth(authorization)
    ws = _ws(user_id)
    try:
        result = await run_text_turn(ws, body.text.strip())
    except DeepSeekError as e:
        raise HTTPException(status_code=502, detail=str(e)) from e

    out: dict[str, Any] = {
        "user_id": user_id,
        "reply": result["reply"],
        "pending_approvals": result["pending_approvals"],
        "tool_trace": result["tool_trace"],
    }
    if body.speak and result["reply"]:
        try:
            audio = await DeepSeekClient().tts(result["reply"])
            out["audio_wav_base64"] = base64.b64encode(audio).decode("ascii")
        except DeepSeekError as e:
            out["tts_error"] = str(e)
    return out


@app.post("/v1/users/{user_id}/voice")
async def voice(
    user_id: str,
    file: UploadFile = File(...),
    speak: bool = Query(True),
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    _auth(authorization)
    ws = _ws(user_id)
    audio = await file.read()
    if not audio:
        raise HTTPException(status_code=400, detail="empty audio")
    try:
        ds = DeepSeekClient()
        transcript = await ds.asr(audio, filename=file.filename or "speech.wav")
        if not transcript:
            raise HTTPException(status_code=400, detail="empty transcript")
        result = await run_text_turn(ws, transcript, client=ds)
        out: dict[str, Any] = {
            "user_id": user_id,
            "transcript": transcript,
            "reply": result["reply"],
            "pending_approvals": result["pending_approvals"],
            "tool_trace": result["tool_trace"],
        }
        if speak and result["reply"]:
            wav = await ds.tts(result["reply"])
            out["audio_wav_base64"] = base64.b64encode(wav).decode("ascii")
        return JSONResponse(out)
    except DeepSeekError as e:
        raise HTTPException(status_code=502, detail=str(e)) from e


@app.get("/v1/users/{user_id}/memory")
async def get_memory(
    user_id: str, authorization: str | None = Header(default=None)
) -> dict[str, str]:
    _auth(authorization)
    ws = _ws(user_id)
    return {"profile": ws.read_profile(), "memory": ws.read_memory()}


@app.put("/v1/users/{user_id}/memory")
async def put_memory(
    user_id: str,
    body: MemoryPut,
    authorization: str | None = Header(default=None),
) -> dict[str, str]:
    _auth(authorization)
    ws = _ws(user_id)
    ws.write_memory(body.memory)
    return {"status": "ok"}


@app.get("/v1/users/{user_id}/approvals")
async def get_approvals(
    user_id: str, authorization: str | None = Header(default=None)
) -> dict[str, Any]:
    _auth(authorization)
    ws = _ws(user_id)
    return {"pending": approvals.list_pending(ws)}


@app.post("/v1/users/{user_id}/approvals/{approval_id}")
async def decide_approval(
    user_id: str,
    approval_id: str,
    body: ApprovalDecision,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    _auth(authorization)
    ws = _ws(user_id)
    try:
        item = approvals.resolve(ws, approval_id, allow=body.allow)
    except KeyError as e:
        raise HTTPException(status_code=404, detail="approval not found") from e
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e)) from e

    applied = None
    if body.allow:
        applied = apply_allowed(ws, item)
    return {"approval": item, "applied": applied}


@app.get("/v1/users/{user_id}/tts")
async def tts_get(
    user_id: str,
    text: str,
    authorization: str | None = Header(default=None),
) -> Response:
    _auth(authorization)
    require_user_id(user_id)
    try:
        audio = await DeepSeekClient().tts(text)
    except DeepSeekError as e:
        raise HTTPException(status_code=502, detail=str(e)) from e
    return Response(content=audio, media_type="audio/wav")


# Mobile web shell (假 Charm). Mount last so /v1 and /docs stay on the API.
if WEB_DIR.is_dir():
    app.mount("/", StaticFiles(directory=str(WEB_DIR), html=True), name="web")
