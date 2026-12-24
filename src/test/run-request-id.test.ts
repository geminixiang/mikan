import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Api, Model, MutableModels } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { MikanAgentSession } from "../harness/session.js";
import { MikanModels } from "../harness/models.js";
import { createOfficeAddress } from "../office/index.js";
import type { Office } from "../office/types.js";
import { SessionStore, installSessionStorage } from "../sessions/session-store.js";
import { storedOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { createWorkspace } from "./workspace-fixture.js";

const KEY = "C123:1.000001";
const REQUEST = "slack:C123:1.000001";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mikan-run-request-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const models = MikanModels.create({ modelsJsonPath: join(dir, "models.json") });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  const model = faux.getModel() as Model<Api>;
  const office: Office = createWorkspace({
    root: join(dir, "workspace"),
    stateDir: join(dir, "state"),
  }).office(createOfficeAddress("slack", "C123"));
  let toolStarted!: () => void;
  const started = new Promise<void>((resolve) => (toolStarted = resolve));
  const slow: ToolRegistration = {
    name: "slow",
    description: "Runs until aborted",
    parameters: Type.Object({}),
    execute: async (_params, _api, { abortSignal: signal }) => {
      toolStarted();
      await new Promise((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      );
      return { output: [{ type: "text", text: "never" }], details: undefined };
    },
  };
  const wrap = (store: SessionStore) =>
    new MikanAgentSession({
      model,
      models,
      sessionStore: store,
      tools: [slow],
      thinkingLevel: "off",
      systemPrompt: "prompt",
      settings: { compaction: { enabled: false } },
    });
  return { faux, office, started, wrap };
}

test("an input submitted twice under one request ID is answered once", async () => {
  const { faux, office, wrap } = setup();
  faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
  const store = await SessionStore.open(office, KEY);
  const session = wrap(store);

  await session.prompt("hello", { requestId: REQUEST });
  await session.prompt("hello", { requestId: REQUEST });
  const entries = await store.getEntries();
  await store.close();

  expect(faux.state.callCount).toBe(1);
  expect(JSON.stringify(entries).match(/hello/g)).toHaveLength(1);
  expect(session.getLastRunStats().status).toBe("completed");
});

test("a thread ID read from chat cannot open a transcript even with exact Pi coordinates", async () => {
  const { office, wrap, faux } = setup();
  const journal = startTurnJournal(
    join(dir, "chat.sqlite"),
    storedOfficeRecords(office.workspace.stateDir, installSessionStorage, office.workspace),
  );
  const parent = await SessionStore.open(office, KEY);
  try {
    faux.setResponses([fauxAssistantMessage("transcript-only answer")]);
    await wrap(parent).prompt("parent", { requestId: REQUEST });
    const ts = (await parent.getEntries()).at(-1)!.id,
      threadTs = parent.getSessionId();
    const date = "2026-01-01T12:00:00.000Z";
    office.ensure();
    appendFileSync(
      office.logPath,
      JSON.stringify({
        ts,
        threadTs,
        date,
        user: "user-a",
        displayName: "Alice",
        isMessagingBot: false,
        text: "public reply",
        sessionKey: KEY,
        attachments: [{ workspaceFile: "private-ref" }],
      }) + "\n",
    );
    const receipt = {
      platform: "slack",
      installation: "acme",
      privateOfficeId: "C123",
      ownerUserId: "one",
      privatePeerId: "one",
      occurrenceId: "reader",
      replyThreadId: null,
      encodedCause: "fixture",
    };
    const reader = journal.start(receipt)!;
    const [line] = await reader.withOffice((scope) => scope.chat.read({ offset: 0, limit: 1 }));
    expect(line).toEqual({
      ts,
      threadTs,
      date,
      user: "user-a",
      displayName: "Alice",
      isMessagingBot: false,
      text: "public reply",
    });
    expect(Object.isFrozen(line)).toBe(true);
    const child = journal.start({
      ...receipt,
      occurrenceId: "unregistered",
      replyThreadId: line!.threadTs!,
    })!;
    const key = `C123:${line!.threadTs}`;
    expect(child.forkPoint()).toBeUndefined();
    await child.withOffice(async (scope) => {
      await expect(
        SessionStore.forkRegistered(scope.sessionStorage(), key, {
          parentInstance: line!.threadTs!,
          entryId: line!.ts!,
        }),
      ).rejects.toThrow("Foreign transcript fork");
    });
    expect(await SessionStore.exists(office, key)).toBe(false);
  } finally {
    await parent.close();
    journal.close();
  }
});

test("the confirmed reply pins its own settled Pi submission, not the later transcript head", async () => {
  const { faux, office, wrap } = setup();
  const journal = startTurnJournal(
    join(dir, "forks.sqlite"),
    storedOfficeRecords(office.workspace.stateDir, installSessionStorage),
    undefined,
    SessionStore.settledAnswer,
  );
  const store = await SessionStore.open(office, KEY);
  try {
    const receipt = {
      platform: "slack",
      installation: "acme",
      privateOfficeId: "C123",
      ownerUserId: "one",
      privatePeerId: "one",
      occurrenceId: "origin",
      replyThreadId: "1.000001",
      encodedCause: "fixture",
    };
    const parent = journal.start(receipt)!;
    await parent.withOffice(async (scope) => {
      const engine = await SessionStore.engineRegistration(scope.sessionStorage(), KEY);
      expect(engine).toBeDefined();
      parent.attachEngine(engine!.instance, engine!.conversation);
    });
    const session = wrap(store);
    faux.setResponses([
      fauxAssistantMessage("registered answer"),
      fauxAssistantMessage("sibling answer"),
    ]);
    await session.prompt("first", { requestId: parent.anchor.workId });
    const exact = (await store.getEntries()).at(-1)!.id;
    await session.prompt("later", { requestId: "other-work" });
    expect((await store.getEntries()).at(-1)!.id).not.toBe(exact);
    await parent.captureAnswer();
    parent.settle("registered answer");
    await journal.connectOutbox(undefined).send(parent.replyId, async (_, confirm) => {
      confirm?.({ channel: "C123", message: "platform-confirmed" });
    });
    const child = journal.start({
      ...receipt,
      occurrenceId: "child",
      replyThreadId: "platform-confirmed",
    })!;
    const point = child.forkPoint()!;
    expect(point).toEqual({ parentInstance: store.getSessionId(), entryId: exact });
    const key = "C123:platform-confirmed";
    await child.withOffice(async (scope) => {
      await expect(
        SessionStore.forkRegistered(scope.sessionStorage(), key, {
          ...point,
          entryId: (await store.getEntries()).at(-1)!.id,
        }),
      ).rejects.toThrow();
      await expect(
        SessionStore.forkRegistered(scope.sessionStorage(), KEY, point),
      ).rejects.toThrow();
      await SessionStore.forkRegistered(scope.sessionStorage(), key, point);
    });
    const entries = JSON.stringify((await SessionStore.sessionEntries(office, key)) ?? []);
    expect(entries).toContain("registered answer");
    expect(entries).not.toContain("sibling answer");
    const branch = await SessionStore.open(office, key);
    try {
      faux.setResponses([fauxAssistantMessage("branch-only answer")]);
      await wrap(branch).prompt("branch-only question", { requestId: "branch-question" });
      expect(JSON.stringify(await store.getEntries())).not.toContain("branch-only");
    } finally {
      await branch.close();
    }
    const next = journal.start({
      ...receipt,
      occurrenceId: "next",
      replyThreadId: "platform-confirmed",
    })!;
    await next.withOffice(async (scope) => {
      expect(
        await SessionStore.forkRegistered(scope.sessionStorage(), key, next.forkPoint()!),
      ).toBe(false);
    });
    const reopened = JSON.stringify(await SessionStore.sessionEntries(office, key));
    expect(reopened).toContain("branch-only answer");
    expect(reopened).not.toContain("sibling answer");
  } finally {
    await store.close();
    journal.close();
  }
});

test("a session knows the request IDs it admitted", async () => {
  const { faux, office, wrap } = setup();
  expect(await SessionStore.hasRequest(office, KEY, REQUEST)).toBe(false);
  faux.setResponses([fauxAssistantMessage("answer")]);
  const store = await SessionStore.open(office, KEY);
  await wrap(store).prompt("hello", { requestId: REQUEST });
  await store.close();

  expect(await SessionStore.hasRequest(office, KEY, REQUEST)).toBe(true);
  expect(await SessionStore.hasRequest(office, KEY, "slack:C123:2.000002")).toBe(false);
  expect(await SessionStore.hasRequest(office, "C123:2.000002", REQUEST)).toBe(false);
});

test("a duplicate of the input an interrupted run is answering continues that run", async () => {
  const { faux, office, started, wrap } = setup();
  faux.setResponses([fauxAssistantMessage(fauxToolCall("slow", {}), { stopReason: "toolUse" })]);
  const first = await SessionStore.open(office, KEY);
  const interrupted = wrap(first)
    .prompt("long work", { requestId: REQUEST })
    .catch(() => undefined);
  await started;
  await first.close();
  await interrupted;

  expect(await SessionStore.continueInterrupted(office)).toEqual([KEY]);
  const store = await SessionStore.open(office, KEY);
  let seen = "";
  faux.setResponses([
    (context) => {
      seen = JSON.stringify(context.messages);
      return fauxAssistantMessage("finished after the restart");
    },
  ]);
  const session = wrap(store);
  await session.prompt("long work", { requestId: REQUEST });
  await store.close();

  expect(seen).toContain("Tool slow was interrupted");
  expect(seen).not.toContain("Tool slow was aborted");
  expect(seen.match(/long work/g)).toHaveLength(1);
  expect(session.getLastRunStats().status).toBe("completed");
});
