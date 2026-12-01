import base64
import binascii
import hashlib
import hmac
import json
import re
import sys
import tempfile
import threading
import time
import unicodedata
from datetime import datetime, timezone
from difflib import SequenceMatcher

from .store import Conflict, Gone, clean, record_event, slug


MAX_BODY = 2 * 1024 * 1024
_locks = [threading.Lock() for _ in range(32)]
FORMATS = {
    "audio/webm": ".webm",
    "audio/ogg": ".ogg",
    "audio/wav": ".wav",
    "audio/mpeg": ".mp3",
    "audio/mp4": ".m4a",
}


def authenticated(secret, timestamp, signature, body):
    if (
        not secret
        or not re.fullmatch(r"[0-9]{1,12}", timestamp)
        or abs(time.time() - int(timestamp)) > 300
    ):
        return False
    expected = hmac.new(
        secret.encode(), timestamp.encode() + b"." + body, hashlib.sha256
    ).hexdigest()
    return bool(
        re.fullmatch(r"sha256=[0-9a-f]{64}", signature)
        and hmac.compare_digest(signature, "sha256=" + expected)
    )


def normalize(text):
    return " ".join(re.findall(r"\w+", unicodedata.normalize("NFKC", text).casefold()))


def deduplicate(previous, text):
    words = text.split()
    tail = previous.split()[-12:]
    for length in range(min(6, len(words), len(tail)), 1, -1):
        a, b = normalize(" ".join(tail[-length:])), normalize(" ".join(words[:length]))
        # Compare aligned words: a character-level score on the whole phrase can
        # swallow an extra short word at the boundary ("amanhã às").
        aligned = zip(tail[-length:], words[:length])
        close = length >= 3 and all(
            SequenceMatcher(None, normalize(x), normalize(y)).ratio() >= 0.85 for x, y in aligned
        )
        if a and (a == b or close):
            return " ".join(words[length:])
    return text.strip()


def integer(value, low, high):
    if type(value) is not int or not low <= value <= high:
        raise ValueError("Número fora dos limites")
    return value


def timestamp(value):
    if value is None:
        return datetime.now(timezone.utc).isoformat()
    parsed = datetime.fromisoformat(clean(value, 64).replace("Z", "+00:00"))
    if parsed.utcoffset() is None:
        raise ValueError("Timestamp requer fuso")
    return parsed.astimezone(timezone.utc).isoformat()


def _state(db, ident, seq, event, digest):
    if db.execute(
        "SELECT 1 FROM meeting_events WHERE meeting_id=? AND kind='meeting_deleted'", (ident,)
    ).fetchone():
        raise Gone("Reunião excluída")
    receipt = db.execute(
        "SELECT event,digest FROM receipts WHERE meeting_id=? AND seq=?", (ident, seq)
    ).fetchone()
    if receipt:
        if receipt["digest"] != digest or receipt["event"] != event:
            raise Conflict("Mesmo número de sequência com conteúdo diferente")
        return True
    if event == "start":
        return False
    meeting = db.execute("SELECT last_seq,status FROM meetings WHERE id=?", (ident,)).fetchone()
    if not meeting or meeting["status"] != "live" or meeting["last_seq"] + 1 != seq:
        raise Conflict("Enviar primeiro o evento anterior")
    return False


def _transcribe(data, transcribe):
    mime = clean(data.get("mime_type"), 128).split(";")[0].strip().lower()
    if mime not in FORMATS:
        raise ValueError("Formato de áudio não aceito")
    encoded = clean(data.get("audio_b64"), MAX_BODY)
    try:
        audio = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Base64 inválido") from exc
    linux = sys.platform.startswith("linux")
    # The production socket client opens the supplied path in this process.
    # An unlinked file descriptor survives the call but never survives SIGKILL.
    temporary = (
        tempfile.TemporaryFile()
        if linux
        else tempfile.NamedTemporaryFile(
            prefix="hermes-chunk-", suffix=FORMATS[mime], delete_on_close=False
        )
    )
    with temporary as output:
        output.write(audio)
        output.flush()
        output.seek(0)
        path = f"/proc/self/fd/{output.fileno()}" if linux else output.name
        text = transcribe(path)
        if not isinstance(text, str):
            raise RuntimeError("STT não retornou uma transcrição")
        return text.strip()


