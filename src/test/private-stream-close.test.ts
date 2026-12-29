import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WebClient } from "@slack/web-api";
import { expect, onTestFinished, test } from "vitest";
import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";
import { StreamStartLimiter } from "../adapters/slack/stream-limits.js";
import { privateSlackStream } from "../adapters/slack/private-stream.js";
import { privateResponseParts } from "../adapters/response-parts.js";
import type { SlackSocketEventArgs } from "../adapters/slack/types.js";
import { disclosePrivateReply } from "../harness/tools/secret-redaction.js";
import { createIdentity } from "../identity/index.js";
import { connectOfficeRecords } from "../office/scope.js";
import { mountLiveReceipts } from "../runtime/live-receipts.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { fakeSlack, type SlackFault } from "./fixtures/fake-slack.js";

type Progress = (draft: string) => Promise<void> | undefined;
const lostAfterSlackActed: SlackFault = { reply: "dropped", applied: true };
const neverSent: SlackFault = { reply: "dropped", applied: false };
const refused = (error: string): SlackFault => ({ reply: { error }, applied: false });

function privateTurn(work: (progress: Progress) => Promise<void>) {
  const slack = fakeSlack();
  const dir = mkdtempSync(join(tmpdir(), "private-stream-close-"));
  const path = join(dir, "journal.db");
  const state = { installed: true };
  const starts = new StreamStartLimiter();
  let journal: ReturnType<typeof startTurnJournal> | undefined;
  let source: Awaited<ReturnType<typeof listenSlackReceipts>>;
  let receive!: (args: SlackSocketEventArgs) => unknown;
  let commit!: () => Promise<void>;
  onTestFinished(() => {
    journal?.close();
    rmSync(dir, { force: true, recursive: true });
  });
  async function start() {
    journal?.close();
    journal = startTurnJournal(path, connectOfficeRecords, undefined, undefined, {
      disclosePrivateReply,
      planPrivateReply: privateResponseParts,
    });
    const web = new WebClient("xoxb-test", { retryConfig: { retries: 0 }, fetch: slack.fetch });
    source = await listenSlackReceipts({
      renderReply: (text) => ({ text, blocks: [] }),
      stream: (channel, thread, peer, installation) =>
        privateSlackStream({
          channel,
          thread,
          peer,
          installation,
          current: () => state.installed,
          reserve: () => starts.tryReserve(),
          chunks: (text) => [text],
          apiCall: web.apiCall.bind(web),
        }),
      current: () => state.installed,
      socket: { on: (_event, listener) => (receive = listener) },
      web,
    });
    return journal;
  }
  const query = (sql: string) => {
    const db = new DatabaseSync(path);
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  };
  return {
    slack,
    starts,
    state,
    phases: () => query("SELECT phase FROM private_streams").map((row) => row.phase),
    revokeAuthority: () =>
      query("UPDATE receipts SET original=json_set(original,'$.computerLink','retired')"),
    retry: () => journal!.connectOutbox(source.recovery).retry(),
    async restart() {
      await (await start()).connectOutbox(source.recovery).retry();
    },
    async settle() {
      const opened = await start();
      const identity = createIdentity({
        evidence: source.evidence,
        hostRecords: opened.facts,
        clock: Date.now,
      });
      await mountLiveReceipts({
        source,
        journal: opened,
        ...identity,
        queue: (run) => (commit = run),
        consume: async (_input, run) => {
          await work((draft) => run.progress?.(draft));
          return "result";
        },
      });
      await receive({
        body: { team_id: "T001" },
        event: {
          type: "message",
          channel_type: "im",
          channel: "D001",
          user: "U001",
          ts: "2",
          thread_ts: "1",
          text: "work",
        },
        ack: async () => {},
      });
      await commit();
    },
  };
}

test("a refused private stream falls back to a verified reply and edits that message once", async () => {
  const turn = privateTurn(async (progress) => {
    await progress("first draft");
  });
  turn.slack.fail("chat.startStream", refused("invalid_arguments"));
  await turn.settle();
  await turn.restart();
  expect(turn.slack.shown()).toEqual([{ text: "result", streaming: false }]);
  expect(turn.slack.calls.filter((m) => m.startsWith("chat."))).toEqual([
    "chat.startStream",
    "chat.postMessage",
    "chat.update",
  ]);
  expect(turn.phases()).toEqual([]);
});

