import io
import os
import socket
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from parakeet_runtime import client, server


class RuntimeTests(unittest.TestCase):
    def test_wire_preserves_every_byte(self):
        encoded = io.BytesIO()
        client.write_frame(encoded, b"\x00\xffOpus")
        encoded.seek(0)
        self.assertEqual(client.read_frame(encoded, 6), b"\x00\xffOpus")
        with self.assertRaises(ValueError):
            client.read_frame(io.BytesIO(b"\x00\x00\x00\x07"), 6)
        with self.assertRaises(EOFError):
            client.read_frame(io.BytesIO(b"\x00\x00\x00\x01"), 6)

    @unittest.skipUnless(hasattr(socket, "AF_UNIX"), "Unix socket required")
    def test_clients_share_one_worker_and_idle_unloads(self):
        from threading import Thread
        with tempfile.TemporaryDirectory() as temp:
            path = str(Path(temp) / "stt.sock")
            model = server.WarmWorker(Path(temp), 1, 0.01, target=echo_engine)
            with server.LocalServer(path, model) as srv, patch.dict(os.environ, PARAKEET_SOCKET=path):
                thread = Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.005})
                thread.start()
                try:
                    audio = Path(temp) / "audio"
                    audio.write_bytes(b"reuniao")
                    self.assertEqual(client.transcribe(audio), "reuniao")
                    first_pid = client.status()["pid"]
                    self.assertEqual(client.transcribe(audio), "reuniao")
                    self.assertEqual(client.status()["pid"], first_pid)
                    import time
                    for _ in range(100):
                        if not client.status()["loaded"]:
                            break
                        time.sleep(0.01)
                    self.assertFalse(client.status()["loaded"])
                finally:
                    srv.shutdown()
                    thread.join()


def echo_engine(pipe, cache, threads):
    while True:
        data = pipe.recv_bytes()
        if not data:
            return
        pipe.send({"text": data.decode()})


if __name__ == "__main__":
    unittest.main()
