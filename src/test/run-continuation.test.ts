import { installSlackStartup } from "../runtime/slack-startup.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { connectOfficeRecords } from "../office/scope.js";
import { slackFileSource } from "./fixtures/admitted-file-work.js";
import { createAttachTool } from "../harness/tools/attach.js";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Api, Model, MutableModels } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { CompactionTask, ConversationBusy, LiveDoc } from "@earendil-works/pi-durable";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { MikanAgentSession } from "../harness/session.js";
import { MikanModels } from "../harness/models.js";
import { createOfficeAddress } from "../office/index.js";
import type { Office } from "../office/types.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { runtimeServices } from "./runtime-services.js";
import type { BindNoticeTarget, ConversationMessage, QueueOutcome } from "../runtime/types.js";
import { registeredSlackAddresses } from "../office/index.js";
import { storedOfficeRecords } from "../office/scope.js";
import {
  installSessionStorage,
  interruptedTranscripts,
  SessionStore,
} from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mikan-run-continuation-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function setup(conversation = "C123") {
  const models = MikanModels.create({ modelsJsonPath: join(dir, "models.json") });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  const model = faux.getModel() as Model<Api>;
  const office: Office = createWorkspace({
    root: join(dir, "workspace"),
    stateDir: join(dir, "state"),
  }).office(createOfficeAddress("slack", conversation));
  const started: Array<() => void> = [];
  const toolStarted = () => new Promise<void>((resolve) => started.push(resolve));
  const slow: ToolRegistration = {
    name: "slow",
    description: "Runs until aborted",
    parameters: Type.Object({}),
    execute: async (_params, _api, { abortSignal: signal }) => {
      started.shift()?.();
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
  return { faux, office, toolStarted, wrap, models };
}

async function interrupt(
  env: ReturnType<typeof setup>,
  keys: readonly string[],
  requestId?: string | ((key: string) => string),
): Promise<void> {
  const { faux, office, toolStarted } = env;
  const stores = await Promise.all(keys.map((key) => SessionStore.open(office, key)));
  faux.setResponses(
    keys.map(() => fauxAssistantMessage(fauxToolCall("slow", {}), { stopReason: "toolUse" })),
  );
  const runs = stores.map(async (store, index) => {
    const running = toolStarted();
    const run = env
      .wrap(store)
      .prompt("long work", {
        requestId: typeof requestId === "function" ? requestId(keys[index]!) : requestId,
      })
      .catch(() => undefined);
    await running;
    return { run };
  });
  const pending = await Promise.all(runs);
  await Promise.all(stores.map((store) => store.close()));
  await Promise.all(pending.map(({ run }) => run));
}

function scopes(workspace: Office["workspace"]) {
  return storedOfficeRecords(workspace.stateDir, installSessionStorage, workspace);
}
function startup(workspace: Office["workspace"]) {
  return registeredSlackAddresses(workspace, interruptedTranscripts, scopes(workspace));
}
async function collect<T>(items: AsyncIterable<T>) {
  const values: T[] = [];
  for await (const item of items) values.push(item);
  return values;
}

test("startup enumeration cannot switch installation or consume a foreign Office reference", async () => {
  const env = setup();
  env.office.ensure();
  const foreign = createWorkspace({
    root: join(dir, "foreign"),
    stateDir: join(dir, "foreign-state"),
  });
  const otherOffice = foreign.office(createOfficeAddress("slack", "OTHER"));
  otherOffice.ensure();
  await interrupt({ ...env, office: otherOffice }, ["OTHER"]);
  const enumerate = registeredSlackAddresses(
    env.office.workspace,
    (lookup) =>
      async function* (ref) {
        const office = lookup(ref);
        if (office) yield { sessionKey: office.address.conversationId };
      },
    scopes(env.office.workspace),
  );
  expect(await collect(Reflect.apply(enumerate, undefined, [foreign]))).toEqual([]);
  expect((await collect(enumerate())).map((record) => record.sessionKey)).toEqual(["C123"]);
  let read!: ReturnType<typeof interruptedTranscripts>;
  const own = registeredSlackAddresses(
    env.office.workspace,
    (lookup) => (read = interruptedTranscripts(lookup)),
    scopes(env.office.workspace),
  );
  await collect(own());
  const other = registeredSlackAddresses(foreign, () => read, scopes(foreign));
  expect(await collect(other())).toEqual([]);
  expect(await collect(read(otherOffice))).toEqual([]);
});

test("a replacement task under the same session key cannot resume using the original transcript pin", async () => {
  const env = setup();
  env.office.ensure();
  const key = "C123:1.000001";
  await interrupt(env, [key]);
  const source = startup(env.office.workspace);
  const [first] = await collect(source());
  expect(first).toBeDefined();
  const store = await SessionStore.open(env.office, key);
  env.faux.setResponses([fauxAssistantMessage("settled")]);
  await env.wrap(store).continueInterrupted();
  await store.close();
  await interrupt(env, [key]);
  const [second] = await collect(source());
  expect(second?.requestId).not.toBe(first!.requestId);
  const replacement = await SessionStore.open(env.office, key);
  env.faux.setResponses([fauxAssistantMessage("replacement")]);
  try {
    expect(await replacement.continueInterruptedRun(first!.pin)).toBeUndefined();
    expect(await replacement.continueInterruptedRun(second!.pin)).toBeDefined();
  } finally {
    await replacement.close();
  }
});

test.each([true, false])(
  "final office resume rechecks A while B held the barrier (replace A: %s)",
  async (replace) => {
    const env = setup();
    env.office.ensure();
    const keys = ["C123:1.000001", "C123:2.000002"];
    await interrupt(env, keys);
    const [pa, pb] = await collect(startup(env.office.workspace)());
    const a = await SessionStore.open(env.office, pa!.sessionKey),
      b = await SessionStore.open(env.office, pb!.sessionKey);
    try {
      const { harness, conversation } = await a.bindHarness({ models: env.models.models });
      await b.bindHarness({ models: env.models.models });
      const resume = vi.spyOn(harness, "resume").mockImplementation(() => {});
      const waiting = a.continueInterruptedRun(pa!.pin);
      await new Promise((resolve) => setImmediate(resolve));
      expect(resume).not.toHaveBeenCalled();
      if (replace)
        await harness.commit(async (tx) => {
          const live = await tx.doc(LiveDoc, conversation.id);
          const before = live.run!.taskId;
          delete live.run;
          await conversation.admit(tx, {
            type: "input",
            content: "replacement",
            requestId: "replacement",
          });
          const replacement = (await tx.doc(LiveDoc, conversation.id)).run;
          expect(replacement).toBeDefined();
          expect(replacement!.taskId).not.toBe(before);
        }, BACKGROUND_CONTEXT);
      expect(await pa!.withOffice((scope) => pa!.current(scope.sessionStorage()))).toBe(!replace);
      const result = await Promise.all([waiting, b.continueInterruptedRun(pb!.pin)]);
      expect(resume).toHaveBeenCalledTimes(replace ? 0 : 1);
      expect(result.map(Boolean)).toEqual([!replace, !replace]);
      if (replace) await expect(a.whenContinued()).rejects.toBeInstanceOf(ConversationBusy);
    } finally {
      await a.close();
      await b.close();
    }
  },
);

test("all tasks are pinned before enumeration yields its first transcript", async () => {
  const env = setup();
  env.office.ensure();
  const keys = ["C123:1.000001", "C123:2.000002"];
  await interrupt(env, keys);
  const source = startup(env.office.workspace)();
  const first = await source.next();
  if (first.done) throw Error("expected first transcript");
  const other = keys.find((key) => key !== first.value.sessionKey)!;
  const stores = await Promise.all(
    [first.value.sessionKey, other].map((key) => SessionStore.open(env.office, key)),
  );
  const [a, b] = stores.map((store) => env.wrap(store));
  env.faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
  await Promise.all([a!.continueInterrupted(), b!.continueInterrupted()]);
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall("slow", {}), { stopReason: "toolUse" }),
  ]);
  const started = env.toolStarted();
  const running = b!.prompt("replacement").catch(() => undefined);
  await started;
  try {
    const second = await source.next();
    if (second.done) throw Error("lost the original snapshot");
    expect(second.value.sessionKey).toBe(other);
    expect(
      await second.value.withOffice((scope) => second.value.current(scope.sessionStorage())),
    ).toBe(false);
    expect(await stores[1]!.continueInterruptedRun(second.value.pin)).toBeUndefined();
  } finally {
    b!.abort();
    await running;
    await source.return(undefined);
    await Promise.all(stores.map((store) => store.close()));
  }
});

