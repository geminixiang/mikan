import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";
import type { SlackSocketEventArgs } from "../adapters/slack/types.js";
import { isRecord } from "../unknown-values.js";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { Context, MutableModels } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { connectNativeReceipts } from "../adapters/native-receipts.js";
import type { ConnectNativeSource } from "../adapters/types.js";
import { createIdentity } from "../identity/index.js";
import type { Cause, VerifiedInteraction } from "../identity/types.js";
import { storedOfficeRecords } from "../office/scope.js";
import type { OfficeAddress } from "../office/types.js";
import { admittedWorkTools, admittedOwnerWork, cloudReadTools } from "../runtime/live-receipts.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import {
  installSessionStorage,
  personalToolInvocations,
  SessionStore,
} from "../sessions/session-store.js";
import { privateResponseParts } from "../adapters/response-parts.js";
import { disclosePrivateReply } from "../harness/tools/secret-redaction.js";
import { identityFixture } from "./identity-fixture.js";
import { createGlobalSettingsFile } from "../settings/index.js";
import type {
  ConversationContext,
  ConversationEvent,
  ConversationResponder,
  MessagingBot,
  MessagingInfo,
} from "../runtime/types.js";
import { MikanModels } from "../harness/models.js";
import { createOfficeAddress } from "../office/index.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { registeredScheduleFiles } from "./fixtures/registered-schedule-files.js";
import { runtimeServices } from "./runtime-services.js";
import { localRunnerFactory } from "./local-execution.js";
import { createWorkspace, settingsStore } from "./workspace-fixture.js";

const BUSY_TEXT = "busy-queue e2e: run `sleep 10`, then reply with this token: QA_BUSY_TOKEN";
const QUEUED_TEXT = "queue test: reply with this token directly: QA_QUEUED_TOKEN";
const testAddress = createOfficeAddress("slack", "C123");

