import json
import os
from pathlib import Path

from agent.transcription_provider import TranscriptionProvider
from parakeet_runtime import client
from parakeet_runtime.model import REPO


class ParakeetProvider(TranscriptionProvider):
    name = "parakeet"
    display_name = "Parakeet PT-BR (CPU INT8)"

    def is_available(self):
        return Path(os.environ.get("PARAKEET_SOCKET", client.SOCKET_PATH)).is_socket()

    def list_models(self):
        return [{"id": REPO, "display": self.display_name}]

    def transcribe(self, file_path, *, model=None, language=None, **extra):
        try:
            text = client.transcribe(file_path)
        except Exception as exc:
            return {"success": False, "transcript": "", "provider": self.name, "error": str(exc)}
        return {"success": True, "transcript": text, "provider": self.name}


def setup_cli(parser):
    parser.add_argument("action", choices=["status"])


def run_cli(args):
    print(json.dumps(client.status()))
    return 0


def register(ctx):
    ctx.register_transcription_provider(ParakeetProvider())
    ctx.register_cli_command("parakeet-stt", "Status do worker Parakeet PT-BR", setup_cli, run_cli)
