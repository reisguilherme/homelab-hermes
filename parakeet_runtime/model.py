"""Immutable model bundle used by the CPU worker."""
import hashlib
from pathlib import Path

REPO = "alefiury/parakeet-tdt-v3-ptBR-30s-onnx"
REVISION = "467eab0884532adfb9d532c074efa1230962ce34"
FILES = {
    "encoder-model.int8.onnx": "2c5ebaa2c0a67ef05cc20e794a0d61006d4733054d1f469b42c2a9aad0e40710",
    "decoder_joint-model.int8.onnx": "c6ff05fd0e7babc0fce036421d3cc7f979cb2e64e3a7afcab95b29b39bc03c5d",
    "nemo128.onnx": "a9fde1486ebfcc08f328d75ad4610c67835fea58c73ba57e3209a6f6cf019e9f",
    "vocab.txt": "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d",
}


def prepare(cache):
    # The legacy flat bundle can be mounted read-only for an offline cutover.
    if all((cache / name).is_file() for name in FILES):
        return verify(cache)
    from huggingface_hub import snapshot_download
    from huggingface_hub.errors import LocalEntryNotFoundError
    options = dict(repo_id=REPO, revision=REVISION, allow_patterns=list(FILES), cache_dir=str(cache), max_workers=1)
    try:
        root = Path(snapshot_download(**options, local_files_only=True))
        if not all((root / name).is_file() for name in FILES):
            root = Path(snapshot_download(**options))
    except LocalEntryNotFoundError:
        root = Path(snapshot_download(**options))
    return verify(root)


def verify(root):
    for name, expected in FILES.items():
        with (root / name).open("rb") as file:
            digest = hashlib.file_digest(file, "sha256").hexdigest()
        if digest != expected:
            raise ValueError(f"Incorrect SHA-256 for Parakeet model file {name}")
    return root
