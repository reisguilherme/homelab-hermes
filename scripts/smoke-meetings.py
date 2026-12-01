"""Executed by smoke-meetings.mjs inside the isolated release container."""
from contextlib import closing

import hashlib
import hmac
import http.client
import json
import os
import subprocess
import time

from hermes_cli import kanban_db
from hermes_cli.profiles import profile_exists

KANBAN = "kanban.greis.dev.br"
HERMES = "hermes.greis.dev.br"
ADMIN = {"Remote-User": "smoke", "Remote-Groups": "users, admins", "Origin": f"https://{KANBAN}"}


def request(port, method, host, path, expected, headers=None, payload=None):
    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=3)) as conn:
        conn.request(method, path, body=payload, headers={"Host": host, **(headers or {})})
        resp = conn.getresponse()
        data = resp.read()
        if resp.status != expected:
            raise AssertionError(f"{method} {host}{path}: expected {expected}, received {resp.status}")
        return data


for attempt in range(100):
    try:
        request(8644, "GET", "localhost", "/health", 200)
        request(8080, "GET", KANBAN, "/", 403)
        break
    except (OSError, AssertionError):
        if attempt == 99:
            raise
        time.sleep(0.2)
assert all(profile_exists(name) for name in ("research-helper", "spec-writer"))
cli = subprocess.run(["/opt/hermes/.venv/bin/hermes", "parakeet-stt", "--help"], capture_output=True, text=True)
assert cli.returncode == 0 and "status" in cli.stdout, cli.stderr
assert kanban_db.board_exists("personal")
request(8080, "GET", KANBAN, "/widget", 200, ADMIN)
request(8080, "GET", KANBAN, "/", 403, {**ADMIN, "Remote-Groups": "users"})
request(8080, "GET", KANBAN, "/api/pty", 404, ADMIN)
request(8080, "POST", KANBAN, "/api/plugins/kanban/dispatch", 404, ADMIN)
request(8080, "GET", KANBAN, "/api/plugins/kanban/boards", 200, ADMIN)
request(8081, "GET", HERMES, "/api/plugins/meetings/inbox", 404, ADMIN)
request(8081, "POST", HERMES, "/webhooks/meeting-chunk", 404, {"Content-Type": "application/json"}, b"{}")
for event, seq in (("start", -1), ("start", -1), ("end", 0)):
    data = {"event": event, "seq": seq, "meeting_id": "private.smoke", "title": "Teste",
            "project_board": "personal", "domain": "personal", "started_at": "2026-01-01T12:00:00Z"}
    body = json.dumps(data).encode()
    ts = str(int(time.time()))
    mac = hmac.new(os.environ["HERMES_WEBHOOK_MEETING_SECRET"].encode(), ts.encode() + b"." + body, hashlib.sha256).hexdigest()
    result = request(8081, "POST", HERMES, "/webhooks/meeting-chunk", 200, {
        "Content-Type": "application/json", "X-Request-ID": f"private.smoke:{event}:{seq}",
        "X-Webhook-Signature-V2": "sha256=" + mac, "X-Webhook-Timestamp": ts}, body)
    assert json.loads(result)["committed"] is True
request(8080, "GET", KANBAN, "/api/plugins/meetings/meetings/private.smoke", 200, ADMIN)
quick = json.dumps({"title": "Verificar integração", "project_board": "personal", "request_id": "smoke"}).encode()
path = "/api/plugins/meetings/quick-task"
request(8080, "POST", KANBAN, path, 403, {**ADMIN, "Origin": "https://example.invalid", "Content-Type": "application/json"}, quick)
keys = [json.loads(request(8080, "POST", KANBAN, path, 200, {**ADMIN, "Content-Type": "application/json"}, quick))["task_id"] for _ in range(2)]
assert keys[0] == keys[1]
board = json.loads(request(8080, "GET", KANBAN, "/api/plugins/kanban/board?board=personal", 200, ADMIN))
assert [(t["assignee"], t["status"]) for t in board["tasks"]] == [("human", "triage")]
print("OK: release bootstrap, private UI and ingest, durable ACK, origin checks, idempotent human triage.")
