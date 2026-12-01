import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import {test} from "node:test";
import {MeetingDeleted, sendEvent, validateBoard} from "./protocol.mjs";
import {pcmWindows} from "../meeting-ingest-cli/ingest.mjs";

test("raw Unicode JSON signature and durable event ACK", async () => {
  const event = {event: "chunk", meeting_id: "a", seq: 0, title: "Reunião"};
  const secret = "chave para o teste";
  await sendEvent(event, secret, async (url, {headers, body}) => {
    assert.equal(headers["X-Request-ID"], "a:chunk:0");
    const hex = createHmac("sha256", secret).update(headers["X-Webhook-Timestamp"] + "." + body).digest("hex");
    assert.equal(headers["X-Webhook-Signature-V2"], "sha256=" + hex);
    assert.equal(body, JSON.stringify(event));
    return Response.json({...event, committed: true});
  });
  for (const mismatch of [{committed: false}, {seq: 1}, {event: "end"}, {meeting_id: "other"}]) {
    await assert.rejects(sendEvent(event, secret, async () => Response.json({...event, committed: true, ...mismatch})));
  }
});

test("PCM windows are independent, retain one second and skip overlap-only tails", async () => {
  async function windows(ms) {
    const source = Buffer.alloc(ms * 32);
    for (let i = 0; i < source.length; i++) source[i] = i % 249;
    const parts = [];
    for await (const part of pcmWindows([source.subarray(0,1234), source.subarray(1234)])) {
      assert.deepEqual(part.data, source.subarray(part.offset * 32, part.offset * 32 + part.data.length));
      parts.push([part.offset, part.data.length / 32]);
    }
    return parts;
  }
  assert.deepEqual(await windows(0), []);
  assert.deepEqual(await windows(10000), [[0,10000]]);
  assert.deepEqual(await windows(19000), [[0,10000], [9000,10000]]);
  assert.deepEqual(await windows(19001), [[0,10000], [9000,10000], [18000,1001]]);
});

test("board matches the declared domain", () => {
  validateBoard("work-cliente", "work");
  assert.throws(() => validateBoard("personal", "work"));
});

test("only a matching deletion receipt can release queued audio", async () => {
  const event = {meeting_id: "m", event: "end", seq: 4};
  const deleted = {...event, deleted: true};
  function replay(body, status = 410) {
    return sendEvent(event, "fixture", async () => Response.json(body, {status}));
  }
  await assert.rejects(replay(deleted), MeetingDeleted);
  for (const change of [{seq: 3}, {event: "chunk"}, {meeting_id: "other"}, {deleted: false}]) {
    await assert.rejects(replay({...deleted, ...change}), error => !(error instanceof MeetingDeleted));
  }
  await assert.rejects(replay(deleted, 503), error => !(error instanceof MeetingDeleted));
});