test.each([
  "accepted",
  "resumed then aborted",
  "resumed without output",
  "viewer",
  "viewer refused",
  "native action",
  "full",
  "closed",
  "settled",
  "settled during notice",
  "refused at resume",
  "failed before resume",
] as const)("ready queue %s cannot substitute a Slack continuation or reply", async (scenario) => {
  const outcome = scenario === "full" || scenario === "closed" ? scenario : "accepted";
  const env = setup();
  env.office.ensure();
  const key = "C123:1.000001";
  const viewer = scenario === "viewer" || scenario === "viewer refused";
  const submission = viewer
    ? `slack:C123:viewer:${"a".repeat(64)}:${"b".repeat(32)}`
    : scenario === "native action"
      ? "slack:C123:action:trigger:viewer:123"
      : undefined;
  await interrupt(env, [key], submission);
  const workspace = createWorkspace({
    root: join(dir, "workspace"),
    stateDir: join(dir, "state"),
  });
  const commits: (() => Promise<void>)[] = [],
    messages: ConversationMessage[] = [],
    replies: string[] = [];
  let ready = async () => {};
  const bind: BindNoticeTarget = (inspect) => (actual) => {
    const route = inspect(actual);
    if (!route) return;
    return {
      kind: "shared",
      offer(commit) {
        commits.push(commit);
        return outcome;
      },
      reply: async (text) => {
        replies.push(route.sessionKey + ":" + text);
        if (scenario === "settled during notice") {
          const store = await SessionStore.open(env.office, key);
          try {
            env.faux.setResponses([fauxAssistantMessage("finished")]);
            await env.wrap(store).continueInterrupted();
          } finally {
            await store.close();
          }
        }
      },
    };
  };
  let admissions = 0;
  const options = {
    workspace,
    ...runtimeServices(workspace.stateDir),
    models: MikanModels.create({ modelsJsonPath: join(dir, "models.json") }),
    startupTranscripts: startup(workspace),
    slackStartup: {
      bind,
      install(fn: () => Promise<void>) {
        ready = fn;
      },
      admit(_id: string, offer: () => QueueOutcome) {
        const result = offer();
        if (result === "accepted") admissions++;
        return result;
      },
    },
  };
  const runtime = createConversationRuntime({
    ...options,
    runnerFactory: async () => ({
      compact: async () => {
        throw Error();
      },

      dispose: async () => {},
      syncChatHistory: async () => {
        throw Error("not transcript only");
      },
      run: async (message, responder) => {
        const launch = await new ActorExecutionResolver(undefined).resolve({
          address: message.address,
          projection: message.projection,
          userId: message.userId,
        });
        expect(launch.projection.readableConversationIds).toEqual([
          env.office.address.conversationId,
        ]);
        launch.release();
        expect(replies).toEqual(viewer ? [] : [key + ":Restarted; continuing"]);
        if (scenario === "failed before resume") throw new Error("before resume");
        if (scenario === "refused at resume" || scenario === "viewer refused") {
          await responder.respond("not proof of resume");
          return { stopReason: "stop" };
        }
        const store = await SessionStore.open(env.office, key);
        try {
          env.faux.setResponses([fauxAssistantMessage("finished")]);
          await env.wrap(store).continueInterrupted({ transcriptPin: message.transcriptPin });
        } finally {
          await store.close();
        }
        messages.push(message);
        if (scenario !== "resumed without output") await responder.respond("answer");
        return { stopReason: scenario === "resumed then aborted" ? "aborted" : "stop" };
      },
    }),
  });
  try {
    await Reflect.apply(ready, undefined, [key]);
    expect(commits).toEqual([]);
    await Promise.all([ready(), ready()]);
    if (scenario === "settled") {
      const store = await SessionStore.open(env.office, key);
      env.faux.setResponses([fauxAssistantMessage("finished")]);
      await env.wrap(store).continueInterrupted();
      await store.close();
    }
    expect(commits).toHaveLength(1);
    await Reflect.apply(commits[0]!, undefined, [{ sessionKey: "foreign" }]);
    expect(messages).toEqual([]);
    if (scenario === "failed before resume")
      await expect(commits[0]!()).rejects.toThrow("before resume");
    else await commits[0]!();
    await commits[0]!();
    if (
      scenario === "accepted" ||
      scenario === "native action" ||
      scenario === "viewer" ||
      scenario === "resumed then aborted" ||
      scenario === "resumed without output"
    ) {
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        address: env.office.address,
        sessionKey: key,
        threadTs: "1.000001",
      });
      expect(messages[0]).not.toHaveProperty("personal");
      expect(messages[0]).not.toHaveProperty("taskFence");
      expect(replies).toEqual(
        scenario === "viewer"
          ? []
          : scenario === "accepted" || scenario === "native action"
            ? [key + ":Restarted; continuing", key + ":answer"]
            : [key + ":Restarted; continuing"],
      );
      const delivered = messages[0]!;
      await expect(
        new ActorExecutionResolver(undefined).resolve({
          address: delivered.address,
          projection: delivered.projection,
          userId: delivered.userId,
        }),
      ).rejects.toThrow();
    } else {
      expect(messages).toEqual([]);
      expect(replies).toEqual(
        scenario === "settled during notice"
          ? [
              key + ":Restarted; continuing",
              key + ":Not resumed: that conversation already finished.",
            ]
          : scenario === "refused at resume" || scenario === "failed before resume"
            ? [
                key + ":Restarted; continuing",
                key + ":Not resumed: the interrupted run did not restart.",
              ]
            : [],
      );
    }
    expect(admissions).toBe(outcome === "accepted" ? 1 : 0);
  } finally {
    await runtime.shutdown();
  }
});
test.each(["accepted", "full", "closed", "settled"] as const)(
  "a second restart during one Slack generation reoffers only the pinned continuation (%s)",
  async (scenario) => {
    const env = setup();
    env.office.ensure();
    const key = "C123:1.000001";
    async function interruptGeneration(transcriptPin?: object) {
      const store = await SessionStore.open(env.office, key);
      const session = env.wrap(store);
      let began!: () => void;
      const started = new Promise<void>((resolve) => (began = resolve));
      env.faux.setResponses([
        async (_, options) => {
          began();
          await new Promise<void>((resolve) =>
            options?.signal?.addEventListener("abort", () => resolve()),
          );
          return fauxAssistantMessage("", { stopReason: "aborted" });
        },
      ]);
      const run = transcriptPin
        ? session.continueInterrupted({ transcriptPin })
        : session.prompt("long work", { requestId: "original" });
      const stopped = run.catch(() => undefined);
      await started;
      await store.close();
      await stopped;
    }
    async function finish(transcriptPin?: object) {
      const store = await SessionStore.open(env.office, key);
      try {
        env.faux.setResponses([fauxAssistantMessage("finished")]);
        await env.wrap(store).continueInterrupted({ transcriptPin });
        expect(await store.submissionByRequest("original")).toMatchObject({ status: "done" });
      } finally {
        await store.close();
      }
    }
    await interruptGeneration();
    const replies: string[] = [];
    const ids: string[] = [];
    const executions: number[] = [];
    for (const boot of [1, 2]) {
      const journal = startTurnJournal(join(dir, "journal.sqlite"), connectOfficeRecords);
      const commits: (() => Promise<void>)[] = [];
      let scan!: () => Promise<void>;
      installSlackStartup(
        async function* () {
          for await (const record of startup(env.office.workspace)()) {
            yield record;
            yield record;
          }
        },
        {
          bind: (inspect) => (actual) =>
            inspect(actual) && {
              kind: "shared",
              offer(commit) {
                commits.push(commit);
                return boot === 2 && (scenario === "closed" || scenario === "full")
                  ? scenario
                  : "accepted";
              },
              async reply(text) {
                replies.push(text);
              },
            },
          install: (ready) => {
            scan = ready;
          },
          admit(id, offer) {
            ids.push(id);
            return journal.admitNotice(id, offer);
          },
        },
        async (message) => {
          executions.push(boot);
          if (boot === 1) {
            await interruptGeneration(message.transcriptPin);
            return undefined;
          }
          await finish(message.transcriptPin);
          return "finished";
        },
      );
      try {
        await Promise.all([scan(), scan()]);
        if (boot === 2 && scenario === "settled") await finish();
        expect(commits).toHaveLength(1);
        await commits[0]!();
        await commits[0]!();
        if (boot === 2 && (scenario === "full" || scenario === "closed")) await finish();
      } finally {
        journal.close();
      }
    }
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(executions).toEqual(scenario === "accepted" ? [1, 2] : [1]);
    expect(replies).toEqual(
      scenario === "accepted" ? ["Restarted; continuing", "finished"] : ["Restarted; continuing"],
    );
  },
);

