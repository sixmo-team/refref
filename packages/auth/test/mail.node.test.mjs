import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import * as mail from "../src/mail.ts";

test("drain waits for render, delivery and nested work; failure exposes only a safe result", async () => {
  const render = Promise.withResolvers();
  const send = Promise.withResolvers();
  const nested = Promise.withResolvers();
  const logs = [];
  const inbox = [];
  const tasks = mail.mailTasks(async (kind, message) => {
    inbox.push([kind, message]);
    tasks.handler(nested.promise);
    await send.promise;
  }, (message) => logs.push(message));
  const link = "https://auth.example.test/action?token=private";
  tasks.enqueue("verification", "receiver@example.test", "Verify", link, () => render.promise);
  let done = false;
  const drained = tasks.drainMail().then(() => { done = true; });
  await setImmediate();
  assert.equal(done, false);
  assert.deepEqual(inbox, []);
  render.resolve("<p>Verify</p>");
  await setImmediate();
  assert.equal(done, false);
  assert.deepEqual(inbox, [["verification", { to: "receiver@example.test", subject: "Verify", link, html: "<p>Verify</p>" }]]);
  send.reject(new Error(`do-not-log ${link}`));
  await setImmediate();
  assert.equal(done, false);
  nested.resolve();
  await drained;
  tasks.enqueue("reset", "receiver@example.test", "Reset", link, () => { throw new Error(link); });
  await tasks.drainMail();
  assert.deepEqual(logs, ["Email delivery failed", "Email delivery failed"]);
});
