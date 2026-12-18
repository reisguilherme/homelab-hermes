FROM nousresearch/hermes-agent:v1.0.7@sha256:23c880e74ba785f7a6a39455a712bf2a1d4c798d63aa29034919a1464383c68f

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