test("a run interrupted by a close continues in the same turn after reopening", async () => {
  const env = setup();
  await interrupt(env, ["C123:1.000001"]);

  expect(await SessionStore.continueInterrupted(env.office)).toEqual(["C123:1.000001"]);
  const store = await SessionStore.open(env.office, "C123:1.000001");
  let seen = "";
  env.faux.setResponses([
    (context) => {
      seen = JSON.stringify(context.messages);
      return fauxAssistantMessage("finished after the restart");
    },
  ]);
  const session = env.wrap(store);
  await session.continueInterrupted();
  await store.close();

  expect(seen).toContain("Tool slow was interrupted");
  expect(seen).not.toContain("Tool slow was aborted");
  expect(seen.match(/long work/g)).toHaveLength(1);
  expect(session.getLastRunStats().status).toBe("completed");
  expect((await SessionStore.inspectExecution(env.office, "C123:1.000001")).open).toBe(false);
});

test("a pinned restart and a later duplicate report the original model failure", async () => {
  const env = setup();
  const key = "C123:1.000001";
  const requestId = "original";
  env.office.ensure();
  await interrupt(env, [key], requestId);
  const [record] = await collect(startup(env.office.workspace)());
  const store = await SessionStore.open(env.office, key);
  try {
    const session = env.wrap(store);
    const before = env.faux.state.callCount;
    env.faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 bad request" }),
    ]);
    await session.continueInterrupted({ transcriptPin: record!.pin });
    expect(record!.resumed()).toBe(true);
    expect(session.lastRunMessages.at(-1)).toMatchObject({
      stopReason: "error",
      errorMessage: "400 bad request",
    });
    expect(session.getLastRunStats().status).toBe("failed");
    await session.prompt("changed text", { requestId });
    expect(session.getLastRunStats().status).toBe("failed");
    expect(session.lastRunMessages).toEqual([]);
    expect(env.faux.state.callCount - before).toBe(1);
  } finally {
    await store.close();
  }
});

