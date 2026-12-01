"""Loopback-only ASGI service. The two Nginx listeners expose disjoint routes."""

import asyncio
import json
import logging
import os
import re
import sqlite3
from contextlib import asynccontextmanager, suppress
from pathlib import Path

from fastapi import (
    APIRouter,
    FastAPI,
    HTTPException,
    Query,
    Request,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.responses import JSONResponse

from . import ingest, kanban
from .extract import extract_once
from .store import Conflict, Gone, Missing, Store, clean, slug

LOG = logging.getLogger(__name__)


def runtime_transcribe(path):
    from parakeet_runtime.client import transcribe

    return transcribe(path)


def public_origin():
    return os.getenv("KANBAN_PUBLIC_ORIGIN", "https://kanban.greis.dev.br").rstrip("/")


def recover_cards(store):
    for row in store.inbox("accepting"):
        try:
            store.accept(row["id"], kanban.create_card)
        except Exception as exc:
            LOG.warning("Aceite pendente para nova tentativa (%s)", type(exc).__name__)


async def maintenance(store, extract):
    while True:
        try:
            if extract:
                if os.getenv("OPENAI_API_KEY") and await asyncio.to_thread(extract_once, store):
                    continue
            else:
                await asyncio.to_thread(recover_cards, store)
        except Exception as exc:
            LOG.warning("Manutenção de reuniões adiada (%s)", type(exc).__name__)
        await asyncio.sleep(2 if extract else 15)


async def event_stream(ws, read_events, since):
    if ws.headers.get("origin") != public_origin():
        await ws.close(code=1008)
        return
    await ws.accept()
    try:
        while True:
            batch = await asyncio.to_thread(read_events, since)
            for event in batch:
                await ws.send_json(event)
                since = event["id"]
            try:
                message = await asyncio.wait_for(ws.receive(), timeout=0.05 if batch else 1.0)
                if message["type"] == "websocket.disconnect":
                    return
            except TimeoutError:
                pass
    except WebSocketDisconnect:
        return
    except (ValueError, Missing):
        await ws.close(code=1008)


def make_app(store, transcribe=runtime_transcribe, maintain=True):
    @asynccontextmanager
    async def lifespan(app):
        await asyncio.to_thread(store.initialize)
        jobs = (
            [asyncio.create_task(maintenance(store, mode)) for mode in (True, False)]
            if maintain
            else []
        )
        try:
            yield
        finally:
            for job in jobs:
                job.cancel()
            for job in jobs:
                with suppress(asyncio.CancelledError):
                    await job

    app = FastAPI(lifespan=lifespan, openapi_url=None, docs_url=None, redoc_url=None)

    @app.exception_handler(Conflict)
    async def conflict(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=409)

    @app.exception_handler(Gone)
    async def gone(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=410)

    @app.exception_handler(Missing)
    async def missing(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=404)

    @app.exception_handler(ValueError)
    async def invalid(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=422)

    @app.exception_handler(sqlite3.OperationalError)
    async def storage_failure(request, exc):
        LOG.error("SQLite indisponível (%s)", getattr(exc, "sqlite_errorname", "unknown"))
        return JSONResponse({"detail": "Armazenamento indisponível"}, status_code=503)

    @app.middleware("http")
    async def check_origin(request, call_next):
        if (
            request.url.path.startswith("/api/")
            and request.method not in {"GET", "HEAD", "OPTIONS"}
            and request.headers.get("origin") != public_origin()
        ):
            return JSONResponse({"detail": "Origem inválida"}, status_code=403)
        return await call_next(request)

    @app.get("/health")
    def health():
        with store.connect() as db:
            db.execute("SELECT 1 FROM meetings LIMIT 1").fetchone()
        return {"status": "ok", "platform": "webhook"}

    @app.post("/webhooks/meeting-chunk")
    async def webhook(request: Request):
        if request.headers.get("content-type", "").split(";")[0].lower() != "application/json":
            raise HTTPException(415, "Enviar application/json")
        body = bytearray()
        async for part in request.stream():
            if len(body) + len(part) > ingest.MAX_BODY:
                raise HTTPException(413, "Payload excede o limite")
            body.extend(part)
        if not ingest.authenticated(
            os.getenv("HERMES_WEBHOOK_MEETING_SECRET", ""),
            request.headers.get("x-webhook-timestamp", ""),
            request.headers.get("x-webhook-signature-v2", ""),
            body,
        ):
            raise HTTPException(404)
        data = json.loads(body)
        if not isinstance(data, dict):
            raise ValueError("Objeto JSON obrigatório")
        expected = f"{data.get('meeting_id')}:{data.get('event')}:{data.get('seq')}"
        if request.headers.get("x-request-id") != expected:
            raise HTTPException(422, "X-Request-ID inválido")
        try:
            return await asyncio.to_thread(ingest.commit, store, data, transcribe)
        except Gone:
            return JSONResponse(
                {"deleted": True, "meeting_id": data["meeting_id"], "event": data["event"], "seq": data["seq"]},
                status_code=410,
            )
        except (OSError, EOFError, RuntimeError) as exc:
            LOG.warning("Ingestão aguardando nova tentativa (%s)", type(exc).__name__)
            raise HTTPException(503, "Transcrição temporariamente indisponível") from exc

    router = APIRouter(prefix="/api/plugins/meetings")

    @router.get("/meetings")
    def meetings(
        board: str | None = None,
        domain: str | None = None,
        q: str = "",
        limit: int = Query(100, ge=1, le=500),
    ):
        return {"meetings": store.meetings(board, domain, q, limit)}

    @router.get("/meetings/search")
    def search(q: str, board: str | None = None):
        return {"results": store.search(q, board)}

    @router.get("/meetings/{ident}")
    def meeting(ident: str):
        return store.detail(ident)

    @router.delete("/meetings/{ident}")
    def delete_meeting(ident: str):
        store.delete(ident)
        return {"deleted": True}

    @router.get("/inbox")
    def inbox(status: str = "pending", board: str | None = None):
        return {"suggestions": store.inbox(status, board)}

    @router.patch("/inbox/{ident}")
    def edit(ident: str, payload: dict):
        if "project_board" in payload:
            kanban.check_board(payload["project_board"])
        return {"suggestion": store.edit(ident, payload)}

    @router.post("/inbox/{ident}/accept")
    def accept(ident: str):
        return {"suggestion": store.accept(ident, kanban.create_card, kanban.check_board)}

    @router.post("/inbox/{ident}/dismiss")
    def dismiss(ident: str):
        return {"suggestion": store.edit(ident, {}, dismiss=True)}

    @router.post("/quick-task")
    def quick(payload: dict):
        title = clean(payload.get("title"), 300)
        board = kanban.check_board(slug(payload.get("project_board", "default")))
        key = clean(payload.get("request_id"), 128)
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", key):
            raise ValueError("Identificador de anotação inválido")
        return {
            "task_id": store.quick_task(board, title, key, kanban.create_card),
            "project_board": board,
        }

    @router.websocket("/events")
    async def meeting_events(ws: WebSocket, since: int = Query(0, ge=0)):
        await event_stream(ws, store.events, since)

    app.include_router(router)
    board_api = APIRouter(prefix="/api/plugins/kanban")

    @board_api.get("/boards")
    def boards():
        return {"boards": kanban.boards()}

    @board_api.get("/board")
    def board_view(board: str = "default"):
        return kanban.board_view(board)

    @board_api.get("/tasks/{ident}")
    def task_view(ident: str, board: str = "default"):
        return kanban.task_view(board, ident)

    @board_api.patch("/tasks/{ident}")
    def move(ident: str, payload: dict, board: str = "default"):
        if payload.keys() != {"status"}:
            raise ValueError("Somente a coluna pode ser alterada")
        return kanban.move(board, ident, payload["status"])

    @board_api.websocket("/events")
    async def board_events(ws: WebSocket, board: str = "default", since: int = Query(0, ge=0)):
        await event_stream(ws, lambda cursor: kanban.events(board, cursor), since)

    app.include_router(board_api)
    return app


app = make_app(Store(Path(os.environ.get("HERMES_HOME", "/opt/data")) / "meetings.db"))
