import { expect, test } from "vitest";
import { SlotPool } from "../sessions/slot-pool.js";

test("a released slot stays reserved for its waiter until the waiter releases it", async () => {
  const pool = new SlotPool(1);
  const releaseFirst = await pool.acquire();
  const admitted: string[] = [];
  const waiting = pool.acquire().then((release) => {
    admitted.push("waiting");
    return release;
  });

  releaseFirst();
  const newcomer = pool.acquire().then((release) => {
    admitted.push("newcomer");
    return release;
  });

  const releaseWaiting = await waiting;
  expect(admitted).toEqual(["waiting"]);
  releaseWaiting();
  (await newcomer)();
  expect(admitted).toEqual(["waiting", "newcomer"]);
});
