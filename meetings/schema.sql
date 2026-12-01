PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS meetings (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, project_board TEXT NOT NULL,
    domain TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
    participants_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'live',
    last_seq INTEGER NOT NULL DEFAULT -1, last_extract_seq INTEGER NOT NULL DEFAULT -1,
    extract_retry_at REAL NOT NULL DEFAULT 0, final_extracted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS receipts (
    meeting_id TEXT NOT NULL REFERENCES meetings ON DELETE CASCADE, seq INTEGER NOT NULL,
    event TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(meeting_id,seq)
);
CREATE TABLE IF NOT EXISTS segments (
    id INTEGER PRIMARY KEY, meeting_id TEXT NOT NULL REFERENCES meetings ON DELETE CASCADE,
    seq INTEGER NOT NULL, offset_ms INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
    ts_label TEXT NOT NULL, speaker TEXT NOT NULL, text TEXT NOT NULL, raw_text TEXT NOT NULL,
    UNIQUE(meeting_id,seq)
);
CREATE VIRTUAL TABLE IF NOT EXISTS segments_fts USING fts5(
    text, speaker, content='segments', content_rowid='id'
);
CREATE TRIGGER IF NOT EXISTS segments_ai AFTER INSERT ON segments BEGIN
    INSERT INTO segments_fts(rowid,text,speaker) VALUES(new.id,new.text,new.speaker);
END;
CREATE TRIGGER IF NOT EXISTS segments_ad AFTER DELETE ON segments BEGIN
    INSERT INTO segments_fts(segments_fts,rowid,text,speaker)
    VALUES('delete',old.id,old.text,old.speaker);
END;
CREATE TABLE IF NOT EXISTS inbox_suggestions (
    id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL REFERENCES meetings ON DELETE CASCADE,
    title TEXT NOT NULL, project_board TEXT NOT NULL, meeting_title TEXT NOT NULL,
    due_hint TEXT NOT NULL, quote TEXT NOT NULL, timestamp_label TEXT NOT NULL, segment_seq INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', kanban_task_id TEXT, dedup_hash TEXT NOT NULL,
    UNIQUE(meeting_id,dedup_hash)
);
CREATE INDEX IF NOT EXISTS suggestions_status ON inbox_suggestions(status,project_board);
CREATE TABLE IF NOT EXISTS quick_tasks (
    request_id TEXT PRIMARY KEY, project_board TEXT NOT NULL, title TEXT NOT NULL, task_id TEXT
);
CREATE TABLE IF NOT EXISTS meeting_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT NOT NULL,
    kind TEXT NOT NULL, payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS meeting_events_kind ON meeting_events(meeting_id,kind);
