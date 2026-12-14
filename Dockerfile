FROM nousresearch/hermes-agent:v1.0.4@sha256:d4d5a7ccb8970eb225a094b96e310c3ab72f7ce271d79e9c54e91b5e7bf2bd7b

# Exercise the unmodified upstream resolver without network access or session data.
RUN cd /opt/hermes/scripts/whatsapp-bridge \
    && node --check bridge.js \
    && node --input-type=module -e "import assert from 'node:assert/strict'; \
        import {createVersionSelector,createCloseBackoff} from './bridge_helpers.js'; \
        const version=[2,3000,100]; \
        const select=createVersionSelector({override:version}); \
        assert.deepEqual((await select()).version,version); \
        const retry=createCloseBackoff(); \
        assert.ok(retry.onClose(405).delayMs < retry.onClose(405).delayMs);"
RUN ffmpeg -version >/dev/null
RUN /opt/hermes/.venv/bin/python -m ensurepip \
    && /opt/hermes/.venv/bin/python -m pip install --no-cache-dir --only-binary=:all: \
       numpy==2.5.5 onnxruntime==1.32.0 huggingface-hub==2.5.0

ENV PYTHONDONTWRITEBYTECODE=1
COPY meetings/ /opt/homeserver/meetings/
COPY parakeet_runtime/ /opt/homeserver/parakeet_runtime/
COPY profile/plugins/parakeet-stt/ /opt/homeserver/plugins/parakeet-stt/
COPY docker/meetings/prepare.py /opt/homeserver/prepare.py
# Hermes launches its CLI in an isolated interpreter that ignores PYTHONPATH.
RUN /opt/hermes/.venv/bin/python -c "from pathlib import Path; import site; (Path(site.getsitepackages()[0]) / 'homeserver-runtime.pth').write_text('/opt/homeserver\n')"
