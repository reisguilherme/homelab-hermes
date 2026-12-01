"""Optional local test of the real weights, CLI, HMAC, Unix socket and SQLite receipt."""
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch

from parakeet_runtime import client, model, server


@unittest.skipUnless(os.getenv("PARAKEET_TEST_AUDIO") and os.getenv("PARAKEET_TEST_MODEL"),
                     "Requires a synthetic speech file and the pinned ONNX bundle")
class IngestAudioTest(unittest.TestCase):
    def test_real_audio(self):
        from meetings import ingest
        from meetings.store import Store
        repo = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as temp:
            store = Store(Path(temp) / "meetings.db")
            store.initialize()
            secret = secrets.token_hex(32)
            received = []
            class Receiver(BaseHTTPRequestHandler):
                def do_POST(self):
                    try:
                        raw = self.rfile.read(int(self.headers["Content-Length"]))
                        event = json.loads(raw)
                        expected_id = f"{event['meeting_id']}:{event['event']}:{event['seq']}"
                        assert self.path == "/webhooks/meeting-chunk"
                        assert self.headers["X-Request-ID"] == expected_id
                        assert ingest.authenticated(secret, self.headers["X-Webhook-Timestamp"],
                                                    self.headers["X-Webhook-Signature-V2"], raw)
                        reply = ingest.commit(store, event, client.transcribe)
                        received.append(expected_id)
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(json.dumps(reply).encode())
                    except Exception as exc:
                        self.send_error(400, str(exc))

            weights = model.prepare(Path(os.environ["PARAKEET_TEST_MODEL"]))
            worker = server.WarmWorker(weights, 4, 120)
            path = str(Path(temp) / "stt.sock")
            with server.LocalServer(path, worker) as local, HTTPServer(("127.0.0.1", 0), Receiver) as http:
                for srv in [local, http]:
                    threading.Thread(target=srv.serve_forever, daemon=True).start()
                try:
                    with patch.dict(os.environ, PARAKEET_SOCKET=path, HERMES_WEBHOOK_MEETING_SECRET=secret,
                                    HERMES_MEETING_LOCAL_PORT=str(http.server_port)):
                        run = subprocess.run([os.getenv("PARAKEET_TEST_NODE", "node"),
                            repo / "clients/meeting-ingest-cli/ingest.mjs", "--meeting-id", "synthetic",
                            os.environ["PARAKEET_TEST_AUDIO"]], check=True, timeout=150)
                        self.assertEqual(run.returncode, 0)
                        meeting = store.detail("synthetic")
                        self.assertEqual(meeting["meeting"]["status"], "ended")
                        segments = meeting["segments"]
                        self.assertGreater(len(segments), 0)
                        text = " ".join(s["text"] for s in segments)
                        self.assertTrue(text.strip())
                        if expected := os.getenv("PARAKEET_TEST_PHRASE"):
                            self.assertIn(expected.casefold(), text.casefold())
                        self.assertEqual(received, ["synthetic:start:-1"] +
                            [f"synthetic:chunk:{i}" for i in range(len(segments))] +
                            [f"synthetic:end:{len(segments)}"])
                finally:
                    http.shutdown()
                    local.shutdown()
                    worker.stop()


if __name__ == "__main__":
    unittest.main()