test("a duplicate observes the original settlement if a sibling advances the office during auth", async () => {
  const env = setup("D1");
  const key = "D1:1";
  const requestId = "original";
  env.office.ensure();
  await interrupt(env, [key], requestId);
  const journal = startTurnJournal(join(dir, "check.sqlite"), scopes(env.office.workspace));
  try {
    const work = journal.start({
      platform: "slack",
      installation: "acme",
      privateOfficeId: "D1",
      ownerUserId: "one",
      privatePeerId: "one",
      occurrenceId: "check",
      replyThreadId: "2",
      encodedCause: "fixture",
    })!;
    await work.withOffice((scope) =>
      SessionStore.whileCheckingInterruption(scope.sessionStorage(), async () => {
        const store = await SessionStore.open(env.office, key);
        const sibling = await SessionStore.open(env.office, "D1:2");
        try {
          const session = env.wrap(store);
          const auth = env.models.getAuth.bind(env.models);
          vi.spyOn(env.models, "getAuth").mockImplementationOnce(async (model) => {
            const prior = await store.submissionByRequest(requestId);
            expect(prior?.status).toBe("placed");
            env.faux.setResponses([fauxAssistantMessage("sibling answer")]);
            await env.wrap(sibling).prompt("sibling");
            await vi.waitFor(async () =>
              expect(await store.submissionByRequest(requestId)).toMatchObject({
                id: prior!.id,
                status: "unanswered",
                reason: "faulted",
              }),
            );
            return auth(model);
          });
          await expect
            .soft(session.prompt("duplicate", { requestId }))
            .rejects.toThrow("Pi run failed: faulted");
          expect(session.getLastRunStats().status).toBe("failed");
          expect(session.lastRunMessages).toEqual([]);
        } finally {
          await Promise.all([store.close(), sibling.close()]);
        }
      }),
    );
  } finally {
    journal.close();
  }
});

test("redelivering an aborted request neither resumes nor cancels the interrupted successor", async () => {
  const env = setup();
  const key = "C123:1.000001";
  const first = await SessionStore.open(env.office, key);
  const prior = env.wrap(first);
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall("slow", {}), { stopReason: "toolUse" }),
  ]);
  const started = env.toolStarted();
  const run = prior.prompt("old", { requestId: "old" });
  await started;
  prior.abort();
  await run;
  await first.close();
  await interrupt(env, [key], "current");
  expect(await SessionStore.continueInterrupted(env.office)).toEqual([key]);
  const store = await SessionStore.open(env.office, key);
  try {
    const session = env.wrap(store);
    const before = env.faux.state.callCount;
    env.faux.setResponses([fauxAssistantMessage("current answer")]);
    await session.prompt("old", { requestId: "old" });
    expect(env.faux.state.callCount).toBe(before);
    expect(session.lastRunMessages).toEqual([]);
    expect(session.getLastRunStats().status).toBe("aborted");
    expect((await SessionStore.inspectExecution(env.office, key)).open).toBe(true);
    await session.prompt("current", { requestId: "current" });
    expect(session.getLastRunStats().status).toBe("completed");
    expect(JSON.stringify(session.lastRunMessages)).toContain("current answer");
  } finally {
    await store.close();
  }
});

