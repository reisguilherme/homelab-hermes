import assert from "node:assert/strict";
import test from "node:test";
import { watchEvents } from "../src/api.ts";

test("retoma eventos do board pelo último cursor confirmado e encerra a conexão ao trocar de projeto", (t) => {
  const sockets = [];
  const pending = [];
  const status = [];
  let reloads = 0;
  class Socket {
    constructor(url) {
      this.url = url;
      sockets.push(this);
    }
    close() {
      this.closed = true;
      this.onclose?.();
    }
  }
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries({
    location: { origin: "https://kanban.greis.dev.br", protocol: "https:" },
    window: {
      setTimeout: (callback) => {
        pending.push(callback);
        return 0;
      },
    },
    WebSocket: Socket,
  })) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
    t.after(() => {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else delete globalThis[key];
    });
  }
  const stop = watchEvents(
    "kanban",
    "work-acme",
    () => {
      reloads++;
    },
    (open) => status.push(open),
  );
  const first = sockets[0];
  assert.equal(
    first.url.href,
    "wss://kanban.greis.dev.br/api/plugins/kanban/events?since=0&board=work-acme",
  );
  first.onopen();
  first.onmessage({ data: '{"id":8,"kind":"updated"}' });
  first.onmessage({ data: '{"id":8,"kind":"updated"}' });
  first.close();
  pending.shift()();
  assert.equal(sockets[1].url.searchParams.get("since"), "8");
  sockets[1].onopen();
  assert.equal(reloads, 3);
  assert.deepEqual(status, [true, false, true]);
  stop();
  assert.equal(sockets[1].closed, true);
  assert.deepEqual(pending, []);
});