test.each(["chat.startStream", "chat.postMessage"])(
  "an unconfirmed private %s is not retried after a new draft or restart",
  async (method) => {
    const turn = privateTurn(async (progress) => {
      await progress("first draft");
      await progress("second draft");
    });
    if (method === "chat.postMessage")
      turn.slack.fail("chat.startStream", refused("invalid_arguments"));
    turn.slack.fail(method, lostAfterSlackActed);
    await turn.settle();
    await turn.restart();
    expect(turn.slack.shown()).toEqual([
      { text: "first draft", streaming: method === "chat.startStream" },
    ]);
    expect(turn.starts.used).toBe(1);
    expect(turn.starts.tryReserve()).toBe(true);
    expect(turn.slack.count("chat.startStream")).toBe(1);
    expect(turn.slack.count("chat.postMessage")).toBe(method === "chat.postMessage" ? 1 : 0);
    expect(turn.slack.count("chat.update")).toBe(0);
  },
);

test.each(["peer", "installation", "authority"])(
  "a refused private stream cannot post after losing its %s",
  async (loss) => {
    const turn = privateTurn(async (progress) => {
      await progress("first draft");
    });
    turn.slack.fail("chat.startStream", refused("invalid_arguments"));
    const hold = turn.slack.hold("chat.startStream");
    const settled = turn.settle();
    await hold.entered;
    if (loss === "peer") turn.slack.fail("conversations.info", refused("channel_not_found"));
    if (loss === "installation") turn.state.installed = false;
    if (loss === "authority") turn.revokeAuthority();
    hold.release();
    await settled;
    expect(turn.slack.count("chat.postMessage")).toBe(0);
    expect(turn.slack.shown()).toEqual([]);
  },
);

async function settledWithUnconfirmedStop(first: SlackFault, ...later: SlackFault[]) {
  const turn = privateTurn(async (progress) => {
    await progress("first draft");
  });
  turn.slack.fail("chat.stopStream", first, ...later);
  await turn.settle();
  expect(turn.phases()).toEqual(["closing"]);
  expect(turn.slack.count("chat.update")).toBe(0);
  return turn;
}

function expectFinalOnTheStreamedMessage(turn: ReturnType<typeof privateTurn>, stops: number) {
  expect(turn.slack.shown()).toEqual([{ text: "result", streaming: false }]);
  expect(turn.slack.count("chat.stopStream")).toBe(stops);
  expect(turn.slack.count("chat.update")).toBe(1);
  expect(turn.slack.count("chat.postMessage")).toBe(0);
  expect(turn.slack.concurrentWrites()).toBe(1);
  expect(turn.phases()).toEqual([]);
}

test.each([
  ["Slack stopped the stream but the acknowledgement was lost", lostAfterSlackActed],
  ["the stop never reached Slack", neverSent],
])("a private reply finishes on the next retry when %s", async (_, fault) => {
  const turn = await settledWithUnconfirmedStop(fault);
  await turn.retry();
  expectFinalOnTheStreamedMessage(turn, 2);
  await turn.retry();
  expectFinalOnTheStreamedMessage(turn, 2);
});

test.each([
  ["Slack stopped the stream but the acknowledgement was lost", lostAfterSlackActed],
  ["the stop never reached Slack", neverSent],
])("a private reply finishes after a restart when %s", async (_, fault) => {
  const turn = await settledWithUnconfirmedStop(fault);
  await turn.restart();
  expectFinalOnTheStreamedMessage(turn, 2);
  await turn.restart();
  expectFinalOnTheStreamedMessage(turn, 2);
});