test("a resumed Pi task cannot upload regenerated content after a lost ACK", async () => {
  const { office, wrap, faux } = setup("D1");
  const key = "D1:1";
  const { uploads: upload, listen, admit } = slackFileSource();
  const open = () => startTurnJournal(join(dir, "files.sqlite"), connectOfficeRecords);
  const admission = open();
  await admit(admission);
  admission.close();
  upload.mockRejectedValueOnce(Error("lost ACK"));
  let markAttempted!: () => void;
  const attempted = new Promise<void>((resolve) => {
    markAttempted = resolve;
  });
  const outcomes: string[] = [];
  async function boot(recovered: boolean) {
    const db = open();
    const [receipt] = db.recover();
    if (!receipt) throw Error("No recovered receipt");
    db.connectOutbox((await listen()).recovery);
    const { tool, setUploadFunction } = createAttachTool();
    const version = recovered ? "regenerated" : "first";
    setUploadFunction((_path, title, task) =>
      receipt.attachBytes(Buffer.from(version), "report.txt", title, task),
    );
    const replayable: typeof tool = {
      ...tool,
      replay: "safe",
      execute: async (args, api, ctx) => {
        try {
          return await tool.execute({ ...args, title: version }, api, ctx);
        } catch (error) {
          outcomes.push(String(error));
          if (!recovered) {
            markAttempted();
            await new Promise<void>((resolve) =>
              ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
            );
          }
          throw error;
        }
      },
    };
    return { db, work: receipt.anchor.workId, tools: [replayable] };
  }
  const call = () =>
    fauxAssistantMessage(fauxToolCall("attach", { path: "report.txt", label: "share" }), {
      stopReason: "toolUse",
    });
  let session = await SessionStore.open(office, key),
    fixture = await boot(false);
  try {
    faux.setResponses([call()]);
    const run = wrap(session)
      .prompt("share", { tools: fixture.tools, requestId: fixture.work })
      .catch(() => undefined);
    await attempted;
    await session.close();
    await run;
    fixture.db.close();
    fixture = await boot(true);
    await SessionStore.continueInterrupted(office);
    session = await SessionStore.open(office, key);
    let countAfterReplay: number | undefined;
    faux.setResponses([
      () => {
        countAfterReplay = upload.mock.calls.length;
        return call();
      },
      call(),
      fauxAssistantMessage("done"),
    ]);
    await wrap(session).continueInterrupted({ tools: fixture.tools });
    expect(outcomes).toEqual([
      expect.stringContaining("outcome unknown"),
      expect.stringContaining("changed on replay"),
    ]);
    expect(countAfterReplay).toBe(1);
    expect(upload).toHaveBeenCalledTimes(3);
  } finally {
    await session.close();
    fixture.db.close();
  }
});

test("every interrupted run of an office continues, even when another session sends first", async () => {
  const env = setup();
  await interrupt(env, ["C123:1.000001", "C123:2.000002"]);

  expect((await SessionStore.continueInterrupted(env.office)).toSorted()).toEqual([
    "C123:1.000001",
    "C123:2.000002",
  ]);
  const callsBefore = env.faux.state.callCount;
  env.faux.setResponses([
    fauxAssistantMessage("answer"),
    fauxAssistantMessage("answer"),
    fauxAssistantMessage("answer"),
  ]);
  const other = await SessionStore.open(env.office, "C123:3.000003");
  const first = await SessionStore.open(env.office, "C123:1.000001");
  const second = await SessionStore.open(env.office, "C123:2.000002");
  const otherRun = env.wrap(other).prompt("a new message elsewhere");
  const seen = await Promise.all(
    [first, second].map(async (store) => {
      const session = env.wrap(store);
      const answers: string[] = [];
      session.subscribe((event) => {
        if (event.type === "message_end" && event.message.role === "assistant") {
          answers.push(JSON.stringify(event.message.content));
        }
      });
      await session.continueInterrupted();
      return answers.join("");
    }),
  );
  await otherRun;
  await Promise.all([other, first, second].map((store) => store.close()));

  expect(seen).toEqual([expect.stringContaining("answer"), expect.stringContaining("answer")]);
  expect(env.faux.state.callCount - callsBefore).toBe(3);
});

async function leaveQueuedInput(env: ReturnType<typeof setup>, key: string) {
  const store = await SessionStore.open(env.office, key);
  const { conversation } = await store.bindHarness({ models: env.models.models });
  const model = env.faux.getModel();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  try {
    await conversation.configure(
      { model: { provider: model.provider, modelId: model.id } },
      BACKGROUND_CONTEXT,
    );
    env.faux.setResponses([
      async () => {
        await gate;
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 bad request" });
      },
    ]);
    const original = await conversation.submit(
      { type: "input", content: "first" },
      BACKGROUND_CONTEXT,
    );
    const queued = await conversation.submit(
      { type: "input", content: "second", requestId: "queued", whenBusy: "steer" },
      BACKGROUND_CONTEXT,
    );
    release();
    expect(await original.wait(BACKGROUND_CONTEXT)).toMatchObject({ reason: "model_error" });
    expect((await queued.status(BACKGROUND_CONTEXT)).status).toBe("queued");
    return queued.id;
  } finally {
    release();
    await store.close();
  }
}

test("a queued duplicate with no run is not settled or cancelled by redelivery", async () => {
  const env = setup();
  const key = "C123:1.000001";
  const id = await leaveQueuedInput(env, key);
  const store = await SessionStore.open(env.office, key);
  try {
    const before = env.faux.state.callCount;
    expect((await SessionStore.inspectExecution(env.office, key)).open).toBe(false);
    const session = env.wrap(store);
    await expect(session.prompt("duplicate", { requestId: "queued" })).rejects.toThrow(/queued/);
    expect(await store.submissionByRequest("queued")).toMatchObject({ id, status: "queued" });
    expect(env.faux.state.callCount).toBe(before);
  } finally {
    await store.close();
  }
});

test("redelivery follows the exact placed input after an earlier queued steer joins the run", async () => {
  const env = setup();
  const key = "C123:1.000001";
  await leaveQueuedInput(env, key);
  await interrupt(env, [key], "current");
  expect(await SessionStore.continueInterrupted(env.office)).toEqual([key]);
  const store = await SessionStore.open(env.office, key);
  try {
    const session = env.wrap(store);
    const before = env.faux.state.callCount;
    const input = await store.submissionByRequest("current");
    expect(input?.status).toBe("placed");
    expect((await store.submissionByRequest("queued"))?.status).toBe("placed");
    env.faux.setResponses([fauxAssistantMessage("joint answer")]);
    await session.prompt("duplicate", { requestId: "current" });
    expect(session.getLastRunStats().status).toBe("completed");
    expect(await store.submissionByRequest("current")).toMatchObject({
      id: input!.id,
      status: "done",
    });
    expect(env.faux.state.callCount - before).toBe(1);
  } finally {
    await store.close();
  }
});

