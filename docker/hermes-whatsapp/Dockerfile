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
