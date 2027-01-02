import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
const { MessagingQueueMap } = await import(resolve("dist/adapters/shared.js"));
const queues = new MessagingQueueMap("bench");
const done = async () => {};
const turn = () => new Promise((r) => setImmediate(r));
for (let i = 0; i < 1000; i++) queues.get("warm").admit(done);
await turn();
global.gc();
const before = process.memoryUsage().heapUsed,
  t = performance.now();
for (let i = 0; i < 100000; i++) {
  queues.get("C1:" + i).admit(done);
  if (i % 1000 === 999) await turn();
}
const elapsed = performance.now() - t;
global.gc();
const retained = process.memoryUsage().heapUsed - before;
const close = performance.now();
await queues.close();
console.log(
  "unique",
  Math.round(elapsed),
  "ms",
  queues.queues.size,
  "retained",
  retained,
  "bytes",
  "close",
  Math.round((performance.now() - close) * 100) / 100,
  "ms",
);
const one = new MessagingQueueMap("one");
let count = 0;
const start = performance.now();
for (let i = 0; i < 50000; i++)
  one.get("same").admit(async () => {
    assert.equal(count++, i);
  });
await one.close();
assert.equal(count, 50000);
console.log("burst", Math.round(performance.now() - start), "ms");