test("a planned manual compaction without an input releases the office barrier", async () => {
  const env = setup();
  const key = "C123:1.000001";
  const other = "C123:2.000002";
  env.office.ensure();
  for (const name of [other, key]) {
    const store = await SessionStore.open(env.office, name);
    const { conversation } = await store.bindHarness({ models: env.models.models });
    await conversation.commit(
      (tx) =>
        tx.createTask(
          CompactionTask,
          { reason: "manual" },
          {
            ownership: { kind: "conversation" },
            background: name === other,
          },
        ),
      BACKGROUND_CONTEXT,
    );
    await store.close();
  }
  expect(await collect(startup(env.office.workspace)())).toEqual([]);
  expect(await SessionStore.continueInterrupted(env.office)).toEqual([key]);
  const store = await SessionStore.open(env.office, key);
  try {
    const { harness } = await store.bindHarness({ models: env.models.models });
    expect((await harness.inspect(BACKGROUND_CONTEXT)).submissions).toEqual([]);
    const started = vi.fn();
    const sibling = await SessionStore.open(env.office, other);
    const waiting = sibling.whenContinued().then(started);
    await sibling.close();
    expect(await store.continueInterruptedRun()).toBeUndefined();
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toHaveBeenCalledOnce();
    await waiting;
  } finally {
    await store.close();
  }
});

test("a pending duplicate joins the office barrier before waiting for settlement", async () => {
  const env = setup();
  await interrupt(env, ["C123:1.000001", "C123:2.000002"], (key) => key);
  await SessionStore.continueInterrupted(env.office);
  const other = await SessionStore.open(env.office, "C123:3.000003");
  const first = await SessionStore.open(env.office, "C123:1.000001");
  const second = await SessionStore.open(env.office, "C123:2.000002");
  let started = false;
  const waiting = other.whenContinued().then(() => (started = true));

  const before = env.faux.state.callCount;
  const session = env.wrap(first);
  const firstBound = session.prompt("duplicate", { requestId: "C123:1.000001" });
  await new Promise((resolve) => setImmediate(resolve));
  expect(started).toBe(false);
  expect(env.faux.state.callCount).toBe(before);
  env.faux.setResponses([fauxAssistantMessage("a"), fauxAssistantMessage("b")]);
  await Promise.all([firstBound, env.wrap(second).continueInterrupted(), waiting]);
  expect(started).toBe(true);
  expect(session.getLastRunStats().status).toBe("completed");
  expect(env.faux.state.callCount - before).toBe(2);
  await Promise.all([other, first, second].map((store) => store.close()));
});

test("a prompt waits for the office's interrupted runs before it starts the model", async () => {
  const env = setup();
  const store = await SessionStore.open(env.office, "C123:3.000003");
  let release!: () => void;
  const continued = new Promise<void>((resolve) => (release = resolve));
  const waited = vi.spyOn(store, "whenContinued").mockReturnValue(continued);
  env.faux.setResponses([fauxAssistantMessage("answer")]);
  const callsBefore = env.faux.state.callCount;

  const run = env.wrap(store).prompt("a new message");
  await vi.waitFor(() => expect(waited).toHaveBeenCalled());
  expect(env.faux.state.callCount).toBe(callsBefore);
  release();
  await run;
  await store.close();

  expect(env.faux.state.callCount).toBe(callsBefore + 1);
});

test("fresh work cannot wait on its own missing binding or displace the planned input", async () => {
  const env = setup();
  const key = "C123:1.000001";
  await interrupt(env, [key], "original");
  expect(await SessionStore.continueInterrupted(env.office)).toEqual([key]);
  const store = await SessionStore.open(env.office, key);
  try {
    const session = env.wrap(store);
    await expect(session.prompt("new", { requestId: "new" })).rejects.toBeInstanceOf(
      ConversationBusy,
    );
    expect(await store.submissionByRequest("new")).toBeUndefined();
    env.faux.setResponses([fauxAssistantMessage("original answer")]);
    await session.prompt("duplicate", { requestId: "original" });
    expect(session.getLastRunStats().status).toBe("completed");
  } finally {
    await store.close();
  }
});

test("stopping a fresh prompt at the office barrier leaves no durable input", async () => {
  const env = setup();
  const key = "C123:1.000001";
  await interrupt(env, [key]);
  expect(await SessionStore.continueInterrupted(env.office)).toEqual([key]);
  const first = await SessionStore.open(env.office, key);
  const other = await SessionStore.open(env.office, "C123:2.000002");
  try {
    const session = env.wrap(other);
    const waiting = vi.spyOn(other, "whenContinued");
    const run = session.prompt("cancel before submit", { requestId: "cancel" });
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
    session.abort();
    env.faux.setResponses([fauxAssistantMessage("resumed")]);
    await Promise.all([run, env.wrap(first).continueInterrupted()]);
    expect(session.getLastRunStats().status).toBe("aborted");
    expect(await other.submissionByRequest("cancel")).toBeUndefined();
    expect(await other.getEntries()).toEqual([]);
  } finally {
    await Promise.all([first.close(), other.close()]);
  }
});

test("an office that was not planned for continuation aborts its interrupted work when opened", async () => {
  const env = setup();
  await interrupt(env, ["C123:1.000001"]);

  const store = await SessionStore.open(env.office, "C123:1.000001");
  await store.close();

  expect(await SessionStore.continueInterrupted(env.office)).toEqual([]);
});

test("a duplicate observes Durable's abort even without a local stop", async () => {
  const env = setup();
  const key = "C123:1.000001";
  await interrupt(env, [key], "original");
  const store = await SessionStore.open(env.office, key);
  try {
    const session = env.wrap(store);
    const before = env.faux.state.callCount;
    await session.prompt("duplicate", { requestId: "original" });
    expect(session.getLastRunStats().status).toBe("aborted");
    expect(env.faux.state.callCount).toBe(before);
  } finally {
    await store.close();
  }
});

test("an office idle longer than the continuation window is not continued", async () => {
  const env = setup();
  await interrupt(env, ["C123:1.000001"]);
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  utimesSync(env.office.sessionsPath, old, old);

  expect(await SessionStore.continueInterrupted(env.office)).toEqual([]);
});

