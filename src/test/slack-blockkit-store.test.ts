import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { storedOfficeRecords, type OfficeScope } from "../office/scope.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";

interface Facts {
  office: { platform: "slack" | "telegram"; conversationId: string };
  installation: string;
  threadId?: string;
  kind: "shared";
  sessionKey: string;
}

function offices() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "blockkit-store-")));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, "state");
  const workspace = createWorkspace({ root: join(base, "workspace"), stateDir });
  const facts = new WeakMap<object, Facts>();
  const enter = storedOfficeRecords(
    stateDir,
    installSessionStorage,
    workspace,
  )((record: object) => facts.get(record));
  function work(
    conversationId: string,
    threadId?: string,
    platform: Facts["office"]["platform"] = "slack",
  ) {
    const record = {};
    facts.set(record, {
      office: { platform, conversationId },
      installation: "T1",
      threadId,
      kind: "shared",
      sessionKey: threadId ? `${conversationId}:${threadId}` : conversationId,
    });
    return record;
  }
  return { enter, work };
}

test("a confirmed tool post is owned only by its admitted office and thread", async () => {
  const { enter, work } = offices();
  await enter(work("C1", "10.0"), (scope) => {
    const store = scope.slackBlockKitStore();
    expect(store.channel).toBe("C1");
    expect(store.thread).toBe("10.0");
    store.confirmed("1.1");
    expect(store.owns("1.1")).toBe(true);
  });
  await enter(work("C1", "10.0"), (scope) =>
    expect(scope.slackBlockKitStore().owns("1.1")).toBe(true),
  );
  await enter(work("C1", "20.0"), (scope) =>
    expect(scope.slackBlockKitStore().owns("1.1")).toBe(false),
  );
  await enter(work("C1"), (scope) => expect(scope.slackBlockKitStore().owns("1.1")).toBe(false));
  await enter(work("C2", "10.0"), (scope) =>
    expect(scope.slackBlockKitStore().owns("1.1")).toBe(false),
  );
});

test("a store selects nothing and exists only for Slack offices", async () => {
  const { enter, work } = offices();
  await enter(work("C1"), (scope) => {
    const open = scope.slackBlockKitStore as (...args: unknown[]) => unknown;
    expect(() => open.call(scope, "C2")).toThrow();
  });
  await enter(work("100", undefined, "telegram"), (scope) =>
    expect(() => scope.slackBlockKitStore()).toThrow(),
  );
});

test("an expired or foreign work's store is refused", async () => {
  const { enter, work } = offices();
  let expired!: ReturnType<OfficeScope["slackBlockKitStore"]>;
  await enter(work("C1"), (scope) => {
    expired = scope.slackBlockKitStore();
  });
  expect(() => expired.owns("1.1")).toThrow();
  expect(() => expired.confirmed("1.1")).toThrow();

  let foreign!: ReturnType<OfficeScope["slackBlockKitStore"]>;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = enter(work("C1"), async (scope) => {
    foreign = scope.slackBlockKitStore();
    await held;
  });
  try {
    await enter(work("C1"), () => {
      expect(() => foreign.confirmed("2.2")).toThrow();
      expect(() => foreign.owns("2.2")).toThrow();
    });
  } finally {
    release();
    await first;
  }
});
