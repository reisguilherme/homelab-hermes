"""Narrow, board-scoped facade for the Hermes v0.23.3 SQLite API."""

from contextlib import closing, contextmanager

from .store import Conflict, Missing, slug

COLUMNS = ["triage", "todo", "ready", "running", "blocked", "review", "done"]


def boards():
    from hermes_cli import kanban_db as kb

    return [
        {"slug": row["slug"], "name": row.get("name") or row["slug"]}
        for row in kb.list_boards(include_archived=False)
    ]


def check_board(board):
    from hermes_cli import kanban_db as kb

    slug(board)
    if board != kb.DEFAULT_BOARD and (
        not kb.board_exists(board) or kb.read_board_metadata(board).get("archived")
    ):
        raise Missing("Board não encontrado")
    return board


@contextmanager
def connection(board):
    from hermes_cli import kanban_db as kb, kanban_db_connect

    check_board(board)
    kb.init_db(board=board)
    with closing(kanban_db_connect.connect(board=board)) as db:
        yield kb, db


def create_card(board, title, body, key):
    with connection(board) as (kb, db):
        return kb.create_task(
            db,
            title=title,
            body=body,
            board=board,
            created_by="meetings",
            assignee="human",
            triage=True,
            idempotency_key=key,
        )


def _card(task):
    return {
        k: getattr(task, k, None)
        for k in (
            "id",
            "title",
            "body",
            "assignee",
            "status",
            "priority",
            "created_at",
            "completed_at",
        )
    }


def board_view(board):
    with connection(board) as (kb, db):
        return {"columns": COLUMNS, "tasks": [_card(t) for t in kb.list_tasks(db)]}


def task_view(board, ident):
    with connection(board) as (kb, db):
        task = kb.get_task(db, ident)
        if not task:
            raise Missing("Card não encontrado")
        comments = [
            {"id": c.id, "author": c.author, "body": c.body, "created_at": c.created_at}
            for c in kb.list_comments(db, ident)
        ]
        parents = [
            dict(r)
            for r in db.execute(
                """SELECT t.id,t.title,t.status FROM task_links l JOIN tasks t
                  ON l.parent_id=t.id WHERE l.child_id=? ORDER BY t.id""",
                (ident,),
            )
        ]
        return {"task": _card(task), "comments": comments, "parents": parents}


def move(board, ident, status):
    from plugins.kanban.dashboard.plugin_api import UpdateTaskBody, update_task

    if status not in COLUMNS:
        raise ValueError("Coluna inválida")
    task = task_view(board, ident)["task"]
    if task["assignee"] != "human":
        raise Conflict("Movimentação reservada a cards atribuídos a human")
    # The native handler checks dependency and transition rules. No assignee, shell,
    # model override or dispatch method is accepted by the public facade.
    update_task(ident, UpdateTaskBody(status=status), board=board)
    return {"task": task_view(board, ident)["task"]}


def events(board, since):
    with connection(board) as (_, db):
        return [
            dict(row)
            for row in db.execute(
                "SELECT id,task_id,kind FROM task_events WHERE id>? ORDER BY id LIMIT 128", (since,)
            )
        ]