let workingDir: string;
let conversationDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  workingDir = join(
    tmpdir(),
    `mikan-queued-provider-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const stateDir = join(workingDir, "state");
  mkdirSync(stateDir, { recursive: true });
  createGlobalSettingsFile(settingsStore(stateDir));
  const office = createWorkspace({ root: workingDir, stateDir }).office(testAddress);
  office.ensure();
  conversationDir = office.stateDir;
});

afterEach(() => {
  if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
});

const testPlatform: MessagingInfo = {
  name: "slack",
  formattingGuide: "",
  channels: [],
  users: [],
  trustModel: "membership",
};

const bot: MessagingBot = {
  start: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
  postMessage: vi.fn().mockResolvedValue("TS"),
  updateMessage: vi.fn().mockResolvedValue(undefined),
  conversationKindOf: () => "shared",
  getMessagingInfo: vi.fn().mockReturnValue(testPlatform),
};

function logMessage(entry: {
  ts: string;
  text: string;
  isMessagingBot: boolean;
  date: string;
}): void {
  appendFileSync(
    join(conversationDir, "log.jsonl"),
    `${JSON.stringify({ user: entry.isMessagingBot ? "bot" : "U1", userName: entry.isMessagingBot ? undefined : "alice", ...entry })}\n`,
    "utf-8",
  );
}

function makeResponder(onFinalResponse?: () => void): ConversationResponder {
  return {
    respond: vi.fn().mockResolvedValue(undefined),
    replaceResponse: vi.fn().mockImplementation(async () => onFinalResponse?.()),
    respondDiagnostic: vi.fn().mockResolvedValue(undefined),
    setTyping: vi.fn().mockResolvedValue(undefined),
    setWorking: vi.fn().mockResolvedValue(undefined),
    uploadFile: vi.fn().mockResolvedValue(undefined),
    deleteResponse: vi.fn().mockResolvedValue(undefined),
  };
}

function makeEventAndContext(
  ts: string,
  text: string,
  responder: ConversationResponder,
): { event: ConversationEvent; context: ConversationContext } {
  const event: ConversationEvent = {
    address: testAddress,
    type: "message",
    conversationKind: "shared",
    ts,
    user: "U1",
    text,
    sessionKey: "C123",
  };
  return {
    event,
    context: {
      address: testAddress,
      message: {
        address: testAddress,
        id: ts,
        sessionKey: "C123",
        conversationKind: "shared",
        userId: "U1",
        userName: "alice",
        text,
        attachments: [],
      },
      responder,
      platform: testPlatform,
    },
  };
}

function createFauxModels(): { models: MikanModels; faux: ReturnType<typeof fauxProvider> } {
  const stateDir = join(workingDir, "state");
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({
      llm: { provider: "faux", model: "faux-1", thinkingLevel: "off" },
      sandbox: { workspace: { doorPolicy: "trusted", layout: "full" } },
    }),
  );
  const models = MikanModels.create({ modelsJsonPath: join(stateDir, "models.json") });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  return { models, faux };
}

function userTextsOf(context: Context): string[] {
  return context.messages
    .filter((message) => message.role === "user")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
    );
}

describe("queued message provider context", () => {
  test("the queued turn's last provider-facing user message is the queued one", async () => {
    const { models, faux } = createFauxModels();
    const workspace = createWorkspace({ root: workingDir, stateDir: join(workingDir, "state") });
    const runtime = createConversationRuntime({
      models,
      ...runtimeServices(workspace.stateDir),
      runnerFactory: localRunnerFactory(workspace, models),
    });

    const captured: Context[] = [];
    let busyStarted = false;
    let releaseBusy!: () => void;
    const busyGate = new Promise<void>((resolve) => (releaseBusy = resolve));

    faux.setResponses([
      async (context) => {
        captured.push(structuredClone(context));
        busyStarted = true;
        await busyGate;
        return fauxAssistantMessage("QA_BUSY_TOKEN");
      },
      async (context) => {
        captured.push(structuredClone(context));
        return fauxAssistantMessage("QA_QUEUED_TOKEN");
      },
    ]);

    logMessage({
      ts: "1000.0003",
      text: BUSY_TEXT,
      isMessagingBot: false,
      date: "2026-05-01T00:00:02.000Z",
    });
    const busy = makeEventAndContext(
      "1000.0003",
      BUSY_TEXT,
      makeResponder(() =>
        logMessage({
          ts: "1000.0005",
          text: "QA_BUSY_TOKEN",
          isMessagingBot: true,
          date: "2026-05-01T00:00:12.000Z",
        }),
      ),
    );
    const busyRun = runtime.handleEvent(busy.event, bot, busy.context);
    await vi.waitFor(() => expect(busyStarted).toBe(true));

    logMessage({
      ts: "1000.0004",
      text: QUEUED_TEXT,
      isMessagingBot: false,
      date: "2026-05-01T00:00:03.000Z",
    });
    const queued = makeEventAndContext("1000.0004", QUEUED_TEXT, makeResponder());
    const queuedRun = runtime.handleEvent(queued.event, bot, queued.context);

    releaseBusy();
    await busyRun;
    await queuedRun;

    expect(captured).toHaveLength(2);
    const queuedTurnUserTexts = userTextsOf(captured[1]!);
    const lastUser = queuedTurnUserTexts.at(-1);
    expect(lastUser).toContain("QA_QUEUED_TOKEN");
    expect(lastUser).not.toContain("QA_BUSY_TOKEN");
    expect(queuedTurnUserTexts.filter((text) => text.includes(BUSY_TEXT))).toHaveLength(1);
  });
});

interface NativeDmMessage {
  office: OfficeAddress;
  user: string;
  occurrence: string;
  text: string;
}

async function sendNativeDm(
  submit: Awaited<ReturnType<typeof connectNativeReceipts>>,
  commits: (() => Promise<void>)[],
  { office, user, occurrence, text }: NativeDmMessage,
) {
  const replies: string[] = [];
  await submit(
    {
      office,
      user,
      peer: user,
      occurrence,
      installation: "fixture",
      kind: "direct",
      origin: "own_message",
    },
    {
      text,
      thread: null,
      materialize: async () => [],
      async reply(answer, confirm) {
        replies.push(answer);
        confirm?.({ channel: office.conversationId, message: `reply-${occurrence}` });
      },
    },
  );
  expect(commits).toHaveLength(1);
  await commits.shift()!();
  return replies;
}

test.each(["slack", "telegram"] as const)(
  "%s ordinary DM can look up its earlier tool result without running it again",
  async (platform) => {
    const { models, faux } = createFauxModels();
    const stateDir = join(workingDir, "state");
    const workspace = createWorkspace({ root: workingDir, stateDir });
    const journal = startTurnJournal(
      join(stateDir, "private-receipts.sqlite"),
      storedOfficeRecords(stateDir, installSessionStorage, workspace),
    );
    const result = "Fixture tally: 17 accepted, 3 need review.";
    const execute = vi.fn(async () => ({
      output: [{ type: "text" as const, text: result }],
      details: undefined,
    }));
    const commits: (() => Promise<void>)[] = [];
    let connect!: ConnectNativeSource;
    const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
      {
        models,
        ...runtimeServices(stateDir),
        runnerFactory: localRunnerFactory(workspace, models, [
          () => ({
            tools: [
              {
                name: "report",
                description: "Read the fixture tally",
                parameters: Type.Object({ label: Type.String() }),
                execute,
              },
            ],
            bindRun() {},
          }),
        ]),
      },
      (install) => {
        connect = (source) =>
          install({
            source,
            journal,
            queue: (commit) => commits.push(commit),
            ...createIdentity({
              evidence: source.evidence,
              hostRecords: journal.facts,
              clock: Date.now,
            }),
          });
      },
    );
    try {
      const submit = await connectNativeReceipts(connect, {
        platform,
        installation: "fixture",
        locate: async () => undefined,
      });
      let serial = 0;
      const say = async (employee: number, text: string) => {
        const channel = platform === "slack" ? `D${employee}` : String(employee);
        const user = platform === "slack" ? `U${employee}` : channel;
        const office = createOfficeAddress(platform, channel);
        workspace.office(office).ensure();
        const replies = await sendNativeDm(submit, commits, {
          office,
          user,
          occurrence: String(++serial),
          text,
        });
        return replies.at(-1);
      };
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("report", { label: "Read report" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(""),
      ]);
      await say(1, "查一下驗收結果");
      const followUp = async (employee: number, toolCallId: string) => {
        let lookup: string | undefined;
        let contextHasResult = false;
        faux.setResponses([
          ({ messages }) => {
            contextHasResult = JSON.stringify(messages).includes(result);
            return fauxAssistantMessage(
              fauxToolCall(
                "history",
                { label: "Read earlier session", action: "read", session: "current" },
                { id: toolCallId },
              ),
              { stopReason: "toolUse" },
            );
          },
          ({ messages }) => {
            const tool = messages.find(
              (message) => message.role === "toolResult" && message.toolCallId === toolCallId,
            );
            if (tool?.role !== "toolResult" || tool.isError)
              throw new Error("Missing successful history lookup");
            lookup = contentText(tool.content, "\n");
            const earlier = lookup.includes(result) ? result : undefined;
            return fauxAssistantMessage(
              earlier ? `Earlier result: ${earlier}` : "No earlier report in this DM.",
            );
          },
        ]);
        const reply = await say(employee, "剛才結果呢");
        expect(lookup).toBeDefined();
        return { lookup, reply, contextHasResult };
      };
      const own = await followUp(1, "same-dm-history");
      const other = await followUp(2, "other-dm-history");
      expect(own.lookup, "same DM history must contain the original tool result").toContain(result);
      expect(own.reply).toContain(`Earlier result: ${result}`);
      expect(own.contextHasResult).toBe(true);
      expect(other.contextHasResult).toBe(false);
      expect(other.lookup).not.toContain(result);
      expect(other.reply).toContain("No earlier report in this DM.");
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.shutdown();
      journal.close();
    }
  },
);

test("a personal reminder whose text is /new is sent to the model, not reset", async () => {
  const { models, faux } = createFauxModels();
  const stateDir = join(workingDir, "state");
  const workspace = createWorkspace({ root: workingDir, stateDir });
  const address = createOfficeAddress("slack", "D1");
  workspace.office(address).ensure();
  const journal = startTurnJournal(
    join(stateDir, "reminders.sqlite"),
    storedOfficeRecords(stateDir, installSessionStorage, workspace),
    undefined,
    undefined,
    { connectSchedules: registeredScheduleFiles(stateDir, "fixture", ["D1"]) },
  );
  const commits: (() => Promise<void>)[] = [];
  let connect!: ConnectNativeSource;
  let tick!: () => void;
  const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
    {
      ...runtimeServices(stateDir),
      models,
      personalTools: admittedWorkTools(journal, personalToolInvocations()),
      runnerFactory: localRunnerFactory(workspace, models),
    },
    (install) => {
      connect = (source) =>
        install({
          source,
          journal,
          ...createIdentity({
            evidence: source.evidence,
            hostRecords: journal.facts,
            clock: Date.now,
          }),
          queue: (commit) => commits.push(commit),
          installRegisteredTick: (registeredTick) => {
            tick = registeredTick;
          },
        });
    },
  );
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const delivered: string[] = [];
    const submit = await connectNativeReceipts(connect, {
      platform: "slack",
      installation: "fixture",
      locate: async (office, thread) => {
        expect([office, thread]).toEqual(["D1", null]);
        return {
          peer: "U1",
          async reply(answer, confirm) {
            delivered.push(answer);
            confirm?.({ channel: "D1", message: "1000.2" });
          },
        };
      },
    });
    const due = Date.now() + 60_000;
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("schedule_once", { text: "/new", at: new Date(due).toISOString() }),
        { stopReason: "toolUse" },
      ),
      ({ messages }) => {
        const result = messages.findLast((message) => message.role === "toolResult");
        expect(result?.role === "toolResult" && !result.isError).toBe(true);
        expect(result?.role === "toolResult" && contentText(result.content, "\n")).toContain(
          "Scheduled",
        );
        return fauxAssistantMessage("Reminder saved.");
      },
    ]);
    const nativeReplies = await sendNativeDm(submit, commits, {
      office: address,
      user: "U1",
      occurrence: "1000.1",
      text: "Set my reminder",
    });
    expect(nativeReplies).toEqual([expect.stringContaining("Reminder saved.")]);
    tick();
    expect(commits).toHaveLength(0);

    faux.setResponses([
      (context) => {
        expect(userTextsOf(context).at(-1)).toMatch(/: \/new$/);
        return fauxAssistantMessage("Time for your reminder.");
      },
    ]);
    vi.setSystemTime(due + 1);
    tick();
    expect(commits).toHaveLength(1);
    await commits.shift()!();
    expect(delivered).toEqual([expect.stringContaining("Time for your reminder.")]);
    tick();
    expect(commits).toHaveLength(0);
  } finally {
    vi.useRealTimers();
    await runtime.shutdown();
    journal.close();
  }
});

for (const platform of ["slack", "telegram"] as const) {
  test.each([false, true])(
    platform + " reports a job outcome once (restart during destination lookup: %s)",
    async (restart) => {
      const { models, faux } = createFauxModels();
      const stateDir = join(workingDir, "state");
      const workspace = createWorkspace({ root: workingDir, stateDir });
      const path = join(stateDir, "jobs.sqlite");
      const slack = platform === "slack";
      const channel = slack ? "D1" : "42";
      const peer = slack ? "U1" : channel;
      const thread = slack ? "100.1" : "topic-71";
      const occurrence = slack ? "100.2" : "81";
      const office = createOfficeAddress(platform, channel);
      workspace.office(office).ensure();
      const installation = "fixture";
      const key = channel + ":" + thread;
      await (await SessionStore.open(workspace.office(office), key)).close();
      const runnerFactory = vi.fn(localRunnerFactory(workspace, models));
      const command = "PRIVATE_INVENTORY_COMMAND";
      const answer = "Inventory analysis complete.";
      const prompts: string[] = [];
      faux.setResponses([
        (context) => {
          prompts.push(userTextsOf(context).at(-1) ?? "");
          return fauxAssistantMessage(answer);
        },
      ]);
      const openJobs = vi.fn((): never => {
        throw new Error("Unexpected job launch");
      });
      const replies: { epoch: number; destination: unknown[]; text: string }[] = [];
      let child: unknown;
      for (const epoch of [0, 1, 2]) {
        const journal = startTurnJournal(
          path,
          storedOfficeRecords(stateDir, installSessionStorage, workspace),
          undefined,
          SessionStore.settledAnswer,
          { disclosePrivateReply, planPrivateReply: privateResponseParts },
        );
        const commits: Promise<void>[] = [];
        let connect!: ConnectNativeSource;
        let tick!: () => void;
        const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
          {
            ...runtimeServices(stateDir),
            models,
            personalTools: admittedWorkTools(journal, personalToolInvocations(), openJobs),
            runnerFactory,
          },
          (install) => {
            connect = (source) =>
              install({
                source,
                journal,
                ...createIdentity({
                  evidence: source.evidence,
                  hostRecords: journal.facts,
                  clock: Date.now,
                }),
                queue: (commit) => commits.push(commit()),
                installRegisteredTick: (run) => {
                  tick = run;
                },
              });
          },
        );
        let release!: () => void;
        const lookup = new Promise<void>((resolve) => {
          release = resolve;
        });
        let enter!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        const locating = vi.fn();
        const cut = restart && epoch === 0;
        const db = new DatabaseSync(path, { readOnly: true });
        try {
          await connectNativeReceipts(connect, {
            platform,
            installation,
            async locate(target, parent, original) {
              locating(target, parent, original);
              enter();
              if (cut) await lookup;
              return {
                peer,
                async reply(text, confirm) {
                  replies.push({ epoch, destination: [target, parent, original], text });
                  confirm?.({ channel: target, message: slack ? "101.2" : "82" });
                },
              };
            },
          });
          if (epoch === 0) {
            const { identity, interaction } = identityFixture();
            const dm = interaction({ office, installation, user: peer, peer, occurrence });
            const parent = journal.start({
              platform,
              installation,
              privateOfficeId: channel,
              privatePeerId: peer,
              ownerUserId: peer,
              occurrenceId: occurrence,
              replyThreadId: thread,
              encodedCause: identity.persistenceFor(identity.attestDM(dm)).encodeCause(),
            })!;
            const engine = await parent.withOffice((scope) =>
              SessionStore.engineRegistration(scope.sessionStorage(), key),
            );
            expect(parent.attachEngine(engine!.instance, engine!.conversation)).toBe(true);
            const job = parent.registerJob(command)!;
            expect(parent.settle()).toBe(true);
            expect(job.complete({ status: "exited", exitCode: 17 })).toBe(true);
          }
          tick();
          expect(commits).toHaveLength(epoch === 0 || (epoch === 1 && restart) ? 1 : 0);
          if (cut) {
            await Promise.race([entered, ...commits]);
            expect(locating).toHaveBeenCalledWith(channel, thread, occurrence);
            expect(replies).toEqual([]);
            expect(prompts).toEqual([]);
          } else {
            await Promise.all(commits);
          }
          const rows = db
            .prepare(
              "SELECT j.child,t.settled,t.fence FROM personal_jobs j LEFT JOIN turns t ON t.work=j.child",
            )
            .all();
          if (epoch === 0) child = rows[0]?.child;
          expect(child).toEqual(expect.any(String));
          expect(rows).toEqual([
            {
              child,
              settled: cut ? null : expect.any(Number),
              fence: restart && epoch > 0 ? 1 : 0,
            },
          ]);
          if (restart)
            expect(
              db.prepare("SELECT work FROM pi_sessions WHERE work=?").get(String(child)),
            ).toBeUndefined();
          expect(db.prepare("SELECT id FROM replies").all()).toEqual([]);
          if (epoch === 2) expect(locating).not.toHaveBeenCalled();
        } finally {
          db.close();
          journal.close();
          release();
          await Promise.all(commits).finally(() => runtime.shutdown());
        }
      }
      if (restart) expect(runnerFactory).not.toHaveBeenCalled();
      expect(openJobs).not.toHaveBeenCalled();
      expect(prompts).toEqual(
        restart
          ? []
          : [
              expect.stringContaining(
                'Job PRIVATE_INVENTORY_COMMAND: {"status":"exited","exitCode":17}',
              ),
            ],
      );
      expect(replies).toEqual([
        {
          epoch: restart ? 1 : 0,
          destination: [channel, thread, occurrence],
          text: expect.any(String),
        },
      ]);
      const text = replies[0]!.text;
      expect(text).not.toContain(command);
      if (restart) {
        expect(text).toBe(
          "A background job exited with code 17. I couldn't confirm delivery of the follow-up analysis. Check the original conversation and results before running it again.",
        );
        expect(text).not.toContain(answer);
      } else {
        expect(text).toContain(answer);
      }
    },
  );
}

test.each(["login alone", "repeat login", "other tool first", "other tool last"])(
  "real Pi tool registration gates GitHub continuation: %s",
  async (mode) => {
    const { models, faux } = createFauxModels();
    const stateDir = join(workingDir, "state");
    const workspace = createWorkspace({ root: workingDir, stateDir });
    const address = createOfficeAddress("slack", "D1");
    workspace.office(address).ensure();
    const journal = startTurnJournal(
      join(stateDir, "github.sqlite"),
      storedOfficeRecords(stateDir, installSessionStorage, workspace),
    );
    let connect!: ConnectNativeSource,
      tick!: () => void,
      work = "";
    const commits: (() => Promise<void>)[] = [];
    const replies: string[] = [];
    const done = vi.fn();
    const ask = async (candidate: object) => {
      const prompt = admittedOwnerWork(journal, candidate)?.githubPrompt;
      if (!prompt) throw Error("no prompt");
      work = prompt.work;
      await prompt.send("https://example.invalid");
      return "Login sent";
    };
    const personal = admittedWorkTools(journal, personalToolInvocations(), undefined, ask);
    const packs: string[][] = [];
    const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
      {
        ...runtimeServices(stateDir),
        models,
        personalTools: (run) => {
          const tools = personal(run);
          packs.push(tools.map((t) => t.name));
          return tools;
        },
        runnerFactory: localRunnerFactory(workspace, models, [
          () => ({
            tools: [
              {
                name: "report",
                description: "Prior action",
                parameters: Type.Object({ label: Type.String() }),
                execute: async () => ({
                  output: [{ type: "text" as const, text: "Done" }],
                  details: undefined,
                }),
              },
            ],
            bindRun() {},
          }),
        ]),
      },
      (install) => {
        connect = (source) =>
          install({
            source,
            journal,
            ...createIdentity({
              evidence: source.evidence,
              hostRecords: journal.facts,
              clock: Date.now,
            }),
            queue: (fn) => commits.push(fn),
            installRegisteredTick: (fn) => {
              tick = fn;
            },
            pendingGitHub: () => [
              {
                version: "test",
                office: "D1",
                installation: "fixture",
                peer: "U1",
                thread: null,
                occurrence: "1000.1",
                work,
                done,
              },
            ],
            githubCurrent: () => true,
          });
      },
    );
    try {
      const submit = await connectNativeReceipts(connect, {
        platform: "slack",
        installation: "fixture",
        locate: async () => ({
          peer: "U1",
          reply: async (text, confirm) => {
            replies.push(text);
            confirm?.({ channel: "D1", message: "1001.2" });
          },
        }),
      });
      const offer = vi.fn(async () => {});
      faux.setResponses([
        ...(mode === "other tool first"
          ? [
              fauxAssistantMessage(fauxToolCall("report", { label: "Prior" }), {
                stopReason: "toolUse",
              }),
            ]
          : []),
        fauxAssistantMessage(fauxToolCall("request_github_login", {}), { stopReason: "toolUse" }),
        ...(mode === "repeat login"
          ? [
              fauxAssistantMessage(fauxToolCall("request_github_login", {}), {
                stopReason: "toolUse",
              }),
            ]
          : []),
        ...(mode === "other tool last"
          ? [
              fauxAssistantMessage(fauxToolCall("report", { label: "After" }), {
                stopReason: "toolUse",
              }),
            ]
          : []),
        fauxAssistantMessage("Waiting for confirmation"),
      ]);
      await submit(
        {
          office: address,
          user: "U1",
          peer: "U1",
          occurrence: "1000.1",
          installation: "fixture",
          kind: "direct",
          origin: "own_message",
        },
        {
          text: "Find my pending PRs",
          thread: null,
          materialize: async () => [],
          offerGitHubLogin: offer,
          reply: async (text, confirm) => {
            replies.push(text);
            confirm?.({ channel: "D1", message: "1000.2" });
          },
        },
      );
      await commits.shift()!();
      expect(offer).toHaveBeenCalledOnce();
      tick();
      if (mode.startsWith("other tool")) {
        expect(done).toHaveBeenCalledWith("unsafe");
        expect(commits).toHaveLength(0);
        return;
      }
      expect(done).toHaveBeenCalledWith("accepted");
      expect(commits).toHaveLength(1);
      faux.setResponses([
        (ctx) => {
          expect(userTextsOf(ctx).at(-1)).toContain("Find my pending PRs");
          expect(packs).toHaveLength(2);
          expect(packs[0]).toContain("request_github_login");
          expect(packs[1]).not.toContain("request_github_login");
          return fauxAssistantMessage("Resumed PR review.");
        },
      ]);
      await commits.shift()!();
      tick();
      expect(commits).toHaveLength(0);
      expect(replies.at(-1)).toContain("Resumed PR review.");
    } finally {
      await runtime.shutdown();
      journal.close();
    }
  },
);

async function approvalSlack() {
  const handlers = new Map<string, (args: SlackSocketEventArgs) => unknown>();
  const dispatch = vi.fn();
  const posted: { ts: string; text: string; blocks: unknown[] }[] = [];
  let serial = 0;
  const source = await listenSlackReceipts({
    current: () => true,
    installHost: {
      available: () => true,
      review: ({ manager }) => {
        const digest = (name: string) =>
          createHash("sha256")
            .update(readFileSync(join(workingDir, name)))
            .digest("hex");
        return {
          account: "test",
          generation: "1",
          label: "test",
          digest: digest(manager === "npm" ? "package-lock.json" : "uv.lock"),
          manifestDigest: digest(manager === "npm" ? "package.json" : "pyproject.toml"),
        };
      },
      dispatch,
    },
    socket: { on: (name, fn) => handlers.set(name, fn) },
    ordinaryAction: async () => {
      throw Error("Unexpected ordinary action");
    },
    web: {
      auth: { test: async () => ({ ok: true, team_id: "fixture", user_id: "bot" }) },
      conversations: {
        info: async ({ channel }) => ({
          ok: true,
          channel: { id: channel, is_im: true, user: "U1" },
        }),
      },
      users: {
        info: async () => ({
          ok: true,
          user: { id: "U1", team_id: "fixture", is_bot: false, is_app_user: false },
        }),
      },
      chat: {
        postMessage: async (input) => {
          const ts = "200." + String(++serial);
          if ("blocks" in input && Array.isArray(input.blocks) && typeof input.text === "string")
            posted.push({ ts, text: input.text, blocks: input.blocks });
          return { ok: true, channel: input.channel, ts };
        },
      },
    },
  });
  const ack = async () => {};
  const message = (ts: string) =>
    handlers.get("message")!({
      ack,
      body: { team_id: "fixture" },
      event: {
        type: "message",
        channel_type: "im",
        channel: "D1",
        ts,
        user: "U1",
        text: "Please set up the dependencies.",
      },
    });
  function click(index: number, actionIndex = index) {
    const msg = posted[index]!;
    const block = posted[actionIndex]?.blocks.at(-1);
    if (!isRecord(block) || !Array.isArray(block.elements) || !isRecord(block.elements[0]))
      throw Error("No button");
    return handlers.get("block_actions")!({
      ack,
      body: {
        type: "block_actions",
        team: { id: "fixture" },
        channel: { id: "D1" },
        user: { id: "U1" },
        message: msg,
        container: { channel_id: "D1", message_ts: msg.ts },
        actions: [{ ...block.elements[0], action_ts: "300." + String(actionIndex + 1) }],
      },
    });
  }
  return { source, dispatch, posted, message, click };
}

test("native install approval: Pi tasks, crossed taps, replay and a reopened journal", async () => {
  const { models, faux } = createFauxModels();
  const stateDir = join(workingDir, "state");
  const workspace = createWorkspace({ root: workingDir, stateDir });
  workspace.office(createOfficeAddress("slack", "D1")).ensure();
  const slack = await approvalSlack();
  const open = () =>
    startTurnJournal(
      join(stateDir, "approval.sqlite"),
      storedOfficeRecords(stateDir, installSessionStorage, workspace),
      slack.source.evidence,
    );
  const journal = open();
  const personal = admittedWorkTools(journal, personalToolInvocations());
  const commits: (() => Promise<void>)[] = [];
  const offices: (string | undefined)[] = [];
  const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
    {
      ...runtimeServices(stateDir),
      models,
      runnerFactory: localRunnerFactory(workspace, models),
      personalTools: (run) => {
        offices.push(admittedOwnerWork(journal, run)?.liveOffice);
        return personal(run);
      },
    },
    (install) =>
      install({
        source: slack.source,
        journal,
        ...createIdentity({
          evidence: slack.source.evidence,
          hostRecords: journal.facts,
          clock: Date.now,
        }),
        queue: (fn) => commits.push(fn),
      }),
  );
  async function ask(n: number, manager: string) {
    const control = manager === "ordinary";
    const call = control
      ? fauxToolCall("owner_button", { actionId: "install_confirm", text: "Confirm installation" })
      : fauxToolCall("propose_install", {
          manager,
          directory: ".",
          source: `https://us-central1-${manager === "npm" ? "npm" : "python"}.pkg.dev/acme-lab-1234/internal`,
        });
    faux.setResponses([
      fauxAssistantMessage(call, { stopReason: "toolUse" }),
      fauxAssistantMessage("Please review."),
    ]);
    await slack.message("100." + n);
    expect(commits).toHaveLength(1);
    await commits.shift()!();
    expect(slack.posted).toHaveLength(n);
  }
  try {
    for (const file of ["package.json", "package-lock.json", "pyproject.toml", "uv.lock"])
      writeFileSync(join(workingDir, file), file);
    await ask(1, "uv");
    await ask(2, "npm");
    await slack.click(0, 1);
    await slack.click(1, 0);
    expect(slack.dispatch).not.toHaveBeenCalled();
    await Promise.all([slack.click(0), slack.click(0)]);
    expect(slack.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ manager: "uv", occurrence: "100.1" }),
      expect.any(Object),
      expect.any(Function),
    );
    await slack.click(1);
    expect(slack.dispatch).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ manager: "npm", occurrence: "100.2" }),
      expect.any(Object),
      expect.any(Function),
    );
    await ask(3, "npm");
    writeFileSync(join(workingDir, "package.json"), "changed");
    await slack.click(2);
    writeFileSync(join(workingDir, "package.json"), "package.json");
    await slack.click(2);
    await ask(4, "uv");
    writeFileSync(join(workingDir, "uv.lock"), "changed");
    await slack.click(3);
    await ask(5, "ordinary");
    await slack.click(4);
    expect(commits).toHaveLength(1);
    faux.setResponses([fauxAssistantMessage("No installation.")]);
    await commits.shift()!();
    expect(offices).toEqual(["D1", "D1", "D1", "D1", "D1", undefined]);
    await ask(6, "npm");
    await slack.message("100.6");
    expect(commits).toHaveLength(0);
    expect(slack.dispatch).toHaveBeenCalledTimes(2);
  } finally {
    await runtime.shutdown();
    journal.close();
  }
  const reopened = open();
  try {
    expect(reopened.recorded("slack", "fixture", "D1", "slack:D1:100.6")).toBe(true);
    await slack.click(5);
    await slack.click(0);
    expect(slack.dispatch).toHaveBeenCalledTimes(2);
    expect(commits).toHaveLength(0);
  } finally {
    reopened.close();
  }
});

