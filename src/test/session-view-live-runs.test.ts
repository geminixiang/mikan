import { issueTestLink } from "./fixtures/host-links.js";
import { bindInspectSession } from "../runtime/session-inspection.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { storedOfficeRecords } from "../office/scope.js";
import { bindPublicRun } from "../runtime/public-occurrence.js";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { mkdirSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { RunEventHub } from "../harness/run-events.js";
import { InMemorySessionViewTokenStore } from "../adapters/web/session-view/portal.js";
import { closeWebServer, startWebServer } from "../adapters/web/server.js";
import { createOfficeAddress } from "../office/index.js";
import { SessionStore } from "../sessions/session-store.js";
import type { ConversationEvent, MessagingBot } from "../runtime/types.js";
import { createWorkspace } from "./workspace-fixture.js";

let root: string;
let server: Server | undefined;

beforeEach(() => {
  root = join(tmpdir(), `session-view-live-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(root, { recursive: true });
});

afterEach(async () => {
  if (server) await closeWebServer(server, 0);
  server = undefined;
  rmSync(root, { recursive: true, force: true });
});

interface StreamPayload {
  type: string;
  html?: string;
  running?: boolean;
  timelineHtml?: string;
}

async function openSessionStream(runEvents: RunEventHub, sessionKey: string, reconnect = false) {
  const conversationDir = join(root, "C1");
  mkdirSync(conversationDir, { recursive: true });
  const office = createWorkspace({ root, stateDir: join(root, "state") }).office(
    createOfficeAddress("slack", "C1"),
  );
  await (await SessionStore.open(office, "C1")).close();
  const sessionViewTokenStore = new InMemorySessionViewTokenStore(issueTestLink, (verify) =>
    bindInspectSession(SessionStore.connectVerifiedViewers(verify)),
  );
  const { token } = sessionViewTokenStore.create({
    platform: "slack",
    platformUserId: "U1",
    conversationId: "C1",
    sessionKey,
    office,
  });
  server = startWebServer({
    port: 0,
    host: "127.0.0.1",
    sessionViewTokenStore,
    sessionViewInteractive: {
      handler: {
        isRunning: () => false,
        getRunningSessions: () => [],
        handleEvent: async () => {},
        handleStop: async () => {},
        forceStop: () => {},
      },
      botsByPlatform: {},
      runEvents,
    },
  });
  if (!server.listening) await new Promise<void>((resolve) => server!.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("web server has no TCP address");
  return readSessionStream(`http://127.0.0.1:${address.port}`, token, reconnect);
}

async function readSessionStream(base: string, token: string, reconnect = false) {
  const response = await fetch(`${base}/session/stream?token=${token}`, {
    headers: reconnect ? { "Last-Event-ID": "session" } : {},
  });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const payloads: StreamPayload[] = [];
  let buffered = "";
  const readUntil = async (done: (payloads: StreamPayload[]) => boolean) => {
    while (!done(payloads)) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("session stream ended early");
      buffered += decoder.decode(chunk.value);
      const frames = buffered.split("\n\n");
      buffered = frames.pop() ?? "";
      for (const frame of frames) {
        if (frame.startsWith("data: ")) payloads.push(JSON.parse(frame.slice(6)) as StreamPayload);
      }
    }
    return payloads;
  };
  await readUntil((seen) => seen.length > 0);
  return { readUntil, cancel: () => reader.cancel().catch(() => {}) };
}

test("a live viewer refreshes through its grant without forwarding raw Run event text", async () => {
  const runEvents = new RunEventHub();
  const stream = await openSessionStream(runEvents, "C1");
  const office = createOfficeAddress("slack", "C1");

  runEvents.publish(office, "C1", { type: "run_started", userName: "alice", text: "list files" });
  runEvents.publish(office, "C1", {
    type: "tool_ended",
    toolCallId: "t1",
    toolName: "bash",
    isError: false,
    resultText: "README.md",
  });
  runEvents.publish(office, "C1", { type: "assistant_delta", delta: "Found " });
  runEvents.publish(office, "C1", { type: "assistant_delta", delta: "two files" });
  runEvents.publish(office, "C1", { type: "run_ended" });

  const payloads = await stream.readUntil((seen) => seen.some((p) => p.type === "refresh"));
  await stream.cancel();

  expect(payloads.some((p) => p.type === "status" && p.running)).toBe(true);
  expect(payloads.at(-1)).toMatchObject({ type: "refresh", running: false });
  expect(JSON.stringify(payloads)).not.toMatch(/README\.md|Found two files|list files/);
});

test("a Session View ignores runs of other sessions in the same conversation", async () => {
  const runEvents = new RunEventHub();
  const stream = await openSessionStream(runEvents, "C1");
  const office = createOfficeAddress("slack", "C1");

  runEvents.publish(office, "C1:2000.1", { type: "run_started", userName: "bob", text: "other" });
  runEvents.publish(office, "C1", { type: "run_started", userName: "alice", text: "mine" });

  runEvents.publish(office, "C1", { type: "run_ended" });
  const payloads = await stream.readUntil((seen) =>
    seen.some((p) => p.type === "refresh" && !p.running),
  );
  await stream.cancel();
  expect(payloads.filter((p) => p.type === "status" && p.running)).toHaveLength(1);
  expect(JSON.stringify(payloads)).not.toContain("other");
});

async function interactiveSession(turn?: Promise<void>) {
  const office = createWorkspace({ root, stateDir: join(root, "state") }).office(
    createOfficeAddress("slack", "C1"),
  );
  await (await SessionStore.open(office, "C1")).close();
  const sessionViewTokenStore = new InMemorySessionViewTokenStore(issueTestLink, (verify) =>
    bindInspectSession(SessionStore.connectVerifiedViewers(verify)),
  );
  const { token } = sessionViewTokenStore.create({
    platform: "slack",
    platformUserId: "U1",
    conversationId: "C1",
    sessionKey: "C1",
    office,
  });
  const journal = startTurnJournal(join(root, "viewer.sqlite"), connectOfficeRecords);
  const dispatched: ConversationEvent[] = [];
  const bot: MessagingBot = {
    start: async () => {},
    stop: async () => {},
    postMessage: async () => "1",
    updateMessage: async () => {},
    conversationKindOf: () => "shared",
    getMessagingInfo: () => ({ name: "slack", formattingGuide: "", channels: [], users: [] }),
  };
  server = startWebServer({
    port: 0,
    host: "127.0.0.1",
    sessionViewTokenStore,
    sessionViewInteractive: {
      handler: {
        isRunning: () => false,
        getRunningSessions: () => [],
        handleEvent: async (event) => {
          dispatched.push(event);
        },
        handleStop: async () => {},
        forceStop: () => {},
      },
      connectPublic: ({ lookup }) =>
        bindPublicRun(
          lookup,
          async ({ event, context }) => {
            expect(context.message).not.toHaveProperty("taskFence");
            const launch = await new ActorExecutionResolver(undefined).resolve(context.message);
            expect(launch.projection.readableConversationIds).toEqual(["C1"]);
            dispatched.push(event);
            await turn;
          },
          journal.claimPublic,
          {
            connect: storedOfficeRecords(
              office.workspace.stateDir,
              installSessionStorage,
              office.workspace,
            ),
          },
        ),
      botsByPlatform: { slack: bot },
      runEvents: new RunEventHub(),
    },
  });
  if (!server.listening) await new Promise<void>((resolve) => server!.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("web server has no TCP address");
  const base = `http://127.0.0.1:${address.port}`;

  const send = (submissionId?: string) =>
    fetch(`${base}/session/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ token, submissionId, text: "push my branch", sessionKey: "C1" }),
    });

  const anotherLink = () =>
    sessionViewTokenStore.create({
      platform: "slack",
      platformUserId: "U2",
      conversationId: "C1",
      sessionKey: "C1",
      office,
    }).token;
  return { base, token, send, dispatched, journal, anotherLink };
}

test("a message sent through a shared session link never runs as the link's issuer", async () => {
  const { send, dispatched, journal } = await interactiveSession();
  const submissionId = "ab".repeat(16);
  try {
    expect((await send(submissionId)).ok).toBe(true);
    expect((await send(submissionId)).ok).toBe(true);
    expect((await send()).status).toBe(400);
    await expect.poll(() => dispatched.length).toBe(1);
  } finally {
    journal.close();
  }
  expect(dispatched[0]).not.toHaveProperty("authority");
  expect(dispatched[0]).not.toHaveProperty("personal");
});

test("a reconnect sees the accepted submission until dispatch settles, even without Run events", async () => {
  let finish!: () => void;
  const turn = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { base, token, send, dispatched, journal } = await interactiveSession(turn);
  const submissionId = "ab".repeat(16);
  try {
    const first = await send(submissionId);
    expect(first.status).toBe(202);
    expect(first.headers.get("Mikan-Submission-Revision")).toBe("1");
    expect(await first.json()).toEqual({ ok: true, accepted: true });
    const retry = await send(submissionId);
    expect(retry.headers.get("Mikan-Submission-Revision")).toBe("1");
    expect(await retry.json()).toEqual({ ok: true, accepted: true });
    await expect.poll(() => dispatched.length).toBe(1);
    const stream = await readSessionStream(base, token, true);
    try {
      const frames = await stream.readUntil((seen) =>
        seen.some((frame) => frame.type === "snapshot"),
      );
      expect(frames[0]).toMatchObject({ type: "status", running: true, revision: 1 });
      expect(frames[1]).toMatchObject({ type: "snapshot", running: true, revision: 1 });
      finish();
      await stream.readUntil((seen) => seen.some((frame) => !frame.running));
      expect(frames.at(-1)).toMatchObject({ type: "status", running: false, revision: 1 });
    } finally {
      await stream.cancel();
    }
  } finally {
    finish();
    journal.close();
  }
});

test.each([false, true])(
  "a connection receives a verified timeline (prior event id: %s)",
  async (reconnect) => {
    const stream = await openSessionStream(new RunEventHub(), "C1", reconnect);
    try {
      const frames = await stream.readUntil((seen) =>
        seen.some((frame) => frame.type === "snapshot"),
      );
      expect(frames[0]).toMatchObject({ type: "status", running: false, revision: 0 });
      expect(frames[1]).toMatchObject({
        type: "snapshot",
        revision: 0,
        running: false,
        timelineHtml: expect.any(String),
      });
    } finally {
      await stream.cancel();
    }
  },
);

test("a failed submission notifies another live link without sharing the sender's receipt", async () => {
  let reject!: (error: Error) => void;
  const turn = new Promise<void>((_, fail) => {
    reject = fail;
  });
  const { base, send, dispatched, journal, anotherLink } = await interactiveSession(turn);
  const stream = await readSessionStream(base, anotherLink());
  try {
    await stream.readUntil((seen) => seen.some((frame) => frame.type === "snapshot"));
    const receipt = await send("ab".repeat(16));
    expect(receipt.headers.get("Mikan-Submission-Revision")).toBe("1");
    expect(await receipt.json()).toEqual({ ok: true, accepted: true });
    await expect.poll(() => dispatched.length).toBe(1);
    reject(new Error("internal failure detail"));
    const frames = await stream.readUntil((seen) => seen.some((frame) => frame.type === "error"));
    expect(frames.find((f) => f.type === "error")).toMatchObject({
      running: false,
      revision: 0,
      message: "Session message failed",
    });
    expect(JSON.stringify(frames)).not.toContain("internal failure detail");
  } finally {
    await stream.cancel();
    journal.close();
  }
}, 3000);
