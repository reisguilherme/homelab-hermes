"""PT-BR INT8 TDT decoder ported from homelab-overseer/asr-worker/server.py."""
from __future__ import annotations

from pathlib import Path
import re
import subprocess
from typing import Any

import numpy as np
import onnxruntime as ort

SAMPLE_RATE = 16_000
MAX_TOKENS_PER_STEP = 3
TDT_DURATIONS = (0, 1, 2, 3, 4)
DECODE_SPACE_RE = re.compile(r"^\s|\s\B|(\s)\b")


def load_vocab(vocab_path: Path) -> tuple[list[str], int]:
    """Load NeMo SentencePiece vocab.txt and return (tokens_by_id, blank_idx)."""
    content = vocab_path.read_text(encoding="utf-8")
    max_id = -1
    entries: list[tuple[str, int]] = []
    blank_idx: int | None = None

    for line in content.splitlines():
        clean = line.rstrip("\r\n")
        if not clean:
            continue
        parts = clean.rsplit(" ", 1)
        if len(parts) != 2:
            continue
        token, idx_str = parts
        try:
            idx = int(idx_str)
        except ValueError:
            continue
        if token == "<blk>":
            blank_idx = idx
        entries.append((token, idx))
        if idx > max_id:
            max_id = idx

    if blank_idx is None or max_id < 0:
        raise ValueError(f"Token <blk> ausente ou vocab inválido em {vocab_path}")

    vocab = [""] * (max_id + 1)
    for token, idx in entries:
        vocab[idx] = token.replace("\u2581", " ")
    return vocab, blank_idx


def decode_tokens_to_text(tokens: list[str]) -> str:
    joined = "".join(t.replace("\u2581", " ") for t in tokens)
    return DECODE_SPACE_RE.sub(lambda m: " " if m.group(1) else "", joined).strip()


def numpy_dtype_for_ort(ort_type: str) -> Any:
    if "int32" in ort_type:
        return np.int32
    if "int64" in ort_type:
        return np.int64
    return np.float32