test("Pi limits repository lookup to the connected Slack DM turn", async () => {
  const { models, faux } = createFauxModels();
  const stateDir = join(workingDir, "state");
  const workspace = createWorkspace({ root: workingDir, stateDir });
  workspace.office(createOfficeAddress("slack", "D1")).ensure();
  const slack = await approvalSlack();
  const journal = startTurnJournal(
    join(stateDir, "lookup.sqlite"),
    storedOfficeRecords(stateDir, installSessionStorage, workspace),
    slack.source.evidence,
  );
  const engine = personalToolInvocations();
  const commits: (() => Promise<void>)[] = [];
  let linked = true;
  const name = "projects/acme-lab/locations/us-central1/repositories/tools";
  const readCloudRepository = vi.fn(
    async (_work: object, resource: string, _signal: AbortSignal, current: () => boolean) => {
      if (!current() || resource !== name) throw Error("Invalid read");
      return { name, format: "PYTHON" } as const;
    },
  );
  const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
    {
      ...runtimeServices(stateDir),
      models,
      runnerFactory: localRunnerFactory(workspace, models),
      personalTools: (run) =>
        cloudReadTools(run, journal, engine, {
          cloudReads: true,
          cloudAccount: () => (linked ? { generation: "one" } : undefined),
          readCloudRepository,
        }),
    },
    (install) =>
      install({
        source: slack.source,
        journal,
        ...createIdentity({
          evidence: slack.source.evidence,
          hostRecords: journal.facts,
          clock: Date.now,
        }),
        queue: (fn) => commits.push(fn),
      }),
  );
  const tool = "describe_gar_repository";
  const answers: string[] = [];
  const ask = fauxAssistantMessage(fauxToolCall(tool, { name }), { stopReason: "toolUse" });
  function answer({ messages }: Context) {
    const reply = messages.findLast((m) => m.role === "toolResult");
    if (reply?.role === "toolResult")
      answers.push(reply.isError ? "unavailable" : contentText(reply.content, "\n"));
    return fauxAssistantMessage("Done.");
  }
  try {
    faux.setResponses([ask, answer, ask, answer]);
    await slack.message("100.1");
    await commits.shift()!();
    linked = false;
    await slack.message("100.2");
    await commits.shift()!();
    expect(readCloudRepository).toHaveBeenCalledOnce();
    expect(answers).toEqual([JSON.stringify({ name, format: "PYTHON" }), "unavailable"]);
  } finally {
    await runtime.shutdown();
    journal.close();
  }
});
