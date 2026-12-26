import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { listenPrivate } from "../apps/core/scripts/listeners.mjs";

// Real TCP listeners. No application import and no production address.
function service(t) {
  const server = createServer((_, reply) => reply.end("ok"));
  t.after(() => server.close());
  return {
    server,
    async listen(opts) {
      server.listen(opts);
      await once(server, "listening");
    },
    async close() {
      if (!server.listening) return;
      const stopped = once(server, "close");
      server.close();
      await stopped;
    },
  };
}
const host = "127.0.0.1";
const specs = (t) => Array.from({ length: 3 }, () => ({ app: service(t), host, port: 0 }));

for (const cancelAt of [-1, 0, 2]) {
  test(`cancellation at listener ${cancelAt + 1} never starts the worker or binds the next listener`, async t => {
    const listeners = specs(t);
    const cancellation = new AbortController();
    const events = [];
    if (cancelAt === -1) cancellation.abort();
    listeners.forEach(({ app }, index) => {
      app.server.once("listening", () => {
        events.push(`bound${index}`);
        if (index === cancelAt) cancellation.abort();
      });
    });
    await assert.rejects(listenPrivate(listeners, () => { events.push("worker"); }, async () => {
      events.push("closed");
    }, cancellation.signal), { name: "AbortError" });
    assert.deepEqual(events, [...["bound0", "bound1", "bound2"].slice(0, cancelAt + 1), "closed"]);
    assert.ok(listeners.every(({ app }) => !app.server.listening));
  });
}
for (const index of [0, 1, 2]) {
  test(`busy port ${index + 1} closes this group's sockets only; no worker starts`, async (t) => {
    const other = service(t);
    await other.listen({ host, port: 0 });
    const listeners = specs(t);
    listeners[index].port = other.server.address().port;
    let pools = 0;
    let starts = 0;
    await assert.rejects(listenPrivate(listeners, () => { starts++; }, async () => { pools++; }),
      { code: "EADDRINUSE" });
    assert.equal(starts, 0);
    assert.equal(pools, 1);
    assert.equal(other.server.listening, true);
    for (const { app } of listeners) assert.equal(app.server.listening, false);
  });
}

test("one pass starts after all listeners and drains before the pool closes exactly once", async (t) => {
  const listeners = specs(t);
  const lifecycle = [];
  const latch = Promise.withResolvers();
  const stop = await listenPrivate(listeners, () => {
    assert.ok(listeners.every(({ app }) => app.server.listening));
    lifecycle.push("worker");
    return async () => {
      await latch.promise;
      lifecycle.push("drained");
    };
  }, async () => {
    assert.ok(listeners.every(({ app }) => !app.server.listening));
    lifecycle.push("pool");
  });
  const closed = Promise.all([stop(), stop()]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(lifecycle, ["worker"]);
  latch.resolve();
  await closed;
  assert.deepEqual(lifecycle, ["worker", "drained", "pool"]);
});
