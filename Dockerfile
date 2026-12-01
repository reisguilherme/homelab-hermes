FROM nousresearch/hermes-agent:v0.23.3@sha256:3e9fe4c6ef36490f43aa0d0d80f9df64e9c92a576eee3042f1a97c8813c05355

# Keep the native dashboard, gateway and WhatsApp supervisor from the pinned image.
COPY docker/hermes-whatsapp/patch_whatsapp_bridge.py /tmp/patch_whatsapp_bridge.py
RUN python3 /tmp/patch_whatsapp_bridge.py --source /opt/hermes/scripts/whatsapp-bridge/bridge.js --output /tmp/bridge.patched \
    && cp /tmp/bridge.patched /opt/hermes/scripts/whatsapp-bridge/bridge.js \
    && rm /tmp/bridge.patched /tmp/patch_whatsapp_bridge.py \
    && ffmpeg -version >/dev/null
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
