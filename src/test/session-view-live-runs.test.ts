import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { MikanModels } from "../harness/models.js";
import { runtimeServices } from "./runtime-services.js";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { issueTestLink } from "./fixtures/host-links.js";
import { bindInspectSession } from "../runtime/session-inspection.js";
import { ComputerProvisioningFailure } from "../sandbox/provisioning-failure.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { storedOfficeRecords } from "../office/scope.js";
import { bindPublicRun } from "../runtime/public-occurrence.js";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { mkdirSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { RunEventHub } from "../harness/run-events.js";
import { InMemorySessionViewTokenStore } from "../adapters/web/session-view/portal.js";
import { closeWebServer, startWebServer } from "../adapters/web/server.js";
import { createOfficeAddress } from "../office/index.js";
import { SessionStore } from "../sessions/session-store.js";
import type { Office } from "../office/types.js";
import type { ConversationEvent, ConversationMessage, MessagingBot } from "../runtime/types.js";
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

async function admitInput(office: Office, { text, requestId, sessionKey }: ConversationMessage) {
  const store = await SessionStore.open(office, sessionKey);
  try {
    const { harness, conversation } = await store.bindHarness({ models: createModels() });
    await harness.commit(
      (tx) => conversation.admit(tx, { type: "input", content: text, requestId }),
      BACKGROUND_CONTEXT,
    );
  } finally {
    await store.close();
  }
}

interface DispatchOptions {
  platform?: "slack" | "telegram";
  turn?: Promise<void>;
  beforeMaterialize?: () => Promise<void>;
  runtime?: ReturnType<typeof createConversationRuntime>;
  interrupt?: "materialize" | "throw" | "before-admission" | "provision";
}
async function interactiveSession({
  platform = "slack",
  turn,
  interrupt,
  beforeMaterialize,
  runtime,
}: DispatchOptions = {}) {
  const office = createWorkspace({ root, stateDir: join(root, "state") }).office(
    createOfficeAddress(platform, "C1"),
  );
  if (!(await SessionStore.exists(office, "C1")))
    await (await SessionStore.open(office, "C1")).close();
  const sessionViewTokenStore = new InMemorySessionViewTokenStore(issueTestLink, (verify) =>
    bindInspectSession(SessionStore.connectVerifiedViewers(verify)),
  );
  const { token } = sessionViewTokenStore.create({
    platform,
    platformUserId: "U1",
    conversationId: "C1",
    sessionKey: "C1",
    office,
  });
  const journal = startTurnJournal(join(root, "viewer.sqlite"), connectOfficeRecords);
  const dispatched: ConversationEvent[] = [];
  const submitted: string[] = [];
  const reconcile = vi.fn(journal.interruptedViewer);
  const postMessage = vi.fn(async () => "1");
  const postPrivate = vi.fn(async () => {});
  const runEvents = new RunEventHub();
  const bot: MessagingBot = {
    start: async () => {},
    stop: async () => {},
    postMessage,
    postPrivate,
    updateMessage: async () => {},
    conversationKindOf: () => "shared",
    getMessagingInfo: () => ({ name: platform, formattingGuide: "", channels: [], users: [] }),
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
      interruptedViewer: reconcile,
      connectPublic: ({ lookup }) =>
        bindPublicRun(
          (actual) => {
            const facts = lookup(actual);
            if (!facts) return;
            if (beforeMaterialize)
              return {
                ...facts,
                materialize: async () => {
                  await beforeMaterialize();
                  return facts.materialize();
                },
              };
            if (interrupt !== "materialize" && interrupt !== "throw") return facts;
            return {
              ...facts,
              materialize: async () => {
                if (interrupt === "throw") throw new Error("private dispatch failure");
                return undefined;
              },
            };
          },
          async ({ event, context }) => {
            expect(context.message).not.toHaveProperty("taskFence");
            const launch = await new ActorExecutionResolver(undefined).resolve(context.message);
            expect(launch.projection.readableConversationIds).toEqual(["C1"]);
            dispatched.push(event);
            if (runtime) return runtime.handleEvent(event, bot, context);
            if (interrupt === "provision") throw new ComputerProvisioningFailure({});
            if (interrupt === "before-admission" && dispatched.length === 1) return turn;
            await admitInput(office, context.message);
            submitted.push(event.ts);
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
      botsByPlatform: { [platform]: bot },
      runEvents,
    },
  });
  if (!server.listening) await new Promise<void>((resolve) => server!.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("web server has no TCP address");
  const base = `http://127.0.0.1:${address.port}`;

  const send = (submissionId?: string, link = token, text = "push my branch") =>
    fetch(`${base}/session/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ token: link, submissionId, text, sessionKey: "C1" }),
    });

  const anotherLink = (sessionKey = "C1") =>
    sessionViewTokenStore.create({
      platform,
      platformUserId: "U2",
      conversationId: "C1",
      sessionKey,
      office,
    }).token;
  const page = async (link = token) => (await fetch(`${base}/session?token=${link}`)).text();
  return {
    base,
    token,
    send,
    dispatched,
    submitted,
    reconcile,
    postMessage,
    postPrivate,
    journal,
    anotherLink,
    office,
    page,
    runEvents,
  };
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
  expect(dispatched[0]?.ts.startsWith("viewer:")).toBe(true);
  expect(dispatched[0]?.requestId).toBe(`slack:C1:${dispatched[0]?.ts}`);
  expect(dispatched[0]).not.toHaveProperty("authority");
  expect(dispatched[0]).not.toHaveProperty("personal");
});

test("a reconnect sees the accepted submission until dispatch settles, even without Run events", async () => {
  let finish!: () => void;
  const turn = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { base, token, send, dispatched, journal } = await interactiveSession({ turn });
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
      const settled = await send(submissionId);
      expect(settled.status).toBe(202);
      expect(settled.headers.get("Mikan-Submission-Revision")).toBe("1");
      expect(await settled.json()).toEqual({ ok: true, accepted: true });
      expect(dispatched).toHaveLength(1);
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
  const { base, send, submitted, journal, anotherLink, page } = await interactiveSession({ turn });
  const stream = await readSessionStream(base, anotherLink());
  try {
    await stream.readUntil((seen) => seen.some((frame) => frame.type === "snapshot"));
    const receipt = await send("ab".repeat(16));
    expect(receipt.headers.get("Mikan-Submission-Revision")).toBe("1");
    expect(await receipt.json()).toEqual({ ok: true, accepted: true });
    await expect.poll(() => submitted.length).toBe(1);
    reject(new Error("internal failure detail"));
    const frames = await stream.readUntil((seen) => seen.some((frame) => frame.type === "error"));
    expect(frames.find((f) => f.type === "error")).toMatchObject({
      running: false,
      revision: 0,
      message: "Session message failed",
    });
    expect(JSON.stringify(frames)).not.toContain("internal failure detail");
    expect(await page()).not.toContain(unknown);
  } finally {
    await stream.cancel();
    journal.close();
  }
}, 3000);

const unknown = "Session message interrupted; outcome unknown";

test("return after claim without submitting reports unknown, even after another request is admitted", async () => {
  const { base, token, send, dispatched, journal, page, submitted } = await interactiveSession({
    interrupt: "before-admission",
  });
  const stream = await readSessionStream(base, token);
  const id = "cd".repeat(16);
  try {
    await stream.readUntil((seen) => seen.some((f) => f.type === "snapshot"));
    const first = await send(id);
    expect(first.status).toBe(202);
    expect(first.headers.get("Mikan-Submission-Revision")).toBe("1");
    expect(await first.json()).toEqual({ ok: true, accepted: true });
    const frames = await stream.readUntil((seen) => seen.length > 2);
    expect(frames.at(-1)).toMatchObject({
      type: "error",
      running: false,
      revision: 1,
      message: expect.stringContaining(unknown),
    });
    expect(await page()).toContain(unknown);
    expect(submitted).toHaveLength(0);
    const retry = await send(id);
    expect(retry.status).toBe(409);
    expect(await retry.json()).toEqual({ ok: false, error: expect.stringContaining(unknown) });
    const next = await send("de".repeat(16));
    expect(next.headers.get("Mikan-Submission-Revision")).toBe("2");
    await stream.readUntil((seen) => seen.length > 3);
    expect(submitted).toHaveLength(1);
    expect(await page()).toContain(unknown);
    expect((await send(id)).status).toBe(409);
    expect(dispatched).toHaveLength(2);
  } finally {
    await stream.cancel();
    journal.close();
  }
});

test.each([false, true])(
  "reopen after interruption checks the original Pi submission (admitted: %s)",
  async (admitted) => {
    const first = await interactiveSession({
      turn: new Promise(() => {}),
      interrupt: admitted ? undefined : "before-admission",
    });
    try {
      expect((await first.send("ab".repeat(16))).status).toBe(202);
      await expect
        .poll(() => (admitted ? first.submitted.length : first.dispatched.length))
        .toBe(1);
    } finally {
      first.journal.close();
      await closeWebServer(server!, 0);
    }
    const { base, token, anotherLink, page, journal, dispatched, office, runEvents, send } =
      await interactiveSession();
    try {
      expect((await fetch(`${base}/session?token=${first.token}`)).status).toBe(400);
      const html = await page(anotherLink());
      expect(html.includes(unknown)).toBe(!admitted);
      if (!admitted) expect(html).not.toMatch(/push my branch|viewer:/);
      const stream = await readSessionStream(base, token, true);
      try {
        runEvents.publish(office.address, "C1", { type: "run_ended" });
        const frames = await stream.readUntil((seen) => seen.some((f) => f.type === "refresh"));
        expect(frames.find((f) => f.type === "snapshot")?.timelineHtml?.includes(unknown)).toBe(
          !admitted,
        );
        expect(frames.at(-1)?.timelineHtml?.includes(unknown)).toBe(!admitted);
      } finally {
        await stream.cancel();
      }
      await (await SessionStore.open(office, "C1:123")).close();
      expect(await page(anotherLink("C1:123"))).not.toContain(unknown);
      expect((await page()).includes(unknown)).toBe(!admitted);
      const session = await SessionStore.open(office, "C1");
      await session.reset();
      await session.close();
      expect((await fetch(`${base}/session?token=${token}`)).status).toBe(400);
      expect((await send("ab".repeat(16))).status).toBe(400);
      expect(await page(anotherLink())).not.toContain(unknown);
      expect(dispatched).toHaveLength(0);
      const db = new DatabaseSync(join(root, "viewer.sqlite"), { readOnly: true });
      try {
        expect(db.prepare("SELECT COUNT(*) AS n FROM viewer_claims").get()?.n).toBe(0);
        expect(db.prepare("SELECT COUNT(*) AS n FROM public_occurrences").get()?.n).toBe(1);
      } finally {
        db.close();
      }
    } finally {
      journal.close();
    }
  },
);

test("interruption before dispatch stays unknown on retry but cannot extend the link's lifetime", async () => {
  const { send, journal, dispatched, page } = await interactiveSession({
    interrupt: "materialize",
  });
  const id = "ab".repeat(16);
  try {
    expect((await send(id)).status).toBe(202);
    expect((await send(id)).status).toBe(409);
    expect(await page()).toContain(unknown);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
    expect((await send(id)).status).toBe(400);
    expect(await page()).not.toContain(unknown);
    expect(dispatched).toHaveLength(0);
  } finally {
    vi.restoreAllMocks();
    journal.close();
  }
});

test("a throw between claim and dispatch has the same unknown result live, on reload and on retry", async () => {
  const { base, token, send, page, dispatched, journal } = await interactiveSession({
    interrupt: "throw",
  });
  const stream = await readSessionStream(base, token);
  const id = "31".repeat(16);
  try {
    await stream.readUntil((seen) => seen.some((f) => f.type === "snapshot"));
    expect((await send(id)).status).toBe(202);
    const frames = await stream.readUntil((seen) => seen.some((f) => f.type === "error"));
    expect(frames.at(-1)).toMatchObject({
      message: expect.stringContaining(unknown),
      running: false,
    });
    expect(JSON.stringify(frames)).not.toContain("private dispatch failure");
    expect(await page()).toContain(unknown);
    const retry = await send(id);
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ error: expect.stringContaining(unknown) });
    expect(dispatched).toHaveLength(0);
  } finally {
    await stream.cancel();
    journal.close();
  }
});

test("a missing captured session returns 400 before reconciliation for page, SSE and POST", async () => {
  const { base, anotherLink, send, reconcile, journal } = await interactiveSession();
  const link = anotherLink("C1:missing");
  try {
    for (const route of ["session", "session/stream"]) {
      expect((await fetch(`${base}/${route}?token=${link}`)).status).toBe(400);
    }
    expect((await send("32".repeat(16), link)).status).toBe(400);
    expect(reconcile).not.toHaveBeenCalled();
  } finally {
    journal.close();
  }
});

test.each(["page", "retry"])(
  "expiry during %s reconciliation denies access without masking a genuine server error",
  async (route) => {
    const { base, token, send, dispatched, reconcile, journal } = await interactiveSession({
      interrupt: "before-admission",
    });
    const id = "33".repeat(16);
    const request = () => (route === "page" ? fetch(`${base}/session?token=${token}`) : send(id));
    const stream = await readSessionStream(base, token);
    try {
      await stream.readUntil((frames) => frames.some((f) => f.type === "snapshot"));
      expect((await send(id)).status).toBe(202);
      await stream.readUntil((frames) => frames.some((f) => f.type === "error"));
      await stream.cancel();
      reconcile.mockRejectedValueOnce(new Error("Session link no longer available"));
      expect((await request()).status).toBe(500);
      reconcile.mockImplementationOnce((state, occurrence) => {
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
        return journal.interruptedViewer(state, occurrence);
      });
      const response = await request();
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(unknown);
      expect(dispatched).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      await stream.cancel();
      journal.close();
    }
  },
);

test("an expired sender cannot misclassify the outcome for a still valid sibling stream", async () => {
  let resolve!: () => void;
  const turn = new Promise<void>((release) => {
    resolve = release;
  });
  const { base, anotherLink, send, page, dispatched, journal } = await interactiveSession({
    interrupt: "before-admission",
    turn,
  });
  const hour = 60 * 60 * 1000;
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 23 * hour);
  const link = anotherLink();
  const stream = await readSessionStream(base, link);
  try {
    await stream.readUntil((frames) => frames.some((f) => f.type === "snapshot"));
    const id = "34".repeat(16);
    expect((await send(id)).status).toBe(202);
    await expect.poll(() => dispatched.length).toBe(1);
    clock.mockReturnValue(now + 25 * hour);
    resolve();
    const frames = await stream.readUntil((seen) => seen.some((f) => f.type === "error"));
    expect(frames.at(-1)).toEqual({
      type: "error",
      message: expect.stringContaining(unknown),
      revision: 0,
      running: false,
    });
    expect(JSON.stringify(frames)).not.toMatch(/viewer:|push my branch|U1/);
    expect(JSON.stringify(frames)).not.toContain(id);
    expect(await page(link)).toContain(unknown);
    expect((await send(id)).status).toBe(400);
  } finally {
    resolve();
    clock.mockRestore();
    await stream.cancel();
    journal.close();
  }
});

test("viewer provisioning failure stays in the viewer without native notices", async () => {
  const { send, page, journal, postMessage } = await interactiveSession({ interrupt: "provision" });
  const id = "35".repeat(16);
  try {
    expect((await send(id)).status).toBe(202);
    await expect.poll(page).toContain(unknown);
    expect((await send(id)).status).toBe(409);
    expect(postMessage).not.toHaveBeenCalled();
    const db = new DatabaseSync(join(root, "viewer.sqlite"), { readOnly: true });
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM replies").get()?.n).toBe(0);
      expect(db.prepare("SELECT COUNT(*) AS n FROM public_staging").get()?.n).toBe(0);
    } finally {
      db.close();
    }
  } finally {
    journal.close();
  }
});

test.each(["materialization", "queue", "runner acquisition"])(
  "reset during %s cannot deliver a claimed viewer request to the replacement instance",
  async (boundary) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pause = vi.fn(() => gate);
    const run = vi.fn(async () => {
      if (boundary === "queue") await pause();
      return { stopReason: "stop" as const };
    });
    const sync = vi.fn();
    const runtime = createConversationRuntime({
      ...runtimeServices(root),
      models: MikanModels.create({ modelsJsonPath: join(root, "models.json") }),
      runnerFactory: async () => {
        if (boundary === "runner acquisition") await pause();
        return {
          run,
          syncChatHistory: sync,
          dispose: async () => {},
          compact: async () => ({ compacted: false }),
        };
      },
    });
    const { send, office, dispatched, submitted, journal, reconcile, page, anotherLink } =
      await interactiveSession({
        beforeMaterialize: boundary === "materialization" ? pause : undefined,
        runtime: boundary === "materialization" ? undefined : runtime,
      });
    try {
      expect((await send("36".repeat(16))).status).toBe(202);
      await expect.poll(() => pause.mock.calls.length).toBe(1);
      if (boundary === "queue") {
        expect((await send("37".repeat(16))).status).toBe(202);
        await expect.poll(() => dispatched.length).toBe(2);
      }
      const writer = await SessionStore.open(office, "C1");
      await writer.reset();
      await writer.close();
      release();
      await expect.poll(() => reconcile.mock.calls.length).toBe(boundary === "queue" ? 4 : 2);
      if (boundary === "materialization") {
        expect(dispatched).toHaveLength(0);
        expect(submitted).toHaveLength(0);
      }
      expect(run).toHaveBeenCalledTimes(boundary === "queue" ? 1 : 0);
      expect(sync).toHaveBeenCalledTimes(boundary === "queue" ? 1 : 0);
      expect(await page(anotherLink())).not.toContain(unknown);
    } finally {
      release();
      await runtime.shutdown();
      journal.close();
    }
  },
);

test("viewer rejects chat commands before claiming, launching a desktop, compacting or sending private replies", async () => {
  const openDesktop = vi.fn(async () => "stopped" as const);
  const compact = vi.fn(async () => ({ compacted: false as const }));
  const run = vi.fn(async () => ({ stopReason: "stop" as const }));
  const runtime = createConversationRuntime({
    ...runtimeServices(root),
    models: MikanModels.create({ modelsJsonPath: join(root, "models.json") }),
    portalBaseUrl: "https://example.com",
    openDesktop,
    runnerFactory: async () => ({
      run,
      syncChatHistory: vi.fn(),
      dispose: async () => {},
      compact,
    }),
  });
  const { send, journal, page, dispatched, postPrivate, reconcile } = await interactiveSession({
    runtime,
  });
  try {
    for (const text of [
      "/compact keep projects",
      "/pi-desktop",
      "/login",
      "/model",
      "session",
      "/stop",
      "/stop@mikan_bot",
      "/admin@mikan_bot",
      "/PI-AUTO-REPLY off",
      "/new",
    ]) {
      const response = await send("38".repeat(16), undefined, text);
      expect(response.status, text).toBe(400);
      expect(await response.json()).toEqual({
        ok: false,
        error: expect.stringContaining("original chat app"),
      });
    }
    expect(reconcile).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
    expect(compact).not.toHaveBeenCalled();
    expect(openDesktop).not.toHaveBeenCalled();
    expect(postPrivate).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(await page()).not.toContain(unknown);
  } finally {
    await runtime.shutdown();
    journal.close();
  }
});

test.each([
  "stop",
  "Explain /compact and /desktop",
  "/compact/file.txt",
  "/pi-example arg",
  "```sh\n/desktop\n```",
])("viewer accepts ordinary text %s", async (text) => {
  const { send, journal, submitted, dispatched } = await interactiveSession();
  try {
    const id = "39".repeat(16);
    expect((await send(id, undefined, "/compact")).status).toBe(400);
    const accepted = await send(id, undefined, text);
    expect(accepted.status).toBe(202);
    expect(accepted.headers.get("Mikan-Submission-Revision")).toBe("1");
    await expect.poll(() => submitted.length).toBe(1);
    expect(dispatched.map((event) => event.text)).toEqual([text]);
  } finally {
    journal.close();
  }
});

test("Telegram viewer delivers /compact@bot as unchanged input, not a compact command", async () => {
  const compact = vi.fn(async () => ({ compacted: false as const }));
  const inputs: string[] = [];
  const runtime: ReturnType<typeof createConversationRuntime> = createConversationRuntime({
    ...runtimeServices(root),
    models: MikanModels.create({ modelsJsonPath: join(root, "models.json") }),
    runnerFactory: async () => ({
      async run(input) {
        await admitInput(office, input);
        inputs.push(input.text);
        return { stopReason: "stop" };
      },
      syncChatHistory: vi.fn(),
      dispose: async () => {},
      compact,
    }),
  });
  const { office, send, journal, page, reconcile, postPrivate } = await interactiveSession({
    platform: "telegram",
    runtime,
  });
  const id = "40".repeat(16);
  const text = "/compact@mikan_bot";
  try {
    expect((await send(id, undefined, "/compact")).status).toBe(400);
    expect((await send(id, undefined, text)).status).toBe(202);
    await expect.poll(() => reconcile.mock.calls.length).toBe(2);
    expect(compact).not.toHaveBeenCalled();
    expect(postPrivate).not.toHaveBeenCalled();
    expect(inputs).toEqual([text]);
    expect(await page()).not.toContain(unknown);
    expect((await send(id, undefined, text)).status).toBe(202);
    expect(inputs).toEqual([text]);
  } finally {
    await runtime.shutdown();
    journal.close();
  }
});