test.each(["D1", "D1:1"])(
  "the Slack startup scanner leaves a journal-owned interrupted DM %s to private recovery",
  async (key) => {
    const env = setup("D1");
    env.office.ensure();
    const open = () => startTurnJournal(join(dir, "owner.sqlite"), connectOfficeRecords);
    const initial = open();
    await slackFileSource().admit(initial);
    initial.close();
    const db = open();
    try {
      const work = db.recover()[0];
      if (!work) throw Error("missing receipt");
      await interrupt(env, [key], work.anchor.workId);
      const workspace = env.office.workspace;
      const enumerate = registeredSlackAddresses(
        workspace,
        (lookup) => interruptedTranscripts(lookup, db.ownsPrivateWork),
        scopes(workspace),
      );
      expect(await collect(enumerate())).toHaveLength(0);
      expect(await SessionStore.continueInterrupted(env.office)).toEqual([key]);
      const store = await SessionStore.open(env.office, key);
      try {
        env.faux.setResponses([fauxAssistantMessage("recovered")]);
        await env.wrap(store).continueInterrupted();
      } finally {
        await store.close();
      }
    } finally {
      db.close();
    }
  },
);

test("mixed Slack recovery waits for both bindings but only publishes the legacy pin", async () => {
  const env = setup("D1");
  env.office.ensure();
  await interrupt(env, ["D1", "D1:2"], (key) => (key === "D1" ? "private-work" : "legacy-work"));
  const workspace = env.office.workspace;
  const enumerate = registeredSlackAddresses(
    workspace,
    (lookup) => interruptedTranscripts(lookup, (work) => work === "private-work"),
    scopes(workspace),
  );
  const pins = await collect(enumerate());
  expect(pins.map((p) => p.sessionKey)).toEqual(["D1:2"]);
  const legacy = await SessionStore.open(env.office, "D1:2"),
    personal = await SessionStore.open(env.office, "D1");
  try {
    const before = env.faux.state.callCount;
    env.faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
    const a = env.wrap(legacy).continueInterrupted({ transcriptPin: pins[0]!.pin });
    await new Promise((resolve) => setImmediate(resolve));
    expect(env.faux.state.callCount).toBe(before);
    expect((await SessionStore.inspectExecution(env.office, "D1")).open).toBe(true);
    await Promise.all([a, env.wrap(personal).continueInterrupted()]);
    expect(pins[0]!.resumed()).toBe(true);
    expect(env.faux.state.callCount - before).toBe(2);
    for (const key of ["D1", "D1:2"])
      expect((await SessionStore.inspectExecution(env.office, key)).open).toBe(false);
  } finally {
    await legacy.close();
    await personal.close();
  }
});

test("a missing private binding times out mixed recovery without waking unbound work", async () => {
  const env = setup("D1");
  env.office.ensure();
  await interrupt(env, ["D1", "D1:2"], (key) => (key === "D1" ? "private-work" : "legacy-work"));
  const workspace = env.office.workspace;
  const enumerate = registeredSlackAddresses(
    workspace,
    (lookup) => interruptedTranscripts(lookup, (work) => work === "private-work"),
    scopes(workspace),
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pins = await collect(enumerate());
    expect(pins.map((p) => p.sessionKey)).toEqual(["D1:2"]);
    const legacy = await SessionStore.open(env.office, "D1:2");
    try {
      const { harness } = await legacy.bindHarness({ models: env.models.models });
      const resume = vi.spyOn(harness, "resume");
      const result = legacy.continueInterruptedRun(pins[0]!.pin);
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(61000);
      expect(await result).toBeUndefined();
      expect(resume).not.toHaveBeenCalled();
      expect(pins[0]!.resumed()).toBe(false);
      expect((await SessionStore.inspectExecution(env.office, "D1")).open).toBe(true);
    } finally {
      await legacy.close();
    }
  } finally {
    vi.useRealTimers();
  }
});

test("two journal-owned Slack sessions resume together without generic delivery or an unbound provider call", async () => {
  const env = setup("D1");
  env.office.ensure();
  const keys = ["D1", "D1:2"];
  await interrupt(env, keys, (key) => "work-" + key);
  const workspace = env.office.workspace;
  const enumerate = registeredSlackAddresses(
    workspace,
    (lookup) => interruptedTranscripts(lookup, (work) => work.startsWith("work-")),
    scopes(workspace),
  );
  expect(await collect(enumerate())).toEqual([]);
  const first = await SessionStore.open(env.office, keys[0]!),
    second = await SessionStore.open(env.office, keys[1]!);
  try {
    const before = env.faux.state.callCount;
    env.faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
    const original = await first.bindHarness({ models: env.models.models });
    const resume = vi.spyOn(original.harness, "resume");
    const a = first.continueInterruptedRun();
    await new Promise((resolve) => setImmediate(resolve));
    expect(resume).not.toHaveBeenCalled();
    await second.bindHarness({ models: env.models.models });
    const submissions = await Promise.all([a, second.continueInterruptedRun()]);
    const settled = await Promise.all(submissions.map((input) => input?.wait(BACKGROUND_CONTEXT)));
    expect(settled.map((input) => input?.requestId)).toEqual(keys.map((key) => "work-" + key));
    expect(resume).toHaveBeenCalledOnce();
    expect(env.faux.state.callCount - before).toBe(2);
  } finally {
    await first.close();
    await second.close();
  }
});

test("a timed out second DM binding signals recovery refusal to the first receipt without dispatch", async () => {
  const env = setup("D1");
  env.office.ensure();
  await interrupt(env, ["D1", "D1:2"], (key) => "work-" + key);
  const workspace = env.office.workspace;
  const enumerate = registeredSlackAddresses(
    workspace,
    (lookup) => interruptedTranscripts(lookup, (work) => work.startsWith("work-")),
    scopes(workspace),
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    expect(await collect(enumerate())).toEqual([]);
    const first = await SessionStore.open(env.office, "D1");
    try {
      const before = env.faux.state.callCount;
      const refused = vi.fn();
      let arrived!: () => void;
      const entered = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const original = first.continueInterruptedRun.bind(first);
      vi.spyOn(first, "continueInterruptedRun").mockImplementation(async () => {
        arrived();
        return original();
      });
      const run = env.wrap(first).continueInterrupted({
        taskFence: {
          instance: first.getSessionId(),
          workId: "work-D1",
          conversation: 1,
          current: () => true,
          claim: () => "refused",
          acknowledge: () => false,
          resume: true,
          onRecoveryRefused: refused,
        },
      });
      await entered;
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(61000);
      await run;
      expect(refused).toHaveBeenCalledOnce();
      expect(env.faux.state.callCount).toBe(before);
    } finally {
      await first.close();
    }
  } finally {
    vi.useRealTimers();
  }
});

