import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SlackMessagingBot } from "../adapters/slack/bot.js";
import type { SlackRawMessage, SlackSocketEventArgs } from "../adapters/slack/types.js";
import * as log from "../log.js";
import { createOfficeAddress } from "../office/index.js";
import { officeInstallations } from "../office/installations.js";
import type { Workspace } from "../office/types.js";
import type { MessagingEventHandler } from "../runtime/types.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createGlobalSettingsFile } from "../settings/index.js";
import { SLACK_TIER_LIMITS, fakeSlackWorkspace } from "./fixtures/fake-slack-workspace.js";
import { slackTestIntake } from "./fixtures/slack-intake.js";
import { publicTo } from "./public-fixture.js";
import {
  closeWorkspacePins,
  createWorkspace,
  settingsStore,
  slackReceiptJournal,
} from "./workspace-fixture.js";

type Slack = ReturnType<typeof fakeSlackWorkspace>;
const HISTORY = "conversations.history";
const REPLIES = "conversations.replies";
const READ_ATTEMPTS = 6;
const HOUR = 3_600_000;

let dir: string;
let workspace: Workspace;
let bots: SlackMessagingBot[];
let seq: number;
let warnings: string[];
let completed: number[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-28T00:00:00Z"));
  dir = mkdtempSync(join(tmpdir(), "mikan-slack-history-"));
  const stateDir = join(dir, "state");
  mkdirSync(stateDir);
  createGlobalSettingsFile(settingsStore(stateDir));
  workspace = createWorkspace({ root: join(dir, "ws"), stateDir });
  bots = [];
  seq = 0;
  warnings = [];
  completed = [];
  vi.spyOn(log, "logWarning").mockImplementation((message, detail) => {
    warnings.push(`${message} ${detail ?? ""}`);
  });
  vi.spyOn(log, "logBackfillComplete").mockImplementation((count) => {
    completed.push(count);
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  await Promise.all(bots.map((bot) => bot.stop()));
  closeWorkspacePins();
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const office = (id: string) => workspace.office(createOfficeAddress("slack", id));
const kindOf = (id: string) => (id.startsWith("D") ? "direct" : "shared");
const realTurn = () => new Promise((resolve) => setImmediate(resolve));

function ago(seconds: number): string {
  seq += 1;
  return `${(Date.now() / 1000 - seconds).toFixed(3)}${String(seq).padStart(3, "0")}`;
}

function bindOffice(id: string) {
  const current = office(id);
  current.ensure();
  writeFileSync(current.logPath, "", { mode: 0o600, flag: "a" });
  const registry = join(workspace.stateDir, "office-installations");
  mkdirSync(registry, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(registry, current.key),
    JSON.stringify({ office: current.address, installation: "T001", kind: kindOf(id) }),
    { mode: 0o600 },
  );
}

function knownOffice(slack: Slack, id: string, messages: SlackRawMessage[] = []) {
  bindOffice(id);
  return slack.channel(id, kindOf(id), messages);
}

const said = (text: string, seconds: number, more: Partial<SlackRawMessage> = {}) => ({
  ts: ago(seconds),
  user: "U001",
  text,
  ...more,
});
const missedMention = (seconds = 300) => said("<@UBOT> sent while mikan was down", seconds);

function logged(id: string): string[] {
  return readFileSync(office(id).logPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => String(JSON.parse(line).text));
}

async function drive(slack: Slack, done: () => boolean, limit = 12 * HOUR) {
  const deadline = Date.now() + limit;
  for (;;) {
    let seen = -1;
    while (seen !== slack.calls.length) {
      seen = slack.calls.length;
      for (let turn = 0; turn < 3; turn++) await realTurn();
    }
    if (done()) return;
    if (vi.getTimerCount() === 0 || Date.now() > deadline)
      throw new Error("Slack history did not finish");
    await vi.advanceTimersToNextTimerAsync();
  }
}

function connect(slack: Slack, answer?: (channel: string) => Promise<void>) {
  const listeners = new Map<string, Array<(args: SlackSocketEventArgs) => unknown>>();
  const socket = {
    on(event: string, listener: (args: SlackSocketEventArgs) => unknown) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return socket;
    },
    start: async () => {},
    disconnect: async () => {},
  };
  const handler: MessagingEventHandler = {
    isRunning: vi.fn().mockReturnValue(false),
    getRunningSessions: vi.fn().mockReturnValue([]),
    handleEvent: vi.fn(async (event) => answer?.(event.address.conversationId)),
    handleStop: vi.fn(),
    forceStop: vi.fn(),
  };
  const registry = officeInstallations(workspace, installSessionStorage);
  const bot = new SlackMessagingBot(handler, {
    appToken: "xapp-test",
    botToken: "xoxb-test",
    socket,
    fetch: slack.fetch,
    receiptJournal: slackReceiptJournal(workspace.stateDir),
    installIntake: slackTestIntake(workspace),
    installHistory: registry.installHistory,
    installJoinedHistory: registry.installJoinedHistory,
    connectPublic: publicTo(handler),
  });
  bots.push(bot);
  const deliver = (channel: string, message: SlackRawMessage) =>
    Promise.all(
      (listeners.get("message") ?? []).map((listener) =>
        listener({
          body: { team_id: "T001" },
          event: { type: "message", ...message, channel, channel_type: "channel" },
          ack: async () => {},
        }),
      ),
    );
  const runs = () => vi.mocked(handler.handleEvent).mock.calls.map(([event]) => event.text);
  return { bot, deliver, runs };
}

async function started(slack: Slack, bot: SlackMessagingBot) {
  let settled = false;
  const start = bot.start().finally(() => (settled = true));
  await Promise.all([start, drive(slack, () => settled)]);
}

async function readAll(slack: Slack, answer?: Parameters<typeof connect>[1]) {
  const connection = connect(slack, answer);
  await started(slack, connection.bot);
  await drive(slack, () => completed.length > 0);
  return connection;
}

describe("Slack history under rate limits", () => {
  test.each([HISTORY, REPLIES])(
    "a rate-limited %s call waits as Slack asks and the office's messages are recorded",
    async (method) => {
      const slack = fakeSlackWorkspace();
      const parent = said("a thread", 400, { reply_count: 1 });
      knownOffice(slack, "C001", [
        { ...parent, thread_ts: parent.ts },
        said("a reply sent while down", 300, { thread_ts: parent.ts }),
      ]);
      slack.reject({ method, times: 1, reply: { status: 429, retryAfter: 10 } });
      const began = Date.now();

      await readAll(slack);

      expect(logged("C001")).toEqual(["a thread", "a reply sent while down"]);
      expect(slack.count(method)).toBe(2);
      expect(Date.now() - began).toBeGreaterThanOrEqual(10_000);
      expect(warnings).toEqual([]);
    },
  );

  test.each(["users.list", "conversations.list"])(
    "a rate-limited %s call at startup waits instead of failing the start",
    async (method) => {
      const slack = fakeSlackWorkspace();
      knownOffice(slack, "C001", [missedMention()]);
      slack.reject({ method, times: 1, reply: { status: 429, retryAfter: 10 } });

      await readAll(slack);

      expect(logged("C001")).toEqual(["sent while mikan was down"]);
      expect(slack.count(method, 429)).toBe(1);
    },
  );

  test("an office that stays rate limited is given up after a fixed number of attempts, named, and left to the next start; the others are read", async () => {
    const slack = fakeSlackWorkspace();
    for (const id of ["C001", "C002", "C003"]) knownOffice(slack, id, [missedMention()]);
    slack.reject({
      method: HISTORY,
      channel: "C002",
      times: 99,
      reply: { status: 429, retryAfter: 10 },
    });

    await readAll(slack);

    expect(slack.calls.filter((c) => c.method === HISTORY && c.channel === "C002")).toHaveLength(
      READ_ATTEMPTS,
    );
    expect([logged("C001"), logged("C002"), logged("C003")]).toEqual([
      ["sent while mikan was down"],
      [],
      ["sent while mikan was down"],
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("C002");
    expect(warnings[0]).toContain("rate limit");
    expect(warnings[0]).toContain("next start");
    expect(Date.now() - new Date("2026-12-28T00:00:00Z").getTime()).toBeLessThan(HOUR / 4);
  });

  test("an office Slack refuses is asked once, named with Slack's reason, and does not stop the others", async () => {
    const slack = fakeSlackWorkspace();
    for (const id of ["C001", "C002", "C003"]) knownOffice(slack, id, [missedMention()]);
    slack.reject({
      method: HISTORY,
      channel: "C002",
      times: 99,
      reply: { error: "not_in_channel" },
    });

    await readAll(slack);

    expect(slack.calls.filter((c) => c.method === HISTORY && c.channel === "C002")).toHaveLength(1);
    expect(logged("C001").concat(logged("C003"))).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("C002");
    expect(warnings[0]).toContain("not_in_channel");
  });

  test("an office whose read failed is read at the next start, and what arrived live in between is kept once", async () => {
    const slack = fakeSlackWorkspace();
    knownOffice(slack, "C001", [missedMention()]);
    slack.reject({ method: HISTORY, channel: "C001", times: 99, reply: { status: 500 } });
    const first = await readAll(slack);
    slack.recover();
    const live = said("<@UBOT> typed after the restart", 0);
    slack.say("C001", live);
    await first.deliver("C001", live);
    expect(logged("C001")).toEqual(["typed after the restart"]);
    await first.bot.stop();
    completed.length = 0;

    const second = await readAll(slack);

    expect(logged("C001").toSorted()).toEqual([
      "sent while mikan was down",
      "typed after the restart",
    ]);
    expect([...first.runs(), ...second.runs()]).toEqual(["typed after the restart"]);
  });

  test("stopping during a rate-limit wait sends no further read and reports nothing", async () => {
    const slack = fakeSlackWorkspace();
    for (const id of ["C001", "C002", "C003"]) knownOffice(slack, id, [missedMention()]);
    slack.reject({ method: HISTORY, times: 1, reply: { status: 429, retryAfter: 30 } });
    const { bot } = connect(slack);
    await started(slack, bot);
    await drive(slack, () => slack.count(HISTORY, 429) === 1);

    await bot.stop();
    const sent = slack.calls.length;
    await vi.advanceTimersByTimeAsync(HOUR);
    for (let turn = 0; turn < 10; turn++) await realTurn();

    expect(slack.calls).toHaveLength(sent);
    expect(completed).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test("a channel with more threads than one start reads gets the replies of its newest threads", async () => {
    const slack = fakeSlackWorkspace();
    const parents = Array.from({ length: 205 }, (_, index) => {
      const parent = said(`thread ${index}`, 1000 - index, { reply_count: 1 });
      return { ...parent, thread_ts: parent.ts };
    });
    knownOffice(slack, "C001", [
      ...parents,
      said("reply in the newest thread", 5, { thread_ts: parents.at(-1)!.ts }),
      said("reply in the oldest thread", 4, { thread_ts: parents[0]!.ts }),
    ]);

    await readAll(slack);

    expect(slack.count(REPLIES)).toBe(200);
    expect(logged("C001")).toContain("reply in the newest thread");
    expect(logged("C001")).not.toContain("reply in the oldest thread");
  });
});

describe("Slack writes while history is read", () => {
  const writes: [string, (bot: SlackMessagingBot) => Promise<unknown>][] = [
    ["chat.postMessage", (bot) => bot.postMessage("C001", "answer")],
    ["chat.update", (bot) => bot.updateMessage("C001", "100.1", "answer")],
    ["chat.delete", (bot) => bot.deleteMessage("C001", "100.1")],
    ["chat.startStream", (bot) => bot.startMessageStream("C001", "a", "1", "U001")],
    ["chat.appendStream", (bot) => bot.appendMessageStream("C001", "100.1", "b")],
    ["reactions.add", (bot) => bot.addReaction("C001", "100.1", "eyes")],
  ];
  const failures = [
    ["HTTP 429", { status: 429, retryAfter: 1 }],
    ["HTTP 500", { status: 500 }],
    ["a lost response", "dropped"],
  ] as const;

  test.each(
    writes.flatMap(([method, write]) =>
      failures.map(([failure, reply]) => [method, failure, write, reply] as const),
    ),
  )("%s that meets %s is sent once", async (method, _failure, write, reply) => {
    const slack = fakeSlackWorkspace();
    const { bot } = await readAll(slack);
    slack.reject({ method, times: 99, reply });

    const outcome = write(bot).then(
      () => "sent",
      () => "failed",
    );
    await vi.advanceTimersByTimeAsync(HOUR);

    expect(await outcome).toBe("failed");
    expect(slack.count(method)).toBe(1);
  });

  test("a reply is sent at once while a history read waits out its rate limit", async () => {
    const slack = fakeSlackWorkspace();
    knownOffice(slack, "C001", [missedMention()]);
    slack.reject({ method: HISTORY, times: 1, reply: { status: 429, retryAfter: 30 } });
    const { bot } = connect(slack);
    await started(slack, bot);
    await drive(slack, () => slack.count(HISTORY, 429) === 1);
    const asked = Date.now();

    void bot.postMessage("C001", "answer").catch(() => {});
    for (let turn = 0; turn < 10; turn++) await realTurn();

    expect(slack.posts).toEqual([{ at: asked, channel: "C001", text: "answer" }]);
    expect(completed).toEqual([]);
  });
});

describe(
  "a restart with 300 known conversations under Slack's documented tier limits",
  {
    timeout: 120_000,
  },
  () => {
    const ids = Array.from({ length: 300 }, (_, index) =>
      index < 60 ? `C${String(index).padStart(8, "0")}` : `D${String(index).padStart(8, "0")}`,
    );

    test.each([
      ["no threads", 0, undefined, 7],
      ["five threads each", 5, undefined, 40],
      ["no threads, Slack asking for 10 s in a one-minute window", 0, 10, 14],
    ])(
      "%s: every office is recorded, nothing old is answered, live mentions run once",
      async (name, threads, retryAfter, minutes) => {
        const slack = fakeSlackWorkspace({ perMinute: SLACK_TIER_LIMITS, retryAfter });
        for (const id of ids) {
          const parents = Array.from({ length: threads }, (_, index) => {
            const parent = said(`thread ${index}`, 5000 + index, { reply_count: 1 });
            return { ...parent, thread_ts: parent.ts };
          });
          knownOffice(slack, id, [
            ...parents,
            ...parents.map((parent) => said("a reply", 4000, { thread_ts: parent.ts })),
            said("<@UBOT> asked two hours before the restart", 7200),
            missedMention(),
          ]);
        }
        const last = ids[59]!;
        const connection = connect(slack, (channel) =>
          connection.bot.postMessage(channel, "answer").then(() => {}),
        );
        const began = Date.now();
        await started(slack, connection.bot);
        const connected = Date.now() - began;

        await drive(slack, () => slack.count(HISTORY, 429) + slack.count(REPLIES, 429) > 0);
        const live = said("<@UBOT> typed during the read", 0);
        slack.say(last, live);
        const typed = Date.now();
        await connection.deliver(last, live);
        await connection.deliver(last, live);
        expect(slack.posts).toEqual([{ at: typed, channel: last, text: "answer" }]);
        expect(completed).toEqual([]);

        await drive(slack, () => completed.length > 0);
        const elapsed = Date.now() - began;

        const reads = slack.count(HISTORY, 200) + slack.count(REPLIES, 200);
        const limited = slack.count(HISTORY, 429) + slack.count(REPLIES, 429);
        process.stdout.write(
          `MEASURED ${name}: offices=${ids.length} connected=${connected}ms read=${(elapsed / 60_000).toFixed(1)}min ` +
            `history=${slack.count(HISTORY, 200)} replies=${slack.count(REPLIES, 200)} rate-limited=${limited} ` +
            `users.list=${slack.count("users.list")} conversations.list=${slack.count("conversations.list")} recorded=${completed[0]}\n`,
        );
        expect(reads).toBe(ids.length * (1 + threads));
        expect(limited).toBeLessThanOrEqual(Math.ceil(reads / 50) * (READ_ATTEMPTS - 1));
        expect(elapsed).toBeLessThan(minutes * 60_000);
        expect(warnings).toEqual([]);
        for (const id of ids) {
          expect(logged(id)).toContain("sent while mikan was down");
          expect(logged(id)).toContain("asked two hours before the restart");
        }
        expect(logged(last).filter((text) => text === "typed during the read")).toHaveLength(1);
        expect(connection.runs()).toEqual(["typed during the read"]);
        expect(slack.posts).toHaveLength(1);
      },
    );
  },
);

test("a first start on state without installation bindings reads no history and answers no old mention; a later start records what was missed and still answers none", async () => {
  const slack = fakeSlackWorkspace({ perMinute: SLACK_TIER_LIMITS });
  for (const id of ["C001", "C002", "D001"]) {
    const answered = said("<@UBOT> answered by the old version", 86_400);
    slack.channel(id, kindOf(id), [
      answered,
      said("<@UBOT> asked two hours before the upgrade", 7200),
      said("<@UBOT> asked five minutes before the upgrade", 300),
    ]);
    office(id).ensure();
    writeFileSync(
      office(id).logPath,
      `${JSON.stringify({ ts: answered.ts, user: "U001", text: "answered by the old version" })}\n`,
      { mode: 0o600 },
    );
    writeFileSync(join(office(id).stateDir, "receipts.jsonl"), `${JSON.stringify({ id })}\n`);
  }

  const first = await readAll(slack);

  expect(slack.count(HISTORY) + slack.count(REPLIES)).toBe(0);
  expect(first.runs()).toEqual([]);
  expect(logged("C001")).toEqual(["answered by the old version"]);

  const live = said("<@UBOT> first message after the upgrade", 0);
  slack.say("C001", live);
  await first.deliver("C001", live);
  expect(first.runs()).toEqual(["first message after the upgrade"]);
  await first.bot.stop();
  completed.length = 0;

  const second = await readAll(slack);

  expect(slack.calls.filter((c) => c.method === HISTORY).map((c) => c.channel)).toEqual(["C001"]);
  expect(logged("C001")).toEqual(
    expect.arrayContaining([
      "asked two hours before the upgrade",
      "asked five minutes before the upgrade",
    ]),
  );
  expect(logged("C002")).toEqual(["answered by the old version"]);
  expect(second.runs()).toEqual([]);
  expect(slack.posts).toEqual([]);
});
