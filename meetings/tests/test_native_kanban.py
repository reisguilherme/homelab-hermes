import importlib.util
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from meetings import kanban
from meetings.store import Store


@unittest.skipUnless(importlib.util.find_spec("hermes_cli"), "executar na imagem pinada do Hermes")
class NativeKanbanTests(unittest.TestCase):
    def test_human_triage_is_idempotent_isolated_and_never_spawned(self):
        from hermes_cli import kanban_db as kb, kanban_db_dispatch as dispatch

        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, HERMES_HOME=tmp):
            Path(tmp, "config.yaml").write_text(
                "kanban:\n  dispatch_profiles: []\n  auto_decompose: false\n"
            )
            store = Store(Path(tmp) / "meetings.db")
            store.initialize()
            for board in ("personal", "homelab"):
                kb.create_board(board)
            self.assertTrue({"personal", "homelab"} <= {b["slug"] for b in kanban.boards()})
            first = store.quick_task(
                "personal", "Preparar relatório", "manual-test", kanban.create_card
            )
            self.assertEqual(
                store.quick_task(
                    "personal", "Preparar relatório", "manual-test", kanban.create_card
                ),
                first,
            )
            with ThreadPoolExecutor(max_workers=3) as pool:
                ids = list(
                    pool.map(
                        lambda _: store.quick_task(
                            "personal", "Concorrente", "thread-retry", kanban.create_card
                        ),
                        range(3),
                    )
                )
            self.assertEqual(len(set(ids)), 1)
            self.assertEqual(len(kanban.board_view("personal")["tasks"]), 2)
            task = kanban.task_view("personal", first)["task"]
            self.assertEqual((task["assignee"], task["status"]), ("human", "triage"))
            self.assertEqual(kanban.board_view("homelab")["tasks"], [])
            with kanban.connection("personal") as (_, db):
                result = dispatch.dispatch_once(db, dry_run=True, board="personal")
                self.assertFalse(result.spawned)
            self.assertEqual(kanban.move("personal", first, "ready")["task"]["status"], "ready")
            with kanban.connection("personal") as (_, db):
                result = dispatch.dispatch_once(db, dry_run=True, board="personal")
                self.assertFalse(result.spawned)
                self.assertIn(first, result.skipped_nonspawnable)
