"""One UNIX socket per pod and one lazily loaded ONNX subprocess for all clients."""
import json
import multiprocessing
import os
from pathlib import Path
import socketserver
import stat
import threading
import time

from . import client, model


def infer(pipe, cache, threads):
    from .engine import ParakeetOnnxSession, transcribe_encoded
    try:
        engine = ParakeetOnnxSession(cache, threads, 1)
        while True:
            audio = pipe.recv_bytes()
            if not audio:
                return
            try:
                pipe.send({"text": transcribe_encoded(engine, audio)})
            except (ValueError, RuntimeError) as exc:
                pipe.send({"error": str(exc)})
    finally:
        pipe.close()


class WarmWorker:
    def __init__(self, cache, threads, idle, target=infer):
        self.cache, self.threads, self.idle = cache, threads, idle
        self.target = target
        self.lock = threading.Lock()
        self.process = self.pipe = None
        self.last_used = 0.0

    def status(self):
        proc = self.process
        try:
            pid = proc.pid if proc and proc.is_alive() else None
        except ValueError:  # Inactivity cleanup may have just closed the process handle.
            pid = None
        return {"ready": True, "loaded": pid is not None, "pid": pid, "revision": model.REVISION}

    def stop(self):
        proc = self.process
        self.process = None
        if self.pipe:
            try:
                self.pipe.send_bytes(b"")
            except (OSError, EOFError):
                pass
            self.pipe.close()
            self.pipe = None
        if proc:
            proc.join(timeout=0.3)
            if proc.is_alive():
                proc.terminate()
            proc.join(timeout=3)
            if proc.is_alive():
                proc.kill()
                proc.join()
            proc.close()

    def unload_if_idle(self):
        if self.lock.acquire(blocking=False):
            try:
                if self.process and time.monotonic() - self.last_used >= self.idle:
                    self.stop()
            finally:
                self.lock.release()

    def transcribe(self, audio):
        with self.lock:
            if not self.process or not self.process.is_alive():
                self.stop()
                ctx = multiprocessing.get_context("spawn")
                self.pipe, other = ctx.Pipe()
                self.process = ctx.Process(target=self.target, args=(other, self.cache, self.threads),
                                           daemon=True)
                self.process.start()
                other.close()
            try:
                self.pipe.send_bytes(audio)
                if not self.pipe.poll(115):
                    raise TimeoutError("STT inference timed out")
                return self.pipe.recv()
            except (OSError, EOFError, TimeoutError):
                self.stop()
                raise RuntimeError("STT worker unavailable") from None
            finally:
                self.last_used = time.monotonic()


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        self.request.settimeout(120)
        try:
            data = client.read_frame(self.rfile, client.MAX_AUDIO)
            reply = self.server.worker.transcribe(data) if data else self.server.worker.status()
        except (ValueError, EOFError, RuntimeError, OSError) as exc:
            reply = {"error": str(exc)}
        try:
            client.write_frame(self.wfile, json.dumps(reply).encode())
        except OSError:
            pass


# Windows supports AF_UNIX on recent builds, but socketserver may omit this class.
class LocalServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    import socket
    address_family = getattr(socket, "AF_UNIX", None)
    daemon_threads = True

    def __init__(self, path, worker):
        self.worker = worker
        self.slots = threading.BoundedSemaphore(4)
        super().__init__(path, Handler)

    def process_request(self, request, address):
        if self.slots.acquire(blocking=False):
            super().process_request(request, address)
        else:
            self.shutdown_request(request)

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()

    def service_actions(self):
        self.worker.unload_if_idle()


def main():
    path = Path(os.environ.get("PARAKEET_SOCKET", client.SOCKET_PATH))
    cache = Path(os.environ.get("PARAKEET_CACHE_DIR", "/opt/data/cache/parakeet-stt"))
    model_dir = model.prepare(cache)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        if not stat.S_ISSOCK(path.stat().st_mode):
            raise RuntimeError("Unexpected file at STT socket path")
        path.unlink()
    worker = WarmWorker(model_dir, int(os.environ.get("PARAKEET_INTRA_THREADS", 4)),
                        float(os.environ.get("PARAKEET_IDLE_SECONDS", 120)))
    os.umask(0o007)
    with LocalServer(str(path), worker) as server:
        path.chmod(0o660)
        try:
            server.serve_forever()
        finally:
            with worker.lock:
                worker.stop()
            path.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
