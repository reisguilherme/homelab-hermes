"""Run inside the release image with a prepared, disposable HERMES_HOME."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

from parakeet_runtime import model, server


@unittest.skipUnless(os.getenv("HERMES_STT_CONTRACT_AUDIO") and os.getenv("PARAKEET_TEST_MODEL"),
                     "Requires Hermes and a synthetic audio fixture")
class HermesVoiceTest(unittest.TestCase):
    def test_native_voice_dispatch(self):
        with tempfile.TemporaryDirectory() as folder:
            weights = model.prepare(Path(os.environ["PARAKEET_TEST_MODEL"]))
            worker = server.WarmWorker(weights, 4, 120)
            socket_path = str(Path(folder) / "stt.sock")
            with server.LocalServer(socket_path, worker) as sock, patch.dict(os.environ, PARAKEET_SOCKET=socket_path):
                thread = threading.Thread(target=sock.serve_forever, daemon=True)
                thread.start()
                try:
                    cli = str(Path(sys.executable).with_name("hermes"))
                    status = subprocess.check_output([cli, "parakeet-stt", "status"], text=True)
                    self.assertTrue(json.loads(status)["ready"])
                    # The voice gateway uses this dispatcher, including its configured-provider lookup.
                    result = subprocess.check_output([sys.executable, "-c",
                        "import json,sys; from speech.transcription.transcriber import transcribe_audio; "
                        "print(json.dumps(transcribe_audio(sys.argv[1])))", os.environ["HERMES_STT_CONTRACT_AUDIO"]], text=True)
                    reply = json.loads(result.splitlines()[-1])
                    self.assertTrue(reply["success"], reply.get("error"))
                    self.assertEqual(reply["provider"], "parakeet")
                    self.assertIn(os.environ.get("PARAKEET_TEST_PHRASE", "relatório").casefold(),
                                  reply["transcript"].casefold())
                finally:
                    sock.shutdown()
                    worker.stop()


if __name__ == "__main__":
    unittest.main()
