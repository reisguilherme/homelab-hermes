FROM nousresearch/hermes-agent:v1.0.8@sha256:9e2becbb852d515be0261ae813bffbfc5bd0389446e90e7518f93b4d58be90a0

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
