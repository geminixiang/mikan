import { expect, test } from "vitest";
import { executeTurnOutput, type Emit } from "../runtime/pi-turn-output.js";

test("a sibling execution cannot emit using a genuine active DM callback", async () => {
  let first!: Emit;
  let capture!: () => void;
  let finish!: () => void;
  const captured = new Promise<void>((resolve) => {
    capture = resolve;
  });
  const release = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const alice = executeTurnOutput(
    () => true,
    async (emit) => {
      first = emit;
      capture();
      await release;
      await emit({ kind: "partial", text: "private A" });
    },
  );
  await captured;
  const other = await executeTurnOutput(
    () => true,
    async (emit) => {
      await first({ kind: "partial", text: "injected" });
      await emit({ kind: "partial", text: "private B" });
    },
  );
  finish();
  expect([await alice, other]).toEqual(["private A", "private B"]);
});
test("discard address/session selectors and fenced emits", async () => {
  let live = true;
  const result = await executeTurnOutput(
    () => live,
    async (emit) => {
      await Reflect.apply(emit, undefined, [{ kind: "answer", text: "bad", session: "B" }]);
      await Reflect.apply(emit, undefined, [{ kind: "answer", text: "bad2" }, "other address"]);
      await emit({ kind: "partial", text: "safe" });
      live = false;
      await emit({ kind: "partial", text: "retired" });
    },
  );
  expect(result).toBe("safe");
});
