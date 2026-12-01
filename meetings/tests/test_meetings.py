import base64
import hashlib
import hmac
from pathlib import Path
import tempfile
import time
import unittest

from meetings import ingest
from meetings.store import Conflict, Store
from meetings.extract import extract_once


class MeetingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = Store(Path(self.tmp.name) / "meetings.db")
        self.db.initialize()
        self.start = dict(
            event="start",
            seq=-1,
            meeting_id="meet-test",
            title="Equipe",
            project_board="personal",
            domain="personal",
        )
        self.raw = dict(
            event="chunk",
            seq=0,
            meeting_id="meet-test",
            offset_ms=0,
            duration_ms=10000,
            mime_type="audio/webm;codecs=opus",
            audio_b64=base64.b64encode(b"audio").decode(),
        )
        self.end = dict(event="end", seq=1, meeting_id="meet-test")

    def accept_event(self, data, stt=lambda path: "Vamos testar o sistema"):
        return ingest.commit(self.db, data, stt)

    def test_ack_retry_order_and_fts(self):
        with self.assertRaises(Conflict):
            self.accept_event(self.raw)
        self.accept_event(self.start)
        ack = self.accept_event(self.raw)
        self.assertEqual(
            ack, {"meeting_id": "meet-test", "event": "chunk", "seq": 0, "committed": True}
        )
        self.assertEqual(
            self.accept_event(self.raw, lambda _: self.fail("duplicate inference")), ack
        )
        with self.assertRaises(Conflict):
            self.accept_event({**self.raw, "audio_b64": "QUJD"})
        self.assertEqual(len(self.db.search("sistema")), 1)
        self.accept_event(self.end)
        self.db.delete("meet-test")
        self.assertEqual(self.db.search("sistema"), [])
        with self.assertRaises(Conflict):
            self.accept_event(self.start)

    def test_stt_failure_is_retryable_and_audio_removed(self):
        paths = []
        self.accept_event(self.start)

        def fail(path):
            paths.append(Path(path))
            raise OSError("unavailable")

        with self.assertRaises(OSError):
            self.accept_event(self.raw, fail)
        self.assertFalse(paths[0].exists())
        self.assertTrue(self.accept_event(self.raw)["committed"])

    def test_work_meeting_domain_and_participants_joining_later(self):
        with self.assertRaises(ValueError):
            self.accept_event({**self.start, "domain": "work", "project_board": "personal"})
        self.accept_event({**self.start, "domain": "work", "project_board": "work-equipe", "participants": ["Ana"]})
        self.accept_event({**self.raw, "participants": ["Ana", "Rui"]})
        self.assertEqual(self.db.detail("meet-test")["meeting"]["participants"], ["Ana", "Rui"])

    def test_final_window_retries_without_reprocessing_audio(self):
        self.accept_event(self.start)
        self.accept_event(self.raw)
        self.assertFalse(extract_once(self.db, lambda _: self.fail("window too small")))
        self.accept_event(self.end)

        def offline(_):
            raise OSError("offline")

        with self.assertLogs("meetings.extract", level="WARNING"):
            self.assertTrue(extract_once(self.db, offline))
        self.assertEqual(self.db.detail("meet-test")["meeting"]["last_extract_seq"], -1)
        with self.db.connect(write=True) as db:
            db.execute("UPDATE meetings SET extract_retry_at=0")
        self.assertTrue(extract_once(self.db, lambda _: []))
        self.assertEqual(self.db.detail("meet-test")["meeting"]["last_extract_seq"], 0)
        self.assertFalse(extract_once(self.db, lambda _: self.fail("duplicate inference")))

    def test_hmac_and_overlap(self):
        body, ts = b"{}", str(int(time.time()))
        signature = hmac.new(b"test", ts.encode() + b"." + body, hashlib.sha256).hexdigest()
        self.assertTrue(ingest.authenticated("test", ts, "sha256=" + signature, body))
        self.assertFalse(ingest.authenticated("test", ts, "sha256=" + signature, b" { }"))
        self.assertFalse(ingest.authenticated("test", "0", "sha256=" + signature, body))
        self.assertEqual(
            ingest.deduplicate("mandar o relatório amanhã", "relatório amanhã às nove"), "às nove"
        )

    def test_long_quiet_window_and_end_immediately_after_checkpoint(self):
        self.accept_event(self.start)
        for seq in range(33):
            payload = {**self.raw, "seq": seq, "offset_ms": seq * 9000}
            self.accept_event(payload, lambda _: "sim")
        self.assertFalse(
            extract_once(self.db, lambda _: self.fail("janela com apenas 33 palavras"))
        )
        self.accept_event(
            {**self.raw, "seq": 33, "offset_ms": 297000},
            lambda _: "Vamos concluir o relatório desta semana. " * 30,
        )
        self.assertTrue(extract_once(self.db, lambda _: []))
        self.accept_event({**self.end, "seq": 34})
        windows = []
        self.assertTrue(extract_once(self.db, lambda ctx: windows.append(ctx) or []))
        self.assertEqual(windows[0]["window_segments"][-1]["seq"], 33)
        self.assertFalse(extract_once(self.db, lambda _: self.fail("consolidação duplicada")))

    def test_extraction_validates_anchors_and_recovers_accept(self):
        self.accept_event(self.start)
        self.accept_event(self.raw)
        self.accept_event(self.end)

        def model(context):
            return [
                dict(title="Testar", quote="testar o sistema", segment_seq=0, due_hint="hoje"),
                dict(title="Inválida", quote="não aparece", segment_seq=0, due_hint="hoje"),
            ]

        self.assertTrue(extract_once(self.db, model))
        (suggestion,) = self.db.inbox()
        cards = {}

        def crashed(board, title, body, key):
            cards.setdefault((board, key), "task-1")
            raise RuntimeError("crash after card commit")

        with self.assertRaises(RuntimeError):
            self.db.accept(suggestion["id"], crashed)
        with self.assertRaises(Conflict):
            self.db.edit(suggestion["id"], {"project_board": "homelab"})

        def recover(board, title, body, key):
            return cards.setdefault((board, key), "task-2")

        self.assertEqual(self.db.accept(suggestion["id"], recover)["kanban_task_id"], "task-1")
        self.assertEqual(self.db.accept(suggestion["id"], recover)["status"], "accepted")
        self.assertEqual(len(cards), 1)
