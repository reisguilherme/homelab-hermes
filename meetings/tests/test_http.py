import hashlib
import hmac
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from meetings.app import make_app
from meetings.extract import openai_suggestions
from meetings.store import Store


class HttpTests(unittest.TestCase):
    def test_model_uses_stateless_structured_responses_without_tools(self):
        with patch.dict(os.environ, OPENAI_API_KEY="offline"), patch("openai.OpenAI") as factory:
            create = factory.return_value.__enter__.return_value.responses.create
            create.return_value.output_text = '{"suggestions":[]}'
            self.assertEqual(openai_suggestions({"window_segments": []}), [])
            params = create.call_args.kwargs
            self.assertIs(params["store"], False)
            self.assertFalse(params.get("tools"))
            self.assertTrue(params["text"]["format"]["strict"])

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name) / "meet.db")
        self.client = TestClient(make_app(self.store, transcribe=lambda _: "fala", maintain=False))
        self.client.__enter__()
        self.addCleanup(self.client.__exit__, None, None, None)

    def test_ingest_needs_signature_then_confirms_persistence(self):
        body = json.dumps(dict(meeting_id="standup", event="start", seq=-1)).encode()
        ts = str(int(time.time()))
        headers = {
            "Content-Type": "application/json",
            "X-Request-ID": "standup:start:-1",
            "X-Webhook-Timestamp": ts,
        }
        url = "/webhooks/meeting-chunk"
        with patch.dict(os.environ, HERMES_WEBHOOK_MEETING_SECRET="test"):
            self.assertEqual(self.client.post(url, content=body, headers=headers).status_code, 404)
            headers["X-Webhook-Signature-V2"] = (
                "sha256=" + hmac.new(b"test", ts.encode() + b"." + body, hashlib.sha256).hexdigest()
            )
            self.assertEqual(
                self.client.post(url, content=body, headers=headers).json(),
                dict(meeting_id="standup", event="start", seq=-1, committed=True),
            )
            self.assertEqual(self.store.detail("standup")["meeting"]["id"], "standup")
            deleted = self.client.delete("/api/plugins/meetings/meetings/standup",
                                         headers={"Origin": "https://kanban.greis.dev.br"})
            self.assertEqual(deleted.json(), {"deleted": True})
            replay = self.client.post(url, content=body, headers=headers)
            self.assertEqual(replay.status_code, 410)
            self.assertEqual(replay.json(), dict(meeting_id="standup", event="start", seq=-1, deleted=True))
            headers.pop("X-Webhook-Signature-V2")
            self.assertEqual(self.client.post(url, content=body, headers=headers).status_code, 404)

    def test_ui_origin_and_surface(self):
        url = "/api/plugins/meetings/meetings/no-such"
        self.assertEqual(
            self.client.delete(url, headers={"Origin": "https://other.example"}).status_code, 403
        )
        self.assertEqual(
            self.client.delete(url, headers={"Origin": "https://kanban.greis.dev.br"}).status_code,
            404,
        )
        for path in [
            "/api/pty",
            "/api/config",
            "/api/plugins/kanban/dispatch",
            "/docs",
            "/openapi.json",
        ]:
            self.assertEqual(self.client.get(path).status_code, 404)

    @unittest.skipUnless(importlib.util.find_spec("hermes_cli"), "requer a imagem Hermes")
    def test_delete_keeps_accepted_native_card(self):
        from hermes_cli import kanban_db
        from meetings import ingest, kanban
        from meetings.extract import extract_once

        with patch.dict(os.environ, HERMES_HOME=self.temp.name):
            kanban_db.create_board("personal")
            for event in (
                dict(event="start", seq=-1, project_board="personal"),
                dict(event="chunk", seq=0, offset_ms=0, duration_ms=10,
                     mime_type="audio/webm", audio_b64="AA=="),
                dict(event="end", seq=1),
            ):
                ingest.commit(self.store, dict(meeting_id="planning", **event), lambda _: "Enviar o relatório")
            extract_once(self.store, lambda _: [
                dict(title="Enviar relatório", quote="Enviar o relatório", segment_seq=0, due_hint="hoje")
            ])
            (item,) = self.store.inbox()
            origin = {"Origin": "https://kanban.greis.dev.br"}
            prefix = "/api/plugins/meetings"
            accepted = self.client.post(f"{prefix}/inbox/{item['id']}/accept", headers=origin)
            self.assertEqual(accepted.status_code, 200)
            task = accepted.json()["suggestion"]["kanban_task_id"]
            self.assertEqual(self.client.delete(f"{prefix}/meetings/planning", headers=origin).json(), {"deleted": True})
            self.assertEqual(self.client.get(f"{prefix}/meetings/planning").status_code, 404)
            self.assertEqual(self.store.inbox(status="accepted"), [])
            self.assertEqual(kanban.task_view("personal", task)["task"]["status"], "triage")

    def test_websocket_origin_and_replay(self):
        from meetings.ingest import commit

        commit(self.store, dict(meeting_id="sample", seq=-1, event="start"), None)
        url = "/api/plugins/meetings/events?since=0"
        with self.assertRaises(WebSocketDisconnect):
            with self.client.websocket_connect(url, headers={"Origin": "https://other.example"}):
                self.fail("origem cruzada")
        with self.client.websocket_connect(
            url, headers={"Origin": "https://kanban.greis.dev.br"}
        ) as ws:
            event = ws.receive_json()
            self.assertEqual((event["meeting_id"], event["kind"]), ("sample", "meeting_started"))