test.each([
  ["a lost request", neverSent],
  ["a lost acknowledgement", lostAfterSlackActed],
  [
    "HTTP 500 naming the ended state",
    { reply: { error: "message_not_in_streaming_state", status: 500 }, applied: false },
  ],
  ["message_not_found", refused("message_not_found")],
  ["token_revoked", refused("token_revoked")],
] satisfies [string, SlackFault][])(
  "a private reply waits without editing or posting while the repeated stop meets %s",
  async (_, again) => {
    const turn = await settledWithUnconfirmedStop(neverSent, again, again);
    await turn.retry();
    await turn.restart();
    expect(turn.slack.count("chat.stopStream")).toBe(3);
    expect(turn.slack.count("chat.update")).toBe(0);
    expect(turn.slack.count("chat.postMessage")).toBe(0);
    expect(turn.slack.shown()).toEqual([{ text: "first draft", streaming: !again.applied }]);
    expect(turn.phases()).toEqual(["closing"]);
    await turn.retry();
    expectFinalOnTheStreamedMessage(turn, 4);
  },
);

test("two retries ask Slack once and edit the streamed message once", async () => {
  const turn = await settledWithUnconfirmedStop(neverSent);
  const held = turn.slack.hold("chat.stopStream");
  const retries = [turn.retry(), turn.retry()];
  await Promise.race([held.entered, Promise.all(retries)]);
  expect(turn.slack.count("chat.stopStream")).toBe(2);
  expect(turn.slack.count("chat.update")).toBe(0);
  held.release();
  await Promise.all(retries);
  expectFinalOnTheStreamedMessage(turn, 2);
});

test("the final reply waits for a progress stop in flight, then asks again", async () => {
  let flying!: (held: { release(): void }) => void;
  const inFlight = new Promise<{ release(): void }>((resolve) => (flying = resolve));
  let revised: Promise<void> | undefined;
  const turn = privateTurn(async (progress) => {
    await progress("first draft");
    turn.slack.fail("chat.stopStream", neverSent);
    const held = turn.slack.hold("chat.stopStream");
    revised = progress("revised draft");
    await held.entered;
    flying(held);
  });
  const settled = turn.settle().then(() => "settled");
  const held = await inFlight;
  const turnOfTheLoop = new Promise((resolve) => setImmediate(resolve, "waiting"));
  expect(await Promise.race([settled, turnOfTheLoop])).toBe("waiting");
  expect(turn.slack.calls.slice(-1)).toEqual(["chat.stopStream"]);
  held.release();
  await settled;
  await revised;
  expectFinalOnTheStreamedMessage(turn, 2);
});

test("a reply that loses its authority while Slack stops the stream is not edited", async () => {
  const turn = await settledWithUnconfirmedStop(neverSent);
  const held = turn.slack.hold("chat.stopStream");
  const retried = turn.retry();
  await Promise.race([held.entered, retried]);
  turn.revokeAuthority();
  held.release();
  await retried;
  expect(turn.slack.count("chat.stopStream")).toBe(2);
  expect(turn.slack.count("chat.update")).toBe(0);
  expect(turn.slack.count("chat.postMessage")).toBe(0);
  expect(turn.slack.shown()).toEqual([{ text: "first draft", streaming: false }]);
});

test("a retired installation is not asked and the reply finishes once it returns", async () => {
  const turn = await settledWithUnconfirmedStop(neverSent);
  turn.state.installed = false;
  await turn.retry();
  expect(turn.slack.count("chat.stopStream")).toBe(1);
  expect(turn.slack.count("chat.update")).toBe(0);
  expect(turn.phases()).toEqual(["closing"]);
  turn.state.installed = true;
  await turn.retry();
  expectFinalOnTheStreamedMessage(turn, 2);
});

test("a reply that lost its authority is neither stopped nor edited", async () => {
  const turn = await settledWithUnconfirmedStop(neverSent);
  turn.revokeAuthority();
  await turn.retry();
  await turn.restart();
  expect(turn.slack.count("chat.stopStream")).toBe(1);
  expect(turn.slack.count("chat.update")).toBe(0);
  expect(turn.slack.count("chat.postMessage")).toBe(0);
  expect(turn.slack.shown()).toEqual([{ text: "first draft", streaming: true }]);
});