test("a fresh sibling cannot wake unbound work after pinned recovery times out", async () => {
  const env = setup();
  env.office.ensure();
  const key = "C123:1.000001";
  await interrupt(env, [key], "pending");
  const calls = env.faux.state.callCount;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await collect(startup(env.office.workspace)());
    const sibling = await SessionStore.open(env.office, "C123:2.000002");
    try {
      env.faux.setResponses([fauxAssistantMessage("fresh")]);
      const waiting = vi.spyOn(sibling, "whenContinued");
      const fresh = env
        .wrap(sibling)
        .prompt("new", { requestId: "new" })
        .catch((error: unknown) => error);
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(61000);
      expect(await fresh).toBeInstanceOf(ConversationBusy);
      expect(await sibling.submissionByRequest("new")).toBeUndefined();
      expect((await SessionStore.inspectExecution(env.office, key)).open).toBe(true);
      expect(env.faux.state.callCount).toBe(calls);
    } finally {
      await sibling.close();
    }
  } finally {
    vi.useRealTimers();
  }
  const other = setup("C234");
  const unaffected = await SessionStore.open(other.office, "C234");
  try {
    other.faux.setResponses([fauxAssistantMessage("answer")]);
    await other.wrap(unaffected).prompt("new", { requestId: "other" });
    expect((await unaffected.submissionByRequest("other"))?.status).toBe("done");
  } finally {
    await unaffected.close();
  }
});

test.each(["fresh", "recovered"])(
  "a %s writer after a pinned timeout cannot wake a sibling on reopen",
  async (mode) => {
    const env = setup("D1");
    env.office.ensure();
    const keys = ["D1", "D1:2"];
    await interrupt(env, keys, (key) => "work-" + key);
    const workspace = env.office.workspace;
    const scan = registeredSlackAddresses(
      workspace,
      (lookup) => interruptedTranscripts(lookup, (work) => work === "work-D1"),
      scopes(workspace),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await collect(scan());
      await vi.advanceTimersByTimeAsync(61000);
    } finally {
      vi.useRealTimers();
    }
    const before = env.faux.state.callCount;
    const run = async () => {
      const store = await SessionStore.open(env.office, "D1");
      try {
        env.faux.setResponses([fauxAssistantMessage("unexpected")]);
        const session = env.wrap(store);
        if (mode === "recovered") await session.continueInterrupted();
        else await expect(session.prompt("new")).rejects.toBeInstanceOf(ConversationBusy);
        expect(await store.submissionByRequest("work-D1")).toMatchObject({ status: "placed" });
        expect((await SessionStore.inspectExecution(env.office, "D1:2")).open).toBe(true);
        expect(env.faux.state.callCount).toBe(before);
      } finally {
        await store.close();
      }
    };
    if (mode === "fresh") await run();
    else {
      const handle = {};
      await installSessionStorage(
        handle,
        () => env.office.sessionsPath,
        () => SessionStore.whileCheckingInterruption(handle, run),
      );
    }
    expect(await SessionStore.continueInterrupted(env.office)).toEqual([]);
    const [legacy] = await collect(scan());
    if (!legacy) throw Error("expected the original transcript");
    const personal = await SessionStore.open(env.office, "D1");
    const sibling = await SessionStore.open(env.office, legacy.sessionKey);
    try {
      env.faux.setResponses([
        fauxAssistantMessage("first"),
        fauxAssistantMessage("second"),
        fauxAssistantMessage("new"),
      ]);
      const session = env.wrap(personal);
      await Promise.all([
        session.continueInterrupted(),
        env.wrap(sibling).continueInterrupted({ transcriptPin: legacy.pin }),
      ]);
      expect(legacy.resumed()).toBe(true);
      await session.prompt("new", { requestId: "new" });
      expect((await personal.submissionByRequest("new"))?.status).toBe("done");
    } finally {
      await Promise.all([personal.close(), sibling.close()]);
    }
  },
);

test.each([false, true])(
  "refused remote attachment does not wake or strand sibling work (mixed: %s)",
  async (mixed) => {
    const env = setup("D1");
    env.office.ensure();
    await interrupt(env, mixed ? ["D1", "D1:2"] : ["D1"], (key) =>
      key === "D1" ? "missing-file" : "live-text",
    );
    const workspace = env.office.workspace;
    const enumerate = registeredSlackAddresses(
      workspace,
      (lookup) =>
        interruptedTranscripts(
          lookup,
          () => true,
          (work) => work === "missing-file",
        ),
      scopes(workspace),
    );
    const before = env.faux.state.callCount;
    expect(await collect(enumerate())).toEqual([]);
    expect(env.faux.state.callCount).toBe(before);
    if (!mixed) {
      expect(await SessionStore.continueInterrupted(env.office)).toEqual([]);
      return;
    }
    const sibling = await SessionStore.open(env.office, "D1:2");
    try {
      env.faux.setResponses([fauxAssistantMessage("text only")]);
      await sibling.bindHarness({ models: env.models.models });
      const resumed = await sibling.continueInterruptedRun();
      expect((await resumed?.wait(BACKGROUND_CONTEXT))?.requestId).toBe("live-text");
      expect(env.faux.state.callCount - before).toBe(1);
      expect((await SessionStore.inspectExecution(env.office, "D1")).open).toBe(false);
    } finally {
      await sibling.close();
    }
  },
);
