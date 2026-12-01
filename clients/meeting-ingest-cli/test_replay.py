"""Replay the actual CLI across process death against the production SQLite receipt code."""
import base64
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
import threading
import unittest

from meetings import ingest
from meetings.store import Conflict, Store


class CliReplayTest(unittest.TestCase):
    def test_process_death_after_commit_and_full_replay(self):
        node = shutil.which("node")
        self.assertIsNotNone(node, "Node required for CLI replay")
        self.assertIsNotNone(shutil.which("ffmpeg"), "FFmpeg required for CLI replay")
        cli = Path(__file__).resolve().with_name("ingest.mjs")
        with tempfile.TemporaryDirectory() as directory:
            audio = Path(directory) / "synthetic.wav"
            subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-f", "lavfi",
                            "-i", "sine=frequency=417:duration=13", str(audio)], check=True)
            store = Store(Path(directory) / "meetings.db")
            store.initialize()
            secret = secrets.token_hex(32)
            requests = []
            transcribed = []
            lost_ack = threading.Event()
            release = threading.Event()
            conflict = threading.Event()

            def transcribe(path):
                transcribed.append(hashlib.sha256(Path(path).read_bytes()).hexdigest())
                return "fala sintética"

            class Receiver(BaseHTTPRequestHandler):
                def log_message(self, *args):
                    pass

                def do_POST(self):
                    body = self.rfile.read(int(self.headers["Content-Length"]))
                    if not ingest.authenticated(secret, self.headers["X-Webhook-Timestamp"],
                                                self.headers["X-Webhook-Signature-V2"], body):
                        self.send_error(404)
                        return
                    event = json.loads(body)
                    ident = f"{event['meeting_id']}:{event['event']}:{event['seq']}"
                    if self.headers["X-Request-ID"] != ident:
                        self.send_error(400)
                        return
                    try:
                        ack = ingest.commit(store, event, transcribe)
                    except Conflict:
                        conflict.set()
                        self.send_error(409)
                        return
                    payload_hash = hashlib.sha256(body).hexdigest()
                    audio_hash = None
                    if event["event"] == "chunk":
                        audio_hash = hashlib.sha256(base64.b64decode(event["audio_b64"])).hexdigest()
                    requests.append((event["event"], event["seq"], payload_hash, audio_hash, ack))
                    if event["event"] == "chunk" and not lost_ack.is_set():
                        lost_ack.set()
                        release.wait(10)
                        return
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps(ack).encode())

            args = [node, str(cli), "--meeting-id", "same-id", "--started-at", "2026-11-30T12:00:00Z",
                    "--title", "Reunião sintética", str(audio)]
            with HTTPServer(("127.0.0.1", 0), Receiver) as server:
                env = dict(os.environ, HERMES_WEBHOOK_MEETING_SECRET=secret,
                           HERMES_MEETING_LOCAL_PORT=str(server.server_port))
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                try:
                    first = subprocess.Popen(args, env=env, stdout=subprocess.DEVNULL)
                    try:
                        self.assertTrue(lost_ack.wait(10), "First CLI failed before the lost chunk ACK")
                    finally:
                        first.kill()
                        first.wait(timeout=10)
                        release.set()
                    prefix = requests[:]
                    requests.clear()
                    self.assertEqual([e[:2] for e in prefix], [("start", -1), ("chunk", 0)])
                    self.assertEqual(len(transcribed), 1)
                    subprocess.run(args, env=env, check=True, timeout=12, stdout=subprocess.DEVNULL)
                    completed = requests[:]
                    self.assertEqual(completed[:2], prefix)
                    self.assertEqual([e[:2] for e in completed],
                                     [("start", -1), ("chunk", 0), ("chunk", 1), ("end", 2)])
                    self.assertTrue(all(e[4] == {"meeting_id": "same-id", "event": e[0],
                                                "seq": e[1], "committed": True} for e in completed))
                    requests.clear()
                    subprocess.run(args, env=env, check=True, timeout=12, stdout=subprocess.DEVNULL)
                    self.assertEqual(requests, completed)
                    self.assertEqual(transcribed, [e[3] for e in completed if e[0] == "chunk"])
                    subprocess.run(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-f", "lavfi",
                                    "-i", "sine=frequency=710:duration=13", str(audio)], check=True)
                    changed = subprocess.Popen(args, env=env, stdout=subprocess.DEVNULL)
                    try:
                        self.assertTrue(conflict.wait(10), "Changed audio was accepted for the same receipt")
                    finally:
                        changed.kill()
                        changed.wait(timeout=10)
                    self.assertEqual(len(transcribed), 2)
                    detail = store.detail("same-id")
                    self.assertEqual(detail["meeting"]["status"], "ended")
                    self.assertEqual(len(detail["segments"]), 2)
                    with store.connect() as db:
                        self.assertEqual(db.execute("SELECT count(*) FROM receipts").fetchone()[0], 4)
                finally:
                    release.set()
                    server.shutdown()
                    thread.join()


if __name__ == "__main__":
    unittest.main()