def commit(store, data, transcribe):
    if not isinstance(data, dict):
        raise ValueError("Payload deve ser um objeto")
    ident = clean(data.get("meeting_id"), 128)
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", ident):
        raise ValueError("Identificador de reunião inválido")
    event = data.get("event")
    seq = integer(data.get("seq"), -1, 1_000_000)
    if event not in ("start", "chunk", "end") or ((event == "start") != (seq == -1)):
        raise ValueError("Evento ou sequência inválida")
    if event != "chunk" and data.get("audio_b64"):
        raise ValueError("Áudio requer um evento chunk")
    digest = hashlib.sha256(
        json.dumps(
            data, sort_keys=True, ensure_ascii=True, separators=(",", ":"), allow_nan=False
        ).encode()
    ).hexdigest()
    ack = dict(meeting_id=ident, event=event, seq=seq, committed=True)
    with _locks[hash(ident) % len(_locks)]:
        with store.connect() as db:
            if _state(db, ident, seq, event, digest):
                return ack
        if event == "chunk":
            offset = integer(data.get("offset_ms"), 0, 86_400_000)
            duration = integer(data.get("duration_ms"), 1, 30_000)
            overlap = integer(data.get("overlap_ms", 0 if seq == 0 else 1000), 0, duration)
            speaker = clean(data.get("speaker_hint") or "Participante", 150)
        participants = data.get("participants", [])
        if not isinstance(participants, list) or len(participants) > 200:
            raise ValueError("Participantes inválidos")
        participants = list(dict.fromkeys(clean(p, 150) for p in participants))
        if event == "chunk":
            raw = _transcribe(data, transcribe)
        with store.connect(write=True) as db:
            if _state(db, ident, seq, event, digest):
                return ack
            if event == "start":
                domain = data.get("domain", "personal")
                if domain not in ("personal", "work", "homelab"):
                    raise ValueError("Domínio inválido")
                board = slug(data.get("project_board") or "default")
                if not (
                    (domain == "personal" and board in ("default", "personal"))
                    or (domain == "homelab" and board == "homelab")
                    or (domain == "work" and re.fullmatch(r"work-[a-z0-9][a-z0-9-]{0,55}", board))
                ):
                    raise ValueError("Board incompatível com o domínio da reunião")
                db.execute(
                    """INSERT INTO meetings(id,title,project_board,domain,started_at,participants_json)
                              VALUES(?,?,?,?,?,?)""",
                    (
                        ident,
                        clean(data.get("title") or ident, 300),
                        board,
                        domain,
                        timestamp(data.get("started_at")),
                        json.dumps(participants),
                    ),
                )
                kind = "meeting_started"
            elif event == "end":
                db.execute(
                    "UPDATE meetings SET status='ended',ended_at=? WHERE id=?",
                    (timestamp(data.get("ended_at")), ident),
                )
                kind = "meeting_ended"
            else:
                previous = db.execute(
                    "SELECT raw_text FROM segments WHERE meeting_id=? AND seq=?", (ident, seq - 1)
                ).fetchone()
                text = deduplicate(previous[0], raw) if previous and overlap else raw
                label = f"{offset // 60000:02}:{offset // 1000 % 60:02}"
                db.execute(
                    """INSERT INTO segments(meeting_id,seq,offset_ms,duration_ms,ts_label,speaker,text,raw_text)
                              VALUES(?,?,?,?,?,?,?,?)""",
                    (ident, seq, offset, duration, label, speaker, text, raw),
                )
                if participants:
                    stored = db.execute("SELECT participants_json FROM meetings WHERE id=?", (ident,)).fetchone()[0]
                    roster = list(dict.fromkeys([*json.loads(stored), *participants]))[:200]
                    db.execute("UPDATE meetings SET participants_json=? WHERE id=?", (json.dumps(roster), ident))
                db.execute("UPDATE meetings SET last_seq=? WHERE id=?", (seq, ident))
                kind = "segment_added"
            db.execute("INSERT INTO receipts VALUES(?,?,?,?)", (ident, seq, event, digest))
            record_event(db, ident, kind, seq=seq)
        return ack
