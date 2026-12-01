"""Small socket client. ONNX dependencies stay in the worker process."""
import argparse
import json
import os
from pathlib import Path
import socket
import struct

MAX_AUDIO = 24 * 1024 * 1024
MAX_RESPONSE = 2 * 1024 * 1024
SOCKET_PATH = "/run/parakeet/stt.sock"


def write_frame(stream, data):
    stream.write(struct.pack("!I", len(data)))
    stream.write(data)
    stream.flush()


def read_frame(stream, limit):
    header = stream.read(4)
    if len(header) != 4:
        raise EOFError("Incomplete STT message")
    size, = struct.unpack("!I", header)
    if size > limit:
        raise ValueError("STT message exceeds limit")
    data = stream.read(size)
    if len(data) != size:
        raise EOFError("Truncated STT message")
    return data


def request(audio, timeout=120):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(timeout)
        sock.connect(os.environ.get("PARAKEET_SOCKET", SOCKET_PATH))
        with sock.makefile("rwb") as stream:
            write_frame(stream, audio)
            reply = json.loads(read_frame(stream, MAX_RESPONSE))
    if "error" in reply:
        raise RuntimeError(reply["error"])
    return reply


def transcribe(path):
    with Path(path).open("rb") as file:
        audio = file.read(MAX_AUDIO + 1)
    if not 0 < len(audio) <= MAX_AUDIO:
        raise ValueError("Empty or oversized audio file")
    return request(audio)["text"]


def status():
    return request(b"", timeout=5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["status"])
    parser.parse_args()
    print(json.dumps(status()))