class ParakeetOnnxSession:
    """Wraps preprocessor, encoder, and decoder_joint ONNX Runtime CPU sessions."""

    def __init__(self, model_dir: Path, intra_threads: int, inter_threads: int) -> None:
        self.model_dir = model_dir
        self.vocab, self.blank_idx = load_vocab(model_dir / "vocab.txt")
        self.vocab_size = len(self.vocab)

        opts_enc = ort.SessionOptions()
        opts_enc.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        opts_enc.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        opts_enc.intra_op_num_threads = max(1, intra_threads)
        opts_enc.inter_op_num_threads = max(1, inter_threads)

        opts_aux = ort.SessionOptions()
        opts_aux.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        opts_aux.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        opts_aux.intra_op_num_threads = max(1, min(2, intra_threads))
        opts_aux.inter_op_num_threads = 1

        providers = ["CPUExecutionProvider"]
        self.preprocessor = ort.InferenceSession(
            str(model_dir / "nemo128.onnx"), sess_options=opts_aux, providers=providers
        )
        self.encoder = ort.InferenceSession(
            str(model_dir / "encoder-model.int8.onnx"), sess_options=opts_enc, providers=providers
        )
        self.decoder_joint = ort.InferenceSession(
            str(model_dir / "decoder_joint-model.int8.onnx"), sess_options=opts_aux, providers=providers
        )

        dec_inputs = {inp.name: inp for inp in self.decoder_joint.get_inputs()}
        s1_shape = dec_inputs["input_states_1"].shape
        s2_shape = dec_inputs["input_states_2"].shape
        self.state1_shape = (int(s1_shape[0]), 1, int(s1_shape[2]))
        self.state2_shape = (int(s2_shape[0]), 1, int(s2_shape[2]))
        self.targets_dtype = numpy_dtype_for_ort(dec_inputs["targets"].type)
        self.target_len_dtype = numpy_dtype_for_ort(dec_inputs["target_length"].type)

        pre_inputs = {inp.name: inp for inp in self.preprocessor.get_inputs()}
        self.wave_len_dtype = numpy_dtype_for_ort(pre_inputs["waveforms_lens"].type)

        enc_inputs = {inp.name: inp for inp in self.encoder.get_inputs()}
        self.enc_len_dtype = numpy_dtype_for_ort(enc_inputs["length"].type)

    def create_decoder_state(self) -> tuple[np.ndarray, np.ndarray]:
        return (
            np.zeros(self.state1_shape, dtype=np.float32),
            np.zeros(self.state2_shape, dtype=np.float32),
        )

    def decode_step(
        self,
        prev_tokens: list[int],
        prev_state: tuple[np.ndarray, np.ndarray],
        encoder_step: np.ndarray,
    ) -> tuple[np.ndarray, tuple[np.ndarray, np.ndarray]]:
        target_token = prev_tokens[-1] if prev_tokens else self.blank_idx
        encoder_outputs = encoder_step[None, :, None].astype(np.float32, copy=False)
        targets = np.array([[target_token]], dtype=self.targets_dtype)
        target_length = np.array([1], dtype=self.target_len_dtype)

        outputs = self.decoder_joint.run(
            ["outputs", "output_states_1", "output_states_2"],
            {
                "encoder_outputs": encoder_outputs,
                "targets": targets,
                "target_length": target_length,
                "input_states_1": prev_state[0],
                "input_states_2": prev_state[1],
            },
        )
        logits = np.asarray(outputs[0]).reshape(-1)
        next_state = (np.asarray(outputs[1]), np.asarray(outputs[2]))
        return logits, next_state

    def decode_sequence(self, encodings: np.ndarray, encodings_len: int) -> str:
        prev_state = self.create_decoder_state()
        tokens: list[int] = []
        t = 0
        emitted_tokens = 0

        while t < encodings_len:
            probs, new_state = self.decode_step(tokens, prev_state, encodings[t])
            is_tdt = probs.shape[0] > self.vocab_size
            vocab_logits = probs[: self.vocab_size] if is_tdt else probs
            duration_logits = probs[self.vocab_size :] if is_tdt else None

            token = int(np.argmax(vocab_logits))
            if token != self.blank_idx:
                prev_state = new_state
                tokens.append(token)
                emitted_tokens += 1

            if duration_logits is not None:
                dur_idx = int(np.argmax(duration_logits))
                skip = TDT_DURATIONS[dur_idx] if dur_idx < len(TDT_DURATIONS) else 1
                if skip == 0 and (token == self.blank_idx or emitted_tokens >= MAX_TOKENS_PER_STEP):
                    skip = 1
                if skip > 0:
                    t += skip
                    emitted_tokens = 0
            else:
                if token == self.blank_idx or emitted_tokens >= MAX_TOKENS_PER_STEP:
                    t += 1
                    emitted_tokens = 0

        piece_tokens = [self.vocab[idx] for idx in tokens if 0 <= idx < self.vocab_size]
        return decode_tokens_to_text(piece_tokens)

    def transcribe_chunk(self, samples: np.ndarray) -> str:
        if samples.size < 160:
            return ""
        waveforms = samples.reshape(1, -1)
        waveforms_lens = np.array([samples.size], dtype=self.wave_len_dtype)
        features, features_lens = self.preprocessor.run(
            ["features", "features_lens"],
            {"waveforms": waveforms, "waveforms_lens": waveforms_lens},
        )
        enc_in_len = np.asarray(features_lens, dtype=self.enc_len_dtype)
        encoder_out, encoded_lengths = self.encoder.run(
            ["outputs", "encoded_lengths"],
            {"audio_signal": features, "length": enc_in_len},
        )
        # Transpose [batch, dim, time] -> [batch, time, dim]
        encodings = np.transpose(encoder_out, (0, 2, 1))
        enc_len = int(np.asarray(encoded_lengths).reshape(-1)[0])
        return self.decode_sequence(encodings[0], enc_len)


def split_points(samples):
    """Cut before 30s at the quietest 20 ms frame in the last eight seconds."""
    start = 0
    window = 30 * SAMPLE_RATE
    frame = SAMPLE_RATE // 50
    while len(samples) - start > window:
        begin = start + window - 8 * SAMPLE_RATE
        frames = samples[begin:start + window].reshape(-1, frame)
        energy = np.mean(frames * frames, axis=1)
        cut = begin + (int(np.argmin(energy)) + 1) * frame
        yield samples[start:cut]
        start = cut
    if start < len(samples):
        yield samples[start:]


def transcribe_encoded(engine, audio):
    # Decode from stdin only. Bound expansion before allocating the float waveform.
    limit_seconds = 30 * 60
    args = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin",
            "-protocol_whitelist", "pipe", "-i", "pipe:0", "-map", "0:a:0", "-vn",
            "-t", str(limit_seconds + 1), "-ac", "1", "-ar", str(SAMPLE_RATE),
            "-f", "s16le", "pipe:1"]
    try:
        decoded = subprocess.run(args, input=audio, capture_output=True, timeout=45)
    except subprocess.TimeoutExpired as exc:
        raise ValueError("Audio decoding timed out") from exc
    if decoded.returncode:
        raise ValueError("Invalid or unsupported audio")
    if len(decoded.stdout) > limit_seconds * SAMPLE_RATE * 2:
        raise ValueError("Audio duration exceeds 30 minutes")
    samples = np.frombuffer(decoded.stdout, dtype="<i2").astype(np.float32) / 32768
    return " ".join(filter(None, (engine.transcribe_chunk(part) for part in split_points(samples))))
