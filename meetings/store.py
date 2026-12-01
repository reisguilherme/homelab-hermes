import json
import re
import sqlite3
from contextlib import contextmanager
from pathlib import Path


class Conflict(Exception):
    """The operation conflicts with the current durable state."""


class Gone(Conflict):
    """The owner deleted the meeting while a client still had queued events."""


class Missing(Exception):
    """The requested entity no longer exists."""


def record_event(db, meeting_id, kind, **payload):
    db.execute(
        "INSERT INTO meeting_events(meeting_id,kind,payload_json) VALUES(?,?,?)",
        (meeting_id, kind, json.dumps(payload, ensure_ascii=False)),
    )


def rows(cursor):
    return [dict(row) for row in cursor]


def required(cursor):
    row = cursor.fetchone()
    if row is None:
        raise Missing("Registro não encontrado")
    return dict(row)


def slug(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", value):
        raise ValueError("Board inválido")
    return value


def clean(value, maximum):
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        raise ValueError("Texto vazio ou acima do limite")
    return value.strip()


class Store:
    def __init__(self, path):
        self.path = Path(path)

    @contextmanager
    def connect(self, write=False):
        db = sqlite3.connect(self.path, timeout=5, isolation_level=None)
        try:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("PRAGMA synchronous=FULL")
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db
            db.commit()
        finally:
            db.close()

    def initialize(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.executescript(Path(__file__).with_name("schema.sql").read_text(encoding="utf-8"))

    def meetings(self, board=None, domain=None, q="", limit=100):
        with self.connect() as db:
            data = rows(
                db.execute(
                    """
                SELECT m.*, (SELECT count(*) FROM inbox_suggestions i
                    WHERE i.meeting_id=m.id AND i.status='pending') AS pending_count,
                    coalesce((SELECT max(offset_ms+duration_ms) FROM segments s WHERE s.meeting_id=m.id),0) AS duration_ms
                FROM meetings m WHERE (? IS NULL OR project_board=?) AND (? IS NULL OR domain=?)
                AND instr(lower(title),lower(?))>0 ORDER BY started_at DESC LIMIT ?
            """,
                    (board, board, domain, domain, q, limit),
                )
            )
        return [self._meeting(row) for row in data]

    @staticmethod
    def _meeting(row):
        row["participants"] = json.loads(row.pop("participants_json"))
        row.pop("extract_retry_at", None)
        return row

    def detail(self, ident):
        with self.connect() as db:
            meeting = required(db.execute("SELECT * FROM meetings WHERE id=?", (ident,)))
            segments = rows(
                db.execute("SELECT * FROM segments WHERE meeting_id=? ORDER BY seq", (ident,))
            )
            suggestions = rows(
                db.execute(
                    "SELECT * FROM inbox_suggestions WHERE meeting_id=? ORDER BY rowid", (ident,)
                )
            )
        return dict(meeting=self._meeting(meeting), segments=segments, suggestions=suggestions)

    def search(self, q, board=None):
        tokens = re.findall(r"\w+", q[:256])
        if not tokens:
            return []
        phrase = " AND ".join('"' + word + '"*' for word in tokens[:16])
        with self.connect() as db:
            return rows(
                db.execute(
                    """
                SELECT s.meeting_id,s.seq,s.ts_label,s.speaker,s.text,m.title,m.project_board
                FROM segments_fts JOIN segments s ON s.id=segments_fts.rowid JOIN meetings m ON s.meeting_id=m.id
                WHERE segments_fts MATCH ? AND (? IS NULL OR m.project_board=?) ORDER BY rank LIMIT 100
            """,
                    (phrase, board, board),
                )
            )

    def delete(self, ident):
        with self.connect(write=True) as db:
            if db.execute(
                "SELECT 1 FROM inbox_suggestions WHERE meeting_id=? AND status='accepting'",
                (ident,),
            ).fetchone():
                raise Conflict("Aceite em andamento")
            if not db.execute("DELETE FROM meetings WHERE id=?", (ident,)).rowcount:
                raise Missing("Reunião não encontrada")
            db.execute("DELETE FROM meeting_events WHERE meeting_id=?", (ident,))
            record_event(db, ident, "meeting_deleted")

    def inbox(self, status="pending", board=None):
        with self.connect() as db:
            return rows(
                db.execute(
                    """
                SELECT i.*,m.project_board AS source_board FROM inbox_suggestions i
                JOIN meetings m ON i.meeting_id=m.id
                WHERE i.status=? AND (? IS NULL OR i.project_board=?) ORDER BY i.rowid DESC
            """,
                    (status, board, board),
                )
            )

    def events(self, since):
        with self.connect() as db:
            events = rows(
                db.execute(
                    "SELECT * FROM meeting_events WHERE id>? ORDER BY id LIMIT 128", (since,)
                )
            )
        for event in events:
            event["payload"] = json.loads(event.pop("payload_json"))
        return events

    def edit(self, ident, fields, dismiss=False):
        validators = {
            "title": lambda x: clean(x, 300),
            "project_board": slug,
            "due_hint": lambda x: clean(x, 150),
        }
        if (
            not isinstance(fields, dict)
            or fields.keys() - validators.keys()
            or not (fields or dismiss)
        ):
            raise ValueError("Campos inválidos")
        changes = {k: validators[k](v) for k, v in fields.items()}
        if dismiss:
            changes["status"] = "dismissed"
        with self.connect(write=True) as db:
            row = required(db.execute("SELECT * FROM inbox_suggestions WHERE id=?", (ident,)))
            if dismiss and row["status"] == "dismissed":
                return row
            if row["status"] != "pending":
                raise Conflict("A sugestão já recebeu uma decisão")
            assignments = ", ".join(f"{key}=?" for key in changes)
            db.execute(
                f"UPDATE inbox_suggestions SET {assignments} WHERE id=?", (*changes.values(), ident)
            )
            record_event(db, row["meeting_id"], "suggestion_updated", suggestion_id=ident)
            return {**row, **changes}

    def quick_task(self, board, title, ident, create_card):
        with self.connect(write=True) as db:
            db.execute(
                "INSERT OR IGNORE INTO quick_tasks(request_id,project_board,title) VALUES(?,?,?)",
                (ident, board, title),
            )
            row = required(db.execute("SELECT * FROM quick_tasks WHERE request_id=?", (ident,)))
            if row["project_board"] != board or row["title"] != title:
                raise Conflict("Identificador de anotação já utilizado")
            if row["task_id"]:
                return row["task_id"]
        task = create_card(board, title, "", "meeting-quick:" + ident)
        with self.connect(write=True) as db:
            db.execute("UPDATE quick_tasks SET task_id=? WHERE request_id=?", (task, ident))
        return task

    def accept(self, ident, create_card, check_board=None):
        # Freeze the destination and text before committing to the separate board DB.
        with self.connect(write=True) as db:
            row = required(db.execute("SELECT * FROM inbox_suggestions WHERE id=?", (ident,)))
            if row["status"] == "accepted":
                return row
            if row["status"] == "dismissed":
                raise Conflict("Sugestão descartada")
            if check_board is not None:
                check_board(row["project_board"])
            source_board = db.execute(
                "SELECT project_board FROM meetings WHERE id=?", (row["meeting_id"],)
            ).fetchone()[0]
            db.execute("UPDATE inbox_suggestions SET status='accepting' WHERE id=?", (ident,))
        body = (
            f"{row['meeting_title']} · {row['timestamp_label']}\n\n> {row['quote']}\n\n"
            f"[Abrir reunião](/?board={source_board}&meeting={row['meeting_id']}"
            f"&seq={row['segment_seq']})\n\nPrazo: {row['due_hint']}"
        )
        card = create_card(row["project_board"], row["title"], body, "meeting-inbox:" + ident)
        with self.connect(write=True) as db:
            if db.execute(
                """UPDATE inbox_suggestions SET status='accepted',kanban_task_id=?
                             WHERE id=? AND status='accepting'""",
                (card, ident),
            ).rowcount:
                record_event(db, row["meeting_id"], "suggestion_updated", suggestion_id=ident)
            return required(db.execute("SELECT * FROM inbox_suggestions WHERE id=?", (ident,)))
