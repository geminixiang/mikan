import { historyReader } from "./fixtures/history-reader.js";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionStore } from "../sessions/session-store.js";
import { RUN_CAUSE_CUSTOM_TYPE } from "../runtime/types.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  FixtureChatHistory as ChatHistorySync,
  withTestSession,
  registerFixtureThread as registerThreadSession,
} from "./fixtures/history-session.js";
import { ChatHistorySync as AdmittedHistory } from "../sessions/chat-history-sync.js";
import { isCommandText } from "../adapters/commands/manifest.js";
import { bindChat } from "../office/bound-chat.js";
import { pinOfficeChat } from "../office/chat-file.js";
import { createOfficeAddress } from "../office/index.js";
import type { Office } from "../office/types.js";
import type { ThreadRootMessage } from "../runtime/types.js";
import { createWorkspace } from "./workspace-fixture.js";

let root: string;
let office: Office;
let conversationDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "chat-session-manager-test-"));
  office = createWorkspace({ root: join(root, "workspace"), stateDir: join(root, "state") }).office(
    createOfficeAddress("slack", "C123"),
  );
  office.ensure();
  conversationDir = office.stateDir;
  mkdirSync(conversationDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeLog(entries: object[]): void {
  writeFileSync(
    join(conversationDir, "log.jsonl"),
    entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    "utf-8",
  );
}

async function inspectSession(sessionKey: string) {
  const session = await SessionStore.inspect(office, sessionKey);
  if (!session) throw new Error(`No session for ${sessionKey}`);
  return session;
}

async function resolveScope(
  manager: ChatHistorySync,
  options: Parameters<ChatHistorySync["resolveSessionScope"]>[0],
): Promise<{ key: string; threadRootMessage: ThreadRootMessage | null }> {
  const scope = await manager.resolveSessionScope({
    ...options,
    chat: options.chat ?? historyReader(options.office),
  });
  return { key: options.sessionKey, threadRootMessage: scope.threadRootMessage };
}

async function readContextText(sessionFile: string): Promise<string> {
  const session = await inspectSession(sessionFile);
  const context = await session.buildSessionContext();
  return context.messages
    .map((message) => {
      return typeof message.content === "string"
        ? message.content
        : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    })
    .join("\n---\n");
}

async function sessionRaw(sessionFile: string): Promise<string> {
  const session = await inspectSession(sessionFile);
  return JSON.stringify(await session.getEntries());
}

async function countJsonlEntries(
  sessionFile: string,
  predicate: (entry: { type?: string; customType?: string }) => boolean,
): Promise<number> {
  const session = await inspectSession(sessionFile);
  const entries: Array<{ type?: string; customType?: string }> = [
    { type: "session" },
    ...(await session.getEntries()),
  ];
  return entries.filter(predicate).length;
}

async function syncViaRuntimePath(
  manager: ChatHistorySync,
  target: Office,
  sessionKey: string,
  contextFile: string,
  currentMessageId?: string,
): Promise<void> {
  const session = await SessionStore.open(target, contextFile);
  try {
    await manager.syncSessionManager({
      office: target,
      chat: historyReader(target),
      sessionKey,
      sessionManager: session,
      ...(currentMessageId !== undefined ? { currentMessageId } : {}),
    });
  } finally {
    await session.close();
  }
}

describe("ChatHistorySync", () => {
  test("a genuine history admission cannot initialize a sibling thread or outlive its receipt", async () => {
    const key = "C123:own",
      foreign = "C123:sibling";
    let retired!: () => Promise<unknown>;
    await withTestSession({ office, sessionKey: key }, async (storage) => {
      const manager = new AdmittedHistory({ isCommandText });
      retired = () => manager.resolveSessionScope({ storage, sessionKey: key });
      await expect(manager.resolveSessionScope({ storage, sessionKey: foreign })).rejects.toThrow(
        /Foreign session/,
      );
    });
    await expect(retired()).rejects.toThrow(/admitted work/);
    expect(await SessionStore.exists(office, foreign)).toBe(false);
    expect(await SessionStore.exists(office, key)).toBe(false);
  });
  test("a supplied office cannot bootstrap a transcript using an unregistered storage handle", async () => {
    const key = "C123:foreign";
    const manager = new AdmittedHistory({ isCommandText });
    const attempted = Reflect.apply(manager.resolveSessionScope, manager, [
      { office, sessionKey: key, storage: {}, chat: historyReader(office) },
    ]);
    await expect(attempted).rejects.toThrow(/admitted work/);
    expect(await SessionStore.exists(office, key)).toBe(false);
  });
  test.each(["C123", "C123:root"])(
    "bootstrap %s uses its admitted chat reader, not a raw Office log",
    async (sessionKey) => {
      writeLog([{ ts: "root", text: "unbound bytes" }]);
      const read = vi.fn().mockResolvedValue([
        Object.freeze({
          ts: "root",
          text: "admitted bytes",
          user: "U1",
          displayName: "Alice",
          isMessagingBot: false,
        }),
      ]);
      const manager = new ChatHistorySync({ isCommandText });
      const options = { office, sessionKey, chat: { read } };
      await manager.resolveSessionScope(options);
      const history = await readContextText(sessionKey);
      expect(history).toContain("admitted bytes");
      expect(history).not.toContain("unbound bytes");
      expect(history).toContain("Alice");
    },
  );

  test("a raw sessionKey attached to a chat projection cannot suppress its bot chunks", async () => {
    const lines = ["first", " second"].map((text) =>
      Object.freeze({ text, ts: "735", user: "bot", isMessagingBot: true, sessionKey: "foreign" }),
    );
    const chat = { read: vi.fn().mockResolvedValue(Object.freeze(lines)) };
    await new ChatHistorySync({ isCommandText }).resolveSessionScope({
      office,
      sessionKey: "C123",
      chat,
    });
    expect(await readContextText("C123")).toContain("first second");
    expect(lines.map((line) => line.text)).toEqual(["first", " second"]);
  });

  test("incremental sync rejects an expired receipt reader without importing raw office bytes", async () => {
    writeLog([{ ts: "735", text: "not admitted" }]);
    const session = await SessionStore.open(office, "C123");
    try {
      const options = {
        office,
        sessionKey: "C123",
        sessionManager: session,
        chat: { read: vi.fn().mockRejectedValue(new Error("expired receipt")) },
      };
      await expect(
        new ChatHistorySync({ isCommandText }).syncSessionManager(options),
      ).rejects.toThrow("expired receipt");
      expect(JSON.stringify(await session.getEntries())).not.toContain("not admitted");
    } finally {
      await session.close();
    }
  });

  test("a bootstrap with an Office address but no admitted chat reader cannot import chat bytes", async () => {
    writeLog([{ ts: "735", text: "unadmitted bootstrap bytes" }]);
    await new ChatHistorySync({ isCommandText }).resolveSessionScope({
      office,
      sessionKey: "C123",
    });
    expect(await readContextText("C123")).not.toContain("unadmitted bootstrap bytes");
  });

  test("failed bound history read does not fall back to raw Office bytes", async () => {
    writeLog([{ ts: "root", text: "unbound bytes" }]);
    const options = {
      office,
      sessionKey: "C123:root",
      chat: { read: vi.fn().mockRejectedValue(new Error("expired chat")) },
    };
    await expect(
      new ChatHistorySync({ isCommandText }).resolveSessionScope(options),
    ).rejects.toThrow("expired chat");
    expect(await SessionStore.exists(office, options.sessionKey)).toBe(false);
  });
  test("/new resets only its own session and keeps the others' context", async () => {
    writeLog([]);
    for (const key of ["C123", "C123:1000.1", "C123:2000.1"]) {
      const session = await SessionStore.open(office, key);
      await session.appendMessage({
        role: "user",
        content: [{ type: "text", text: `work in ${key}` }],
        timestamp: 1,
      });
      await session.close();
    }
    const manager = new ChatHistorySync({ isCommandText });

    await manager.resetSession({ office, chat: historyReader(office), sessionKey: "C123" });
    await manager.resetSession({ office, chat: historyReader(office), sessionKey: "C123:1000.1" });

    expect(await readContextText("C123")).not.toContain("work in C123");
    expect(await readContextText("C123:1000.1")).not.toContain("work in C123:1000.1");
    expect(await readContextText("C123:2000.1")).toContain("work in C123:2000.1");
    expect(await sessionRaw("C123")).toContain("work in C123");
  });

  test("reset accepts new IDs with the same text without replaying the old context", async () => {
    const before = {
      date: "2026-05-01T00:00:00.000Z",
      ts: "1000.0001",
      user: "U1",
      userName: "alice",
      text: "thanks",
      isMessagingBot: false,
    };
    writeLog([before]);
    let now = new Date("2026-05-01T00:00:01.000Z");
    const manager = new ChatHistorySync({ isCommandText, now: () => now });
    await manager.resolveSessionScope({ office, chat: historyReader(office), sessionKey: "C123" });
    now = new Date("2026-05-02T00:00:00.000Z");
    await manager.resetSession({ office, chat: historyReader(office), sessionKey: "C123" });
    writeLog([
      before,
      { ...before, date: "2026-05-02T00:00:01.000Z", ts: "2000.0001", userName: "bob", user: "U2" },
    ]);
    now = new Date("2026-05-02T00:00:02.000Z");
    await syncViaRuntimePath(manager, office, "C123", "C123");
    const text = await readContextText("C123");
    expect(text).toContain("[bob]: thanks");
    expect(text).not.toContain("[alice]: thanks");
    expect(text.match(/: thanks/g)).toHaveLength(1);

    await syncViaRuntimePath(manager, office, "C123", "C123");
    expect(await readContextText("C123")).toBe(text);
  });

  test("reset excludes pre-reset messages that are logged late", async () => {
    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        text: "already logged old message",
        isMessagingBot: false,
      },
    ]);
    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:10.000Z"),
    });
    await manager.resetSession({ office, chat: historyReader(office), sessionKey: "C123" });
    const freshFile = "C123";

    appendFileSync(
      join(conversationDir, "log.jsonl"),
      [
        JSON.stringify({
          date: "2026-05-01T00:00:05.000Z",
          ts: "1000.0002",
          user: "U1",
          text: "late pre-reset message",
          isMessagingBot: false,
        }),
        JSON.stringify({
          date: "2026-05-01T00:00:11.000Z",
          ts: "1000.0003",
          user: "U1",
          text: "new message",
          isMessagingBot: false,
        }),
      ].join("\n") + "\n",
    );

    await syncViaRuntimePath(manager, office, "C123", freshFile, "1000.0003");
    let text = await readContextText(freshFile);
    expect(text).not.toContain("already logged old message");
    expect(text).not.toContain("late pre-reset message");

    appendFileSync(
      join(conversationDir, "log.jsonl"),
      JSON.stringify({
        date: "2026-05-01T00:00:12.000Z",
        ts: "1000.0004",
        user: "U1",
        text: "following message",
        isMessagingBot: false,
      }) + "\n",
    );
    await syncViaRuntimePath(manager, office, "C123", freshFile, "1000.0004");
    text = await readContextText(freshFile);
    expect(text).toContain("new message");
    expect(text).not.toContain("late pre-reset message");
  });

  test("reset does not replay late records without a trustworthy event date", async () => {
    writeLog([]);
    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:10.000Z"),
    });
    await manager.resetSession({ office, chat: historyReader(office), sessionKey: "C123" });
    const freshFile = "C123";

    appendFileSync(
      join(conversationDir, "log.jsonl"),
      [
        JSON.stringify({
          ts: "opaque-platform-id",
          user: "U1",
          text: "undated stale message",
          isMessagingBot: false,
        }),
        JSON.stringify({
          date: "not-a-date",
          ts: "999999999999999999",
          user: "U1",
          text: "malformed stale message",
          isMessagingBot: false,
        }),
        JSON.stringify({
          date: "2026-05-01T00:00:11.000Z",
          ts: "new-platform-id",
          user: "U1",
          text: "dated new message",
          isMessagingBot: false,
        }),
      ].join("\n") + "\n",
    );

    await manager.resolveSessionScope({
      office,
      chat: historyReader(office),
      sessionKey: "C123",
      currentMessageId: "new-platform-id",
    });
    const text = await readContextText(freshFile);
    expect(text).not.toContain("undated stale message");
    expect(text).not.toContain("malformed stale message");
  });

  test("bootstraps a top-level session from the admitted log regardless of age and excludes current message", async () => {
    writeLog([
      {
        date: "2026-04-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "prior month",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0002",
        user: "U1",
        userName: "alice",
        text: "recent question",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:01.000Z",
        ts: "1000.0003",
        user: "bot",
        text: "recent answer",
        isMessagingBot: true,
      },
      {
        date: "2026-05-01T00:00:02.000Z",
        ts: "1000.0004",
        user: "U1",
        userName: "alice",
        text: "current message",
        isMessagingBot: false,
      },
    ]);

    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:03.000Z"),
    });

    const scope = await resolveScope(manager, {
      office,
      sessionKey: "C123",
      currentMessageId: "1000.0004",
    });

    const text = await readContextText(scope.key);
    expect(text).toContain("recent question");
    expect(text).toContain("recent answer");
    expect(text).toContain("prior month");
    expect(text).not.toContain("current message");
  });

  test("initial import and later sync keep more than 200 eligible messages without replay", async () => {
    const history = Array.from({ length: 410 }, (_, i) => ({
      date: "2026-01-01T00:00:00.000Z",
      ts: String(i + 1),
      user: "U1",
      text: `message-${i}`,
      isMessagingBot: false,
    }));
    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-01-02T00:00:00Z"),
    });
    writeLog(history.slice(0, 205));
    await resolveScope(manager, { office, sessionKey: "C123" });
    const count = () => countJsonlEntries("C123", (entry) => entry.type === "message");
    expect(await count()).toBe(205);
    writeLog(history);
    await syncViaRuntimePath(manager, office, "C123", "C123");
    expect(await count()).toBe(410);
    await syncViaRuntimePath(manager, office, "C123", "C123");
    expect(await count()).toBe(410);
  });

  test("bootstraps only history before the current message when a later message is already queued", async () => {
    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "completed history",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:01.000Z",
        ts: "1000.0002",
        user: "U1",
        userName: "alice",
        text: "current message",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:02.000Z",
        ts: "1000.0003",
        user: "U1",
        userName: "alice",
        text: "queued future message",
        isMessagingBot: false,
      },
    ]);

    await new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:03.000Z"),
    }).resolveSessionScope({
      office,
      chat: historyReader(office),
      sessionKey: "C123",
      currentMessageId: "1000.0002",
    });

    const text = await readContextText("C123");
    expect(text).toContain("completed history");
    expect(text).not.toContain("current message");
    expect(text).not.toContain("queued future message");
  });

  test("incremental sync does not append a later queued message before its turn", async () => {
    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "first turn",
        isMessagingBot: false,
      },
    ]);
    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:03.000Z"),
    });
    const scope = await resolveScope(manager, {
      office,
      sessionKey: "C123",
      currentMessageId: "1000.0001",
    });

    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "first turn",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:01.000Z",
        ts: "1000.0002",
        user: "bot",
        text: "first answer",
        isMessagingBot: true,
      },
      {
        date: "2026-05-01T00:00:02.000Z",
        ts: "1000.0003",
        user: "U1",
        userName: "alice",
        text: "current turn",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:03.000Z",
        ts: "1000.0004",
        user: "U1",
        userName: "alice",
        text: "queued future turn",
        isMessagingBot: false,
      },
    ]);

    const session = await SessionStore.open(office, scope.key);
    await manager.syncSessionManager({
      office,
      chat: historyReader(office),
      sessionKey: "C123",
      sessionManager: session,
      currentMessageId: "1000.0003",
    });
    await session.close();

    const text = await readContextText(scope.key);
    expect(text).toContain("first answer");
    expect(text).not.toContain("current turn");
    expect(text).not.toContain("queued future turn");
  });

  test.each([
    { sessionKey: "C123", reset: false },
    { sessionKey: "C123:1000.01", reset: false },
    { sessionKey: "C123", reset: true },
  ])(
    "a cold web turn uses the admitted prefix for root, bootstrap and sync ($sessionKey, reset: $reset)",
    async ({ sessionKey, reset }) => {
      const manager = new ChatHistorySync({ isCommandText, now: () => new Date(1000000) });
      if (reset) await manager.resetSession({ office, sessionKey });
      const threadTs = sessionKey.split(":")[1];
      const seed = {
        ts: "1000.01",
        date: new Date(1000010).toISOString(),
        text: "before admission 🍊",
        threadTs,
      };
      writeLog([
        { ts: "999.01", text: "before reset", date: new Date(999010).toISOString() },
        seed,
        { ts: "1000.02", threadTs, isMessagingBot: true, sessionKey, text: "own answer" },
      ]);
      const file = pinOfficeChat(office.workspace, office.address, "at-admission");
      try {
        const chat = bindChat(file, () => ({ sessionKey }));
        for (const entry of [
          { ...seed, text: "changed root" },
          { ts: "1000.03", threadTs, text: "queued future turn" },
        ])
          appendFileSync(office.logPath, `${JSON.stringify(entry)}\n`);
        const turn = { office, sessionKey, chat, currentMessageId: "viewer:fixture:submission" };
        const scope = await manager.resolveSessionScope(turn);
        expect(scope.threadRootMessage?.text).toBe(threadTs ? seed.text : undefined);
        const session = await SessionStore.open(office, sessionKey);
        try {
          await manager.syncSessionManager({ ...turn, sessionManager: session });
        } finally {
          await session.close();
        }
        const text = await readContextText(sessionKey);
        expect(text.match(/before admission 🍊/g)).toHaveLength(1);
        expect(text).not.toMatch(/changed root|queued future turn|own answer/);
        if (reset) expect(text).not.toContain("before reset");
        writeLog([]);
        await expect(manager.readSessionUpdate(turn)).rejects.toThrow(/truncated/);
      } finally {
        file.close();
      }
    },
  );

  test("coalesces streamed bot log chunks before importing history", async () => {
    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "question",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:01.000Z",
        ts: "1000.0002",
        user: "bot",
        text: "One",
        isMessagingBot: true,
      },
      {
        date: "2026-05-01T00:00:01.001Z",
        ts: "1000.0002",
        user: "bot",
        text: " two",
        isMessagingBot: true,
      },
      {
        date: "2026-05-01T00:00:01.002Z",
        ts: "1000.0002",
        user: "bot",
        text: " three",
        isMessagingBot: true,
      },
    ]);

    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:03.000Z"),
    });

    const scope = await resolveScope(manager, {
      office,
      sessionKey: "C123",
    });

    const text = await readContextText(scope.key);
    expect(text).toContain("question");
    expect(text).toContain("One two three");
    expect(await countJsonlEntries(scope.key, (entry) => entry.type === "message")).toBe(2);
  });

  async function channelWithRuns(): Promise<void> {
    const channel = await SessionStore.open(office, "C123");
    await channel.appendCustomEntry(RUN_CAUSE_CUSTOM_TYPE, { messageId: "1000.0001" });
    await channel.appendMessage({
      role: "user",
      content: [{ type: "text", text: "[alice]: run the build" }],
      timestamp: 1,
    });
    await channel.appendMessage(
      fauxAssistantMessage(fauxToolCall("bash", { command: "make" }, { id: "call-1" }), {
        stopReason: "toolUse",
      }),
    );
    await channel.appendMessage({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "bash",
      content: [{ type: "text", text: "build hash 4f2a9c" }],
      isError: false,
      timestamp: 3,
    });
    await channel.appendMessage(fauxAssistantMessage("done"));
    await channel.appendCustomEntry(RUN_CAUSE_CUSTOM_TYPE, { messageId: "1000.0003" });
    await channel.appendMessage({
      role: "user",
      content: [{ type: "text", text: "[bob]: later unrelated work" }],
      timestamp: 5,
    });
    await channel.close();
    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "run the build",
      },
      {
        date: "2026-05-01T00:00:01.000Z",
        ts: "1000.0002",
        user: "bot",
        text: "done",
        isMessagingBot: true,
        replyTo: "1000.0001",
        sessionKey: "C123",
      },
      {
        date: "2026-05-01T00:00:02.000Z",
        ts: "1000.0003",
        user: "U2",
        userName: "bob",
        text: "later unrelated work",
      },
      {
        date: "2026-05-01T00:00:03.000Z",
        ts: "1000.0004",
        threadTs: "1000.0002",
        user: "U1",
        userName: "alice",
        text: "what was that output?",
      },
      {
        date: "2026-05-01T00:00:04.000Z",
        ts: "1000.0005",
        threadTs: "1000.0001",
        user: "U3",
        userName: "carol",
        text: "earlier thread remark",
      },
      {
        date: "2026-05-01T00:00:05.000Z",
        ts: "1000.0006",
        threadTs: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "and the hash?",
      },
    ]);
  }

  test("chat correlation alone cannot authorize inheriting a parent transcript", async () => {
    await channelWithRuns();
    const manager = new ChatHistorySync({ isCommandText });
    const sessionKey = "C123:1000.0002";
    const readParent = vi.spyOn(SessionStore, "sessionEntries");
    try {
      await manager.resolveSessionScope({
        office,
        chat: historyReader(office),
        sessionKey,
        currentMessageId: "1000.0004",
      });
      expect(readParent).not.toHaveBeenCalled();
    } finally {
      readParent.mockRestore();
    }
    expect(await readContextText(sessionKey)).not.toContain("build hash 4f2a9c");
  });

  test("an unregistered thread under a channel answer or trigger sees only its chat", async () => {
    await channelWithRuns();
    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:06.000Z"),
    });
    const channelId = (await SessionStore.list(office)).find((session) => session.root)?.id;

    for (const [key, current] of [
      ["C123:1000.0002", "1000.0004"],
      ["C123:1000.0001", "1000.0006"],
    ] as const) {
      await manager.resolveSessionScope({
        office,
        chat: historyReader(office),
        sessionKey: key,
        currentMessageId: current,
      });
      const text = await readContextText(key);
      expect(text).not.toContain("build hash 4f2a9c");
      expect(text).not.toContain("later unrelated work");
      expect(text).not.toContain("and the hash?");
      expect(
        (await SessionStore.list(office)).find((session) => session.key === key)?.parentSessionId,
      ).not.toBe(channelId);
    }
    expect(await readContextText("C123:1000.0001")).toContain("[carol]: earlier thread remark");
  });

  test("a chat-only thread keeps a new message identical to its existing chat history", async () => {
    await channelWithRuns();
    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:07.000Z"),
    });
    const key = "C123:1000.0001";
    await manager.resolveSessionScope({
      office,
      chat: historyReader(office),
      sessionKey: key,
      currentMessageId: "1000.0006",
    });
    appendFileSync(
      office.logPath,
      `${JSON.stringify({
        date: "2026-05-01T00:00:06.000Z",
        ts: "1000.0007",
        threadTs: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "earlier thread remark",
      })}\n`,
    );
    await syncViaRuntimePath(manager, office, key, key);
    const text = await readContextText(key);
    expect(text.match(/: earlier thread remark/g)).toHaveLength(2);
    expect(text).not.toContain("build hash 4f2a9c");
    expect(await readContextText("C123")).not.toContain("earlier thread remark");

    await syncViaRuntimePath(manager, office, key, key);
    expect(await readContextText(key)).toBe(text);
  });

  function answeredChannel(answerText: string, answerSession = "C123") {
    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "run the build",
      },
      {
        date: "2026-05-01T00:00:01.000Z",
        ts: "1000.0002",
        user: "bot",
        text: answerText,
        isMessagingBot: true,
        replyTo: "1000.0001",
        sessionKey: answerSession,
      },
      {
        date: "2026-05-01T00:00:02.000Z",
        ts: "1000.0003",
        user: "bot",
        text: "an unrelated later answer",
        isMessagingBot: true,
        replyTo: "1000.0000",
        sessionKey: "C123",
      },
      {
        date: "2026-05-01T00:00:03.000Z",
        ts: "1000.0004",
        threadTs: "1000.0002",
        user: "U1",
        userName: "alice",
        text: "what were the warnings?",
      },
    ]);
  }
  const THREAD = "C123:1000.0002";
  const startThread = (currentMessageId = "1000.0005") =>
    new ChatHistorySync({ isCommandText }).resolveSessionScope({
      office,
      chat: historyReader(office),
      sessionKey: THREAD,
      currentMessageId,
    });

  test.each([
    ["a channel answer", "C123"],
    ["a recurring reminder's answer", "C123:event-run-1798344000000-hourly-report"],
  ])(
    "a thread under %s starts with that answer as an attributed chat line, without host signature, session link or the parent's work",
    async (_label, answerSession) => {
      await channelWithRuns();
      answeredChannel(
        "Build finished: 3 warnings\n\n_Triggered by @alice_ · session: https://mikan.example.com/session?t=mikan_link_a1b2",
        answerSession,
      );

      await startThread();

      const text = await readContextText(THREAD);
      expect(text.indexOf("[bot]: Build finished: 3 warnings")).toBeGreaterThan(-1);
      expect(text.indexOf("[bot]: Build finished: 3 warnings")).toBeLessThan(
        text.indexOf("[alice]: what were the warnings?"),
      );
      for (const absent of [
        "Triggered by",
        "session:",
        "mikan_link_a1b2",
        "build hash 4f2a9c",
        "unrelated later answer",
      ])
        expect(text).not.toContain(absent);
      const raw = await sessionRaw(THREAD);
      expect(raw).not.toContain('"role":"assistant"');
      expect(raw).not.toContain('"role":"system"');
    },
  );

  test("a long root answer is cut at the seed limit and says so", async () => {
    answeredChannel(`START ${"long answer ".repeat(1000)}END-OF-ANSWER`);

    await startThread();

    const text = await readContextText(THREAD);
    expect(text).toContain("[bot]: START long answer");
    expect(text).not.toContain("END-OF-ANSWER");
    expect(text).toContain("more characters; read the whole answer with the history tool");
    expect(text.length).toBeLessThan(4600);
  });

  test("the seeded root answer is neither repeated nor does it hide later thread messages when chat syncs again", async () => {
    answeredChannel("Build finished: 3 warnings");
    await startThread();
    appendFileSync(
      office.logPath,
      `${JSON.stringify({ date: "2026-05-01T00:00:09.000Z", ts: "1000.0009", threadTs: "1000.0002", user: "U2", userName: "bob", text: "a later thread remark" })}\n`,
    );
    const manager = new ChatHistorySync({ isCommandText });

    await syncViaRuntimePath(manager, office, THREAD, THREAD);
    await syncViaRuntimePath(manager, office, THREAD, THREAD);

    const text = await readContextText(THREAD);
    expect(text.match(/Build finished: 3 warnings/g)).toHaveLength(1);
    expect(text.match(/what were the warnings\?/g)).toHaveLength(1);
    expect(text.match(/a later thread remark/g)).toHaveLength(1);
  });

  test("a thread session that already exists is not seeded again; a root answer recorded later arrives with the next sync, once", async () => {
    writeLog([
      {
        date: "2026-05-01T00:00:03.000Z",
        ts: "1000.0004",
        threadTs: "1000.0002",
        user: "U1",
        userName: "alice",
        text: "what were the warnings?",
      },
    ]);
    await startThread();
    appendFileSync(
      office.logPath,
      `${JSON.stringify({ date: "2026-05-01T00:00:05.000Z", ts: "1000.0002", user: "bot", text: "Build finished: 3 warnings", isMessagingBot: true, replyTo: "1000.0001", sessionKey: "C123" })}\n`,
    );

    await startThread("1000.0006");
    expect(await readContextText(THREAD)).not.toContain("Build finished");

    const manager = new ChatHistorySync({ isCommandText });
    await syncViaRuntimePath(manager, office, THREAD, THREAD, "1000.0006");
    await syncViaRuntimePath(manager, office, THREAD, THREAD, "1000.0006");
    expect((await readContextText(THREAD)).match(/Build finished/g)).toHaveLength(1);
  });

  test("a person's root message is seeded once, and a root that is a command stays out", async () => {
    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0002",
        user: "U1",
        userName: "alice",
        text: "plain root question",
      },
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0010",
        user: "bot",
        text: "/model",
        isMessagingBot: false,
      },
    ]);
    await startThread();
    expect((await readContextText(THREAD)).match(/plain root question/g)).toHaveLength(1);

    const manager = new ChatHistorySync({ isCommandText });
    await manager.resolveSessionScope({
      office,
      chat: historyReader(office),
      sessionKey: "C123:1000.0010",
      currentMessageId: "1000.0011",
    });
    expect(await readContextText("C123:1000.0010")).toBe("");
  });

  const REPLY_THREAD = "C123:2000.0001";
  const logged = (line: Record<string, unknown>) =>
    appendFileSync(office.logPath, `${JSON.stringify(line)}\n`);
  const fromBot = (sessionKey: string) => ({ user: "bot", isMessagingBot: true, sessionKey });
  const at = (second: number) => ({
    date: `2026-05-01T00:00:${String(second).padStart(2, "0")}.000Z`,
  });
  function threadReplyModeChannel() {
    writeLog([
      { ...at(1), ts: "2000.0001", user: "U1", userName: "alice", text: "root question" },
      {
        ...at(2),
        ts: "2000.0003",
        threadTs: "1999.0001",
        ...fromBot("C123"),
        text: "OTHER THREAD ANSWER",
      },
      { ...at(3), ts: "2000.0004", ...fromBot("C123"), text: "TOP LEVEL ANSWER" },
    ]);
  }
  const mainAnswerInThread = (second: number, ts: string, text: string) =>
    logged({
      ...at(second),
      ts,
      threadTs: "2000.0001",
      ...fromBot("C123"),
      replyTo: "2000.0001",
      text,
    });
  const startReplyThread = (currentMessageId: string) =>
    new ChatHistorySync({ isCommandText }).resolveSessionScope({
      office,
      chat: historyReader(office),
      sessionKey: REPLY_THREAD,
      currentMessageId,
    });
  const syncReplyThread = (currentMessageId?: string) =>
    syncViaRuntimePath(
      new ChatHistorySync({ isCommandText }),
      office,
      REPLY_THREAD,
      REPLY_THREAD,
      currentMessageId,
    );
  const count = (text: string, part: string) => text.split(part).length - 1;

  test("a thread starts with the answers other sessions recorded inside it, and with none of its own or of other threads", async () => {
    threadReplyModeChannel();
    mainAnswerInThread(
      4,
      "2000.0002",
      `MAIN ANSWER ${"long ".repeat(1000)}TAIL\n\n_Triggered by @alice_ · session: https://mikan.example.com/session?t=mikan_link_c3d4`,
    );
    logged({
      ...at(5),
      ts: "2000.0005",
      threadTs: "2000.0001",
      ...fromBot(REPLY_THREAD),
      text: "OWN THREAD ANSWER",
    });
    logged({
      ...at(6),
      ts: "2000.0006",
      threadTs: "2000.0001",
      user: "U1",
      userName: "alice",
      text: "follow-up",
    });

    await startReplyThread("2000.0007");

    const text = await readContextText(REPLY_THREAD);
    expect(text.indexOf("[alice]: root question")).toBeLessThan(text.indexOf("[bot]: MAIN ANSWER"));
    expect(text.indexOf("[bot]: MAIN ANSWER")).toBeLessThan(text.indexOf("[alice]: follow-up"));
    expect(text).toContain("more characters; read the whole answer with the history tool");
    for (const absent of [
      "TAIL",
      "Triggered by",
      "mikan_link_c3d4",
      "OWN THREAD ANSWER",
      "OTHER THREAD ANSWER",
      "TOP LEVEL ANSWER",
    ])
      expect(text).not.toContain(absent);
    expect(await sessionRaw(REPLY_THREAD)).not.toContain('"role":"assistant"');
  });

  test("an answer the main session records in the thread after the thread session started arrives with the next sync, once", async () => {
    threadReplyModeChannel();
    logged({
      ...at(4),
      ts: "2000.0006",
      threadTs: "2000.0001",
      user: "U1",
      userName: "alice",
      text: "follow-up",
    });
    await startReplyThread("2000.0006");
    expect(await readContextText(REPLY_THREAD)).not.toContain("MAIN ANSWER");

    mainAnswerInThread(9, "2000.0002", "MAIN ANSWER arrived late");
    logged({
      ...at(9),
      ts: "2000.0007",
      threadTs: "2000.0001",
      ...fromBot(REPLY_THREAD),
      text: "OWN THREAD ANSWER",
    });
    logged({
      ...at(10),
      ts: "2000.0008",
      threadTs: "2000.0001",
      user: "U1",
      userName: "alice",
      text: "second follow-up",
    });
    await syncReplyThread("2000.0008");
    await syncReplyThread("2000.0008");
    await syncReplyThread();

    const text = await readContextText(REPLY_THREAD);
    expect(count(text, "[bot]: MAIN ANSWER arrived late")).toBe(1);
    expect(count(text, "root question")).toBe(1);
    expect(count(text, "second follow-up")).toBe(1);
    expect(text).not.toContain("TOP LEVEL ANSWER");
    expect(text).not.toContain("OWN THREAD ANSWER");
  });

  test("an answer that lands during a thread run is not lost when its recorded time is earlier than a message already synced", async () => {
    threadReplyModeChannel();
    logged({
      ...at(20),
      ts: "2000.0006",
      threadTs: "2000.0001",
      user: "U1",
      userName: "alice",
      text: "follow-up",
    });
    await startReplyThread("2000.0006");
    logged({
      ...at(30),
      ts: "2000.0008",
      threadTs: "2000.0001",
      user: "U1",
      userName: "alice",
      text: "second follow-up",
    });
    logged({
      ...at(31),
      ts: "2000.0009",
      threadTs: "2000.0001",
      user: "U1",
      userName: "alice",
      text: "third follow-up",
    });
    await syncReplyThread("2000.0009");

    mainAnswerInThread(25, "2000.0002", "MAIN ANSWER with a slow clock");
    logged({
      ...at(40),
      ts: "2000.0010",
      threadTs: "2000.0001",
      user: "U1",
      userName: "alice",
      text: "fourth follow-up",
    });
    await syncReplyThread("2000.0010");
    await syncReplyThread();

    const text = await readContextText(REPLY_THREAD);
    expect(count(text, "[bot]: MAIN ANSWER with a slow clock")).toBe(1);
    expect(count(text, "second follow-up")).toBe(1);
    expect(count(text, "third follow-up")).toBe(1);
  });

  test("a late answer that is the only new record does not move the sync mark back and re-add messages already synced", async () => {
    threadReplyModeChannel();
    const inThread = (second: number, text: string, ts?: string) =>
      logged({ ...at(second), ts, threadTs: "2000.0001", user: "U1", userName: "alice", text });
    inThread(20, "follow-up", "2000.0006");
    await startReplyThread("2000.0006");
    inThread(27, "REMARK WITHOUT AN ID");
    logged({
      ...at(28),
      threadTs: "2000.0001",
      ...fromBot("C123"),
      text: `EARLIER ANSWER ${"long ".repeat(1000)}`,
    });
    inThread(30, "second follow-up", "2000.0008");
    inThread(31, "third follow-up", "2000.0009");
    await syncReplyThread();

    mainAnswerInThread(25, "2000.0002", `LATE ANSWER ${"long ".repeat(1000)}`);
    await syncReplyThread();
    await syncReplyThread();
    await syncReplyThread();
    inThread(40, "fourth follow-up", "2000.0010");
    await syncReplyThread("2000.0010");
    await syncReplyThread();
    await syncReplyThread();

    const text = await readContextText(REPLY_THREAD);
    for (const once of [
      "[bot]: LATE ANSWER",
      "[bot]: EARLIER ANSWER",
      "REMARK WITHOUT AN ID",
      "second follow-up",
      "third follow-up",
      "fourth follow-up",
    ])
      expect(count(text, once), once).toBe(1);
  });

  test.each([
    ["a thread", REPLY_THREAD, "2000.0001"],
    ["the main session", "C123", undefined],
  ])(
    "in %s a trailing message without an ID is added once and does not reset the sync mark",
    async (_label, sessionKey, threadTs) => {
      writeLog([
        { ...at(1), ts: "2000.0001", user: "U1", userName: "alice", text: "root question" },
      ]);
      const say = (second: number, text: string, ts?: string) =>
        logged({ ...at(second), ts, threadTs, user: "U1", userName: "alice", text });
      const manager = new ChatHistorySync({ isCommandText });
      const sync = (currentMessageId?: string) =>
        syncViaRuntimePath(manager, office, sessionKey, sessionKey, currentMessageId);
      say(20, "numbered follow-up", "2000.0006");
      await manager.resolveSessionScope({
        office,
        chat: historyReader(office),
        sessionKey,
        currentMessageId: "2000.0006",
      });
      say(27, "REMARK WITHOUT AN ID");
      await sync();
      await sync();
      await sync();
      say(30, "SAME WORDS TWICE");
      say(31, "SAME WORDS TWICE");
      await sync();
      await sync();
      say(40, "later numbered follow-up", "2000.0010");
      await sync("2000.0010");
      await sync();
      await sync();

      const text = await readContextText(sessionKey);
      expect(count(text, "REMARK WITHOUT AN ID")).toBe(1);
      expect(count(text, "SAME WORDS TWICE")).toBe(2);
      expect(count(text, "numbered follow-up")).toBe(2);
      expect(count(text, "root question")).toBe(1);
    },
  );

  test.each([
    ["a thread", REPLY_THREAD, "2000.0001"],
    ["the main session", "C123", undefined],
  ])(
    "in %s a person's message the history read records late is added once, though a newer message was synced first",
    async (_label, sessionKey, threadTs) => {
      writeLog([
        { ...at(1), ts: "2000.0001", user: "U1", userName: "alice", text: "root question" },
      ]);
      const say = (second: number, text: string, ts: string) =>
        logged({ ...at(second), ts, threadTs, user: "U1", userName: "alice", text });
      const manager = new ChatHistorySync({ isCommandText });
      const sync = (currentMessageId?: string) =>
        syncViaRuntimePath(manager, office, sessionKey, sessionKey, currentMessageId);
      say(10, "before the outage", "2000.0010");
      await manager.resolveSessionScope({
        office,
        chat: historyReader(office),
        sessionKey,
        currentMessageId: "2000.0099",
      });
      say(40, "typed after the restart", "2000.0040");
      say(41, "the question that runs", "2000.0041");
      await sync("2000.0041");

      say(20, "SENT WHILE MIKAN WAS DOWN", "2000.0020");
      logged({
        ...at(21),
        ts: "2000.0021",
        threadTs,
        user: "bot:B9",
        displayName: "deploy-bot",
        isMessagingBot: true,
        text: "ANOTHER APP WHILE MIKAN WAS DOWN",
      });
      say(50, "the next question", "2000.0050");
      await sync("2000.0050");
      await sync();
      await sync();

      const text = await readContextText(sessionKey);
      for (const once of [
        "SENT WHILE MIKAN WAS DOWN",
        "ANOTHER APP WHILE MIKAN WAS DOWN",
        "before the outage",
        "typed after the restart",
      ])
        expect(count(text, once), once).toBe(1);
    },
  );

  const before = (minutes: number) => ({
    date: new Date(Date.parse("2026-05-01T00:00:00.000Z") - minutes * 60_000).toISOString(),
  });

  test("history recorded late from before the session's first message stays in the log and out of the session", async () => {
    writeLog([{ ...at(1), ts: "2000.0001", user: "U1", userName: "alice", text: "root question" }]);
    const say = (when: { date: string }, text: string, ts: string) =>
      logged({ ...when, ts, user: "U1", userName: "alice", text });
    const manager = new ChatHistorySync({ isCommandText });
    const sync = (currentMessageId?: string) =>
      syncViaRuntimePath(manager, office, "C123", "C123", currentMessageId);
    await manager.resolveSessionScope({
      office,
      chat: historyReader(office),
      sessionKey: "C123",
      currentMessageId: "2000.0099",
    });
    say(at(40), "typed after the restart", "2000.0040");
    say(at(41), "the question that runs", "2000.0041");
    await sync("2000.0041");

    for (let page = 0; page < 300; page++)
      say(before(300 - page), `OLD HISTORY ${page}`, `1900.${String(page).padStart(4, "0")}`);
    say(at(20), "SENT WHILE MIKAN WAS DOWN", "2000.0020");
    say(at(50), "the next question", "2000.0050");
    await sync("2000.0050");
    await sync();

    const text = await readContextText("C123");
    expect(count(text, "OLD HISTORY")).toBe(0);
    expect(count(text, "SENT WHILE MIKAN WAS DOWN")).toBe(1);
    expect(count(text, "typed after the restart")).toBe(1);
    expect(count(readFileSync(office.logPath, "utf8"), "OLD HISTORY")).toBe(300);
  });

  test("a session that began with a live message takes in what it missed since, not the older history read afterwards", async () => {
    const say = (when: { date: string }, text: string, ts: string) =>
      logged({ ...when, ts, user: "U1", userName: "alice", text });
    const manager = new ChatHistorySync({ isCommandText });
    const sync = (currentMessageId?: string) =>
      syncViaRuntimePath(manager, office, "C123", "C123", currentMessageId);
    say(at(30), "first message this office ever logged", "2000.0030");
    await manager.resolveSessionScope({
      office,
      chat: historyReader(office),
      sessionKey: "C123",
      currentMessageId: "2000.0030",
    });
    const session = await SessionStore.open(office, "C123");
    try {
      await session.appendCustomEntry(RUN_CAUSE_CUSTOM_TYPE, { messageId: "2000.0030" });
      await session.appendMessage({
        role: "user",
        content: [{ type: "text", text: "first message this office ever logged" }],
        timestamp: Date.parse(at(30).date),
      });
    } finally {
      await session.close();
    }
    say(at(45), "a later remark", "2000.0045");
    await sync();

    say(before(60), "OLD HISTORY", "1900.0001");
    say(at(40), "SENT WHILE MIKAN WAS DOWN", "2000.0040");
    await sync();
    await sync();

    const text = await readContextText("C123");
    expect(count(text, "OLD HISTORY")).toBe(0);
    expect(count(text, "SENT WHILE MIKAN WAS DOWN")).toBe(1);
    expect(count(text, "a later remark")).toBe(1);
  });

  test("another session's answer recorded late still reaches a thread, whatever time it carries", async () => {
    threadReplyModeChannel();
    logged({
      ...at(20),
      ts: "2000.0006",
      threadTs: "2000.0001",
      user: "U1",
      userName: "alice",
      text: "follow-up",
    });
    await startReplyThread("2000.0006");
    logged({
      ...at(30),
      ts: "2000.0008",
      threadTs: "2000.0001",
      user: "U1",
      userName: "alice",
      text: "second follow-up",
    });
    await syncReplyThread();

    logged({
      ...before(5),
      ts: "1999.0500",
      threadTs: "2000.0001",
      ...fromBot("C123"),
      replyTo: "2000.0001",
      text: "MAIN ANSWER stamped before the thread began",
    });
    await syncReplyThread();
    await syncReplyThread();

    expect(count(await readContextText(REPLY_THREAD), "MAIN ANSWER stamped before")).toBe(1);
  });

  test.each([
    ["in separate syncs", true],
    ["in one sync", false],
  ])(
    "a repeated message without an ID that follows a newer numbered message is kept: %s",
    async (_label, syncBetween) => {
      writeLog([
        { ...at(1), ts: "2000.0001", user: "U1", userName: "alice", text: "root question" },
      ]);
      const say = (second: number, text: string, ts?: string) =>
        logged({ ...at(second), ts, user: "U1", userName: "alice", text });
      const manager = new ChatHistorySync({ isCommandText });
      const sync = () => syncViaRuntimePath(manager, office, "C123", "C123");
      await manager.resolveSessionScope({
        office,
        chat: historyReader(office),
        sessionKey: "C123",
        currentMessageId: "2000.0099",
      });
      say(10, "yes");
      if (syncBetween) await sync();
      say(20, "a numbered message", "2000.0002");
      if (syncBetween) await sync();
      say(30, "yes");
      await sync();
      await sync();
      say(40, "yes");
      await sync();
      await sync();

      const text = await readContextText("C123");
      expect(count(text, "[alice]: yes")).toBe(3);
      expect(count(text, "a numbered message")).toBe(1);
    },
  );

  test("a long answer recorded without a message ID is added once however often chat syncs", async () => {
    threadReplyModeChannel();
    logged({
      ...at(4),
      ts: "2000.0006",
      threadTs: "2000.0001",
      user: "U1",
      userName: "alice",
      text: "follow-up",
    });
    await startReplyThread("2000.0006");
    logged({
      ...at(9),
      threadTs: "2000.0001",
      ...fromBot("C123"),
      text: `UNNUMBERED ANSWER ${"long ".repeat(1000)}`,
    });

    await syncReplyThread();
    await syncReplyThread();
    logged({
      ...at(12),
      ts: "2000.0008",
      threadTs: "2000.0001",
      user: "U1",
      userName: "alice",
      text: "second follow-up",
    });
    await syncReplyThread("2000.0008");
    await syncReplyThread();

    const text = await readContextText(REPLY_THREAD);
    expect(count(text, "[bot]: UNNUMBERED ANSWER")).toBe(1);
    expect(count(text, "second follow-up")).toBe(1);
  });

  test("a thread forked from a long answer does not get that answer again as a chat line", async () => {
    const answer = `FORKED ANSWER ${"long ".repeat(1000)}END`;
    const parent = await SessionStore.open(office, "C123");
    await parent.appendMessage({
      role: "user",
      content: [{ type: "text", text: "[alice]: root question" }],
      timestamp: 1,
    });
    await parent.appendMessage(fauxAssistantMessage(answer));
    const answerEntry = (await parent.getEntries()).at(-1)!.id;
    await parent.close();
    const key = "C123:2000.0002";
    expect(await SessionStore.forkRun(office, key, "C123", answerEntry, [])).toBe(true);
    writeLog([
      {
        date: "2026-05-01T00:00:01.000Z",
        ts: "2000.0001",
        user: "U1",
        userName: "alice",
        text: "root question",
      },
      {
        date: "2026-05-01T00:00:02.000Z",
        ts: "2000.0002",
        ...fromBot("C123"),
        replyTo: "2000.0001",
        text: `${answer}\n\n_Triggered by @alice_`,
      },
      {
        date: "2026-05-01T00:00:03.000Z",
        ts: "2000.0003",
        threadTs: "2000.0002",
        user: "U1",
        userName: "alice",
        text: "thread follow-up",
      },
    ]);
    const manager = new ChatHistorySync({ isCommandText });

    await syncViaRuntimePath(manager, office, key, key);
    await syncViaRuntimePath(manager, office, key, key);

    const text = await readContextText(key);
    expect(count(text, "FORKED ANSWER")).toBe(1);
    expect(text).not.toContain("[bot]:");
    expect(count(text, "thread follow-up")).toBe(1);
  });

  test("the main session's own sync still leaves every recorded answer out", async () => {
    threadReplyModeChannel();
    mainAnswerInThread(4, "2000.0002", "MAIN ANSWER in thread");
    const manager = new ChatHistorySync({ isCommandText });
    await manager.resolveSessionScope({
      office,
      chat: historyReader(office),
      sessionKey: "C123",
      currentMessageId: "2000.0099",
    });
    await syncViaRuntimePath(manager, office, "C123", "C123");

    const text = await readContextText("C123");
    expect(text).toContain("[alice]: root question");
    for (const absent of ["MAIN ANSWER", "TOP LEVEL ANSWER", "OTHER THREAD ANSWER"])
      expect(text).not.toContain(absent);
  });

  test("a session may only leave out its own answers, and gets other sessions' answers from its own thread alone", async () => {
    threadReplyModeChannel();
    mainAnswerInThread(4, "2000.0002", "MAIN ANSWER in thread");
    const range = { offset: 0, limit: 100 };
    const file = pinOfficeChat(office.workspace, office.address);
    try {
      const admitted = bindChat(file, () => ({ sessionKey: REPLY_THREAD }));
      const lines = await admitted.read({ ...range, omitAnswersOf: REPLY_THREAD });
      expect(lines.map((line) => line.text)).toEqual(["root question", "MAIN ANSWER in thread"]);
      expect(lines.map((line) => line.sessionAnswer)).toEqual([false, true]);
      await expect(admitted.read({ ...range, omitAnswersOf: "C123:1999.0001" })).rejects.toThrow();
      await expect(admitted.read({ ...range, omitAnswersOf: "C999:2000.0001" })).rejects.toThrow();
      await expect(
        admitted.read({ ...range, omitAnswersOf: REPLY_THREAD, omitSessionAnswers: true }),
      ).rejects.toThrow();
      expect(
        (await admitted.read({ ...range, omitSessionAnswers: true })).map((line) => line.text),
      ).toEqual(["root question"]);
    } finally {
      file.close();
    }
  });

  test("a thread no run caused starts from its root and its own replies alone", async () => {
    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "top-level context",
      },
      {
        date: "2026-05-01T00:01:00.000Z",
        ts: "2000.0001",
        user: "U2",
        userName: "bob",
        text: "thread root",
      },
      {
        date: "2026-05-01T00:01:01.000Z",
        ts: "2000.0002",
        threadTs: "2000.0001",
        user: "U3",
        userName: "carol",
        text: "thread remark",
      },
      {
        date: "2026-05-01T00:01:02.000Z",
        ts: "2000.0003",
        threadTs: "2000.0001",
        user: "U2",
        userName: "bob",
        text: "current thread message",
      },
    ]);
    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:01:03.000Z"),
    });

    const scope = await resolveScope(manager, {
      office,
      sessionKey: "C123:2000.0001",
      currentMessageId: "2000.0003",
    });

    expect(scope.threadRootMessage?.text).toBe("thread root");
    const text = await readContextText(scope.key);
    expect(text).toContain("[bob]: thread root");
    expect(text).toContain("[carol]: thread remark");
    expect(text).not.toContain("top-level context");
    expect(text).not.toContain("current thread message");
  });

  test("sync adds other bots' messages as chat lines and leaves run answers to their sessions", async () => {
    await (await SessionStore.open(office, "C123")).close();
    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "bot:B1",
        userName: "deploybot",
        text: "deploy finished",
        isMessagingBot: true,
      },
      {
        date: "2026-05-01T00:00:01.000Z",
        ts: "1000.0002",
        user: "bot",
        text: "answer from a thread run",
        isMessagingBot: true,
        replyTo: "999.0001",
        sessionKey: "C123:999.0001",
      },
      {
        date: "2026-05-01T00:00:02.000Z",
        ts: "1000.0003",
        user: "bot",
        text: "Stopped.",
        isMessagingBot: true,
      },
    ]);
    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:03.000Z"),
    });

    await syncViaRuntimePath(manager, office, "C123", "C123");

    const inspection = await inspectSession("C123");
    const messages = (await inspection.buildSessionContext()).messages;
    expect(messages.every((message) => message.role === "user")).toBe(true);
    const text = await readContextText("C123");
    expect(text).toContain("[deploybot]: deploy finished");
    expect(text).toContain("[bot]: Stopped.");
    expect(text).not.toContain("answer from a thread run");
  });

  test.each(["alice", "bob"])(
    "keeps a later identical message from %s and does not replay it on the next sync",
    async (userName) => {
      const first = {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "thanks",
        isMessagingBot: false,
      };
      writeLog([first]);
      const manager = new ChatHistorySync({
        isCommandText,
        now: () => new Date("2026-05-02T00:00:03.000Z"),
      });
      await manager.resolveSessionScope({
        office,
        chat: historyReader(office),
        sessionKey: "C123",
      });
      writeLog([
        first,
        {
          ...first,
          date: "2026-05-02T00:00:00.000Z",
          ts: "2000.0001",
          user: userName === "alice" ? "U1" : "U2",
          userName,
        },
        {
          ...first,
          date: "2026-05-02T00:00:01.000Z",
          ts: "2000.0002",
          text: "different",
        },
      ]);

      await syncViaRuntimePath(manager, office, "C123", "C123");
      const firstSync = await readContextText("C123");
      expect(firstSync.match(/: thanks/g)).toHaveLength(2);
      expect(firstSync).toContain(`[${userName}]: thanks`);
      expect(firstSync).toContain("different");

      await syncViaRuntimePath(manager, office, "C123", "C123");
      expect(await readContextText("C123")).toBe(firstSync);
    },
  );

  test("a run-cause without an admitted user message does not hide the trigger from history", async () => {
    const trigger = {
      date: "2026-05-01T00:00:00.000Z",
      ts: "1000.0001",
      user: "U1",
      userName: "alice",
      text: "request before authentication failed",
      isMessagingBot: false,
    };
    writeLog([trigger]);
    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:03.000Z"),
    });
    await manager.resolveSessionScope({
      office,
      chat: historyReader(office),
      sessionKey: "C123",
      currentMessageId: trigger.ts,
    });
    const session = await SessionStore.open(office, "C123");
    try {
      await session.appendCustomEntry(RUN_CAUSE_CUSTOM_TYPE, { messageId: trigger.ts });
    } finally {
      await session.close();
    }
    writeLog([trigger, { ...trigger, ts: "1000.0002", text: "other passive history" }]);
    await syncViaRuntimePath(manager, office, "C123", "C123");
    expect(await readContextText("C123")).toContain("other passive history");

    writeLog([trigger]);
    await syncViaRuntimePath(manager, office, "C123", "C123");
    expect(await readContextText("C123")).toContain("request before authentication failed");
  });

  test("run-cause IDs exclude handled prompts without excluding a later identical message", async () => {
    const trigger = {
      date: "2026-05-01T00:00:00.000Z",
      ts: "1000.0001",
      user: "U1",
      userName: "alice",
      text: "thanks",
      isMessagingBot: false,
    };
    writeLog([trigger]);
    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:04.000Z"),
    });
    await manager.resolveSessionScope({
      office,
      chat: historyReader(office),
      sessionKey: "C123",
      currentMessageId: trigger.ts,
    });
    const session = await SessionStore.open(office, "C123");
    try {
      await session.appendCustomEntry(RUN_CAUSE_CUSTOM_TYPE, { messageId: trigger.ts });
      await session.appendMessage({
        role: "user",
        content: [{ type: "text", text: "[2026-05-01 00:00:00+00:00] [alice]: thanks" }],
        timestamp: 1,
      });
    } finally {
      await session.close();
    }
    writeLog([trigger, { ...trigger, ts: "1000.0002", text: "between runs" }]);
    await syncViaRuntimePath(manager, office, "C123", "C123");
    expect((await readContextText("C123")).match(/: thanks/g)).toHaveLength(1);

    appendFileSync(office.logPath, `${JSON.stringify({ ...trigger, ts: "1000.0003" })}\n`);
    await syncViaRuntimePath(manager, office, "C123", "C123");
    expect((await readContextText("C123")).match(/: thanks/g)).toHaveLength(2);
  });

  test("syncs passive top-level chat messages into an existing session", async () => {
    const logEntries = [
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "k0",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:01.000Z",
        ts: "1000.0002",
        user: "U1",
        userName: "alice",
        text: "k1",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:02.000Z",
        ts: "1000.0003",
        user: "U1",
        userName: "alice",
        text: "next one is?",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:03.000Z",
        ts: "1000.0004",
        user: "bot",
        text: "k2",
        isMessagingBot: true,
      },
      {
        date: "2026-05-01T00:00:04.000Z",
        ts: "1000.0005",
        user: "U1",
        userName: "alice",
        text: "/pi-session",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:05.000Z",
        ts: "1000.0006",
        user: "U1",
        userName: "alice",
        text: "thread0",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:06.000Z",
        ts: "1000.0007",
        user: "U1",
        userName: "alice",
        text: "thread1",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:07.000Z",
        ts: "1000.0008",
        user: "U1",
        userName: "alice",
        text: "current question",
        isMessagingBot: false,
      },
    ];
    writeLog(logEntries.slice(0, 3));

    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:08.000Z"),
    });
    const firstScope = await resolveScope(manager, {
      office,
      sessionKey: "C123",
      currentMessageId: "1000.0003",
    });
    const session = await SessionStore.open(office, firstScope.key);
    await session.appendCustomEntry(RUN_CAUSE_CUSTOM_TYPE, { messageId: "1000.0003" });
    await session.appendMessage({
      role: "user",
      content: [{ type: "text", text: "[2026-05-01 00:00:02+00:00] [alice]: next one is?" }],
      timestamp: 1,
    });
    await session.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "k2" }],
      api: "platform-history",
      provider: "platform-history",
      model: "platform-history",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 2,
    });
    await session.close();
    writeLog(logEntries);

    const secondScope = await resolveScope(manager, {
      office,
      sessionKey: "C123",
      currentMessageId: "1000.0008",
    });
    const syncSession = await SessionStore.open(office, secondScope.key);
    try {
      await manager.syncSessionManager({
        office,
        chat: historyReader(office),
        sessionKey: "C123",
        sessionManager: syncSession,
        currentMessageId: "1000.0008",
      });
    } finally {
      await syncSession.close();
    }

    const text = await readContextText(secondScope.key);
    expect(text).toContain("k0");
    expect(text).toContain("k1");
    expect(text).toContain("k2");
    expect(text).toContain("thread0");
    expect(text).toContain("thread1");
    expect(text).not.toContain("/pi-session");
    expect(text).not.toContain("current question");
    expect((await sessionRaw(secondScope.key)).match(/next one is\?/g)).toHaveLength(1);
    expect((await sessionRaw(secondScope.key)).match(/\bk2\b/g)).toHaveLength(1);
  });

  test("does not drop messages while syncing an existing top-level session", async () => {
    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "seed",
        isMessagingBot: false,
      },
    ]);

    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:04.000Z"),
    });
    const firstScope = await resolveScope(manager, {
      office,
      sessionKey: "C123",
    });

    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "seed",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:01.000Z",
        ts: "1000.0002",
        user: "U1",
        userName: "alice",
        text: "sync0",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:02.000Z",
        ts: "1000.0003",
        user: "U1",
        userName: "alice",
        text: "sync1",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:03.000Z",
        ts: "1000.0004",
        user: "U1",
        userName: "alice",
        text: "sync2",
        isMessagingBot: false,
      },
    ]);

    const secondScope = await resolveScope(manager, {
      office,
      sessionKey: "C123",
    });
    await syncViaRuntimePath(manager, office, "C123", secondScope.key);

    expect(secondScope.key).toBe(firstScope.key);
    const text = await readContextText(secondScope.key);
    expect(text).toContain("seed");
    expect(text).toContain("sync0");
    expect(text).toContain("sync1");
    expect(text).toContain("sync2");
  });

  test("a rebuilt log does not replay synced IDs or hide a new identical message", async () => {
    const first = {
      date: "2026-05-01T00:00:00.000Z",
      ts: "1000.0001",
      user: "U1",
      userName: "alice",
      text: "thanks",
      isMessagingBot: false,
    };
    const second = { ...first, ts: "1000.0002", user: "U2", userName: "bob" };
    const watermark = { ...first, ts: "1000.0003", text: "watermark" };
    writeLog([first]);
    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:03.000Z"),
    });
    await manager.resolveSessionScope({ office, chat: historyReader(office), sessionKey: "C123" });
    writeLog([first, second, watermark]);
    await syncViaRuntimePath(manager, office, "C123", "C123");
    expect((await readContextText("C123")).match(/: thanks/g)).toHaveLength(2);

    writeLog([first, second, { ...first, ts: "1000.0004", user: "U3", userName: "charlie" }]);
    await syncViaRuntimePath(manager, office, "C123", "C123");
    const text = await readContextText("C123");
    expect(text.match(/: thanks/g)).toHaveLength(3);
    expect(text).toContain("[charlie]: thanks");
    expect(text.match(/: watermark/g)).toHaveLength(1);

    await syncViaRuntimePath(manager, office, "C123", "C123");
    expect(await readContextText("C123")).toBe(text);
  });

  test("recovers when log rebuild removes the existing sync watermark", async () => {
    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "seed",
        isMessagingBot: false,
      },
    ]);

    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:03.000Z"),
    });
    const firstScope = await resolveScope(manager, {
      office,
      sessionKey: "C123",
    });

    writeLog([
      {
        date: "2026-05-01T00:00:02.000Z",
        ts: "1000.0003",
        user: "U1",
        userName: "alice",
        text: "rebuilt history",
        isMessagingBot: false,
      },
    ]);
    appendFileSync(
      join(conversationDir, "log.jsonl"),
      `${JSON.stringify({
        date: "2026-05-01T00:00:03.000Z",
        ts: "1000.0004",
        user: "U1",
        userName: "alice",
        text: "after rebuild",
        isMessagingBot: false,
      })}\n`,
      "utf-8",
    );

    const secondScope = await resolveScope(manager, {
      office,
      sessionKey: "C123",
    });
    await syncViaRuntimePath(manager, office, "C123", secondScope.key);

    expect(secondScope.key).toBe(firstScope.key);
    const text = await readContextText(secondScope.key);
    expect(text).toContain("seed");
    expect(text).toContain("rebuilt history");
    expect(text).toContain("after rebuild");
    expect((await sessionRaw(secondScope.key)).match(/\bseed\b/g)).toHaveLength(1);
  });

  test("recognizes mikan's posted reply as the model's own and never feeds the signature back", async () => {
    const logEntries = [
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "hi",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:01.000Z",
        ts: "1000.0002",
        user: "bot",
        text: "✓ Look up the greeting\n\nHi! What can I help you with?\n\n_Triggered by @alice_",
        isMessagingBot: true,
      },
      {
        date: "2026-05-01T00:00:02.000Z",
        ts: "1000.0003",
        user: "bot",
        text: "Scheduled digest ready.\n\n_Triggered by [event: daily.json]_ · session: https://mikan.example.com/session?token=t",
        isMessagingBot: true,
      },
      {
        date: "2026-05-01T00:00:03.000Z",
        ts: "1000.0004",
        user: "U1",
        userName: "alice",
        text: "hi again",
        isMessagingBot: false,
      },
    ];
    writeLog(logEntries.slice(0, 1));
    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:04.000Z"),
    });
    const firstScope = await resolveScope(manager, {
      office,
      sessionKey: "C123",
      currentMessageId: "1000.0001",
    });
    const session = await SessionStore.open(office, firstScope.key);
    await session.appendMessage({
      role: "user",
      content: [{ type: "text", text: "[2026-05-01 00:00:00+00:00] [alice]: hi" }],
      timestamp: 1,
    });
    await session.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Hi! What can I help you with?\n_Triggered by @alice" }],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 2,
    });
    await session.close();
    writeLog(logEntries);

    const scope = await resolveScope(manager, {
      office,
      sessionKey: "C123",
      currentMessageId: "1000.0004",
    });
    const syncSession = await SessionStore.open(office, scope.key);
    try {
      await manager.syncSessionManager({
        office,
        chat: historyReader(office),
        sessionKey: "C123",
        sessionManager: syncSession,
        currentMessageId: "1000.0004",
      });
    } finally {
      await syncSession.close();
    }

    const raw = await sessionRaw(scope.key);
    expect(raw.match(/What can I help you with/g)).toHaveLength(1);
    expect(raw).not.toContain("Look up the greeting");
    expect(raw).toContain("Scheduled digest ready.");
    expect(raw.match(/Triggered by/g)).toHaveLength(1);
  });

  test("does not duplicate user-only bootstrapped history after the first assistant reply", async () => {
    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "u0",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:01.000Z",
        ts: "1000.0002",
        user: "U1",
        userName: "alice",
        text: "u1",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:02.000Z",
        ts: "1000.0003",
        user: "U1",
        userName: "alice",
        text: "current message",
        isMessagingBot: false,
      },
    ]);

    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:03.000Z"),
    });
    const scope = await resolveScope(manager, {
      office,
      sessionKey: "C123",
      currentMessageId: "1000.0003",
    });

    const session = await SessionStore.open(office, scope.key);
    try {
      await session.appendMessage({
        role: "user",
        content: [{ type: "text", text: "[alice]: current message" }],
        timestamp: 1,
      });
      await session.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "u2" }],
        api: "platform-history",
        provider: "platform-history",
        model: "platform-history",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 2,
      });
    } finally {
      await session.close();
    }
    await syncViaRuntimePath(manager, office, scope.key, scope.key, "1000.0003");

    expect(await countJsonlEntries(scope.key, (entry) => entry.type === "session")).toBe(1);
    expect(
      await countJsonlEntries(
        scope.key,
        (entry) => entry.type === "custom" && entry.customType === "mikan.chat_sync",
      ),
    ).toBe(1);
    const raw = await sessionRaw(scope.key);
    for (const message of [/\bu0\b/g, /\bu1\b/g, /current message/g, /\bu2\b/g]) {
      expect(raw.match(message)).toHaveLength(1);
    }
  });

  test("thread bootstrap sync is a no-op when only the represented root is in scope", async () => {
    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "top-level context",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:01.000Z",
        ts: "2000.0001",
        user: "U1",
        userName: "alice",
        text: "thread root",
        isMessagingBot: false,
      },
      {
        date: "2026-05-01T00:00:02.000Z",
        ts: "2000.0002",
        threadTs: "2000.0001",
        user: "U1",
        userName: "alice",
        text: "current thread question",
        isMessagingBot: false,
      },
    ]);

    const manager = new ChatHistorySync({
      isCommandText,
      now: () => new Date("2026-05-01T00:00:03.000Z"),
    });
    const scope = await resolveScope(manager, {
      office,
      sessionKey: "C123:2000.0001",
      currentMessageId: "2000.0002",
    });
    await syncViaRuntimePath(manager, office, scope.key, scope.key, "2000.0002");

    expect(
      await countJsonlEntries(
        scope.key,
        (entry) => entry.type === "custom" && entry.customType === "mikan.chat_sync",
      ),
    ).toBe(1);
  });

  test("pre-registered thread sessions skip log bootstrap", async () => {
    writeLog([
      {
        date: "2026-05-01T00:00:00.000Z",
        ts: "1000.0001",
        user: "U1",
        userName: "alice",
        text: "channel history should not leak",
        isMessagingBot: false,
      },
    ]);

    await registerThreadSession({ office, sessionKey: "C123:2000.0001" });

    const manager = new ChatHistorySync({ isCommandText });
    const scope = await resolveScope(manager, {
      office,
      sessionKey: "C123:2000.0001",
    });

    expect(await SessionStore.exists(office, "C123:2000.0001")).toBe(true);
    expect(await sessionRaw(scope.key)).not.toContain("channel history should not leak");
  });
});

import { fauxProvider, type MutableModels } from "@earendil-works/pi-ai";
import { MikanAgentSession } from "../harness/session.js";
import { MikanModels } from "../harness/models.js";
async function promptWithSmallWindow(store: SessionStore, answers: string[]): Promise<string[]> {
  const models = MikanModels.create({ modelsJsonPath: join(root, "models.json") });
  const faux = fauxProvider({ models: [{ id: "small-window", contextWindow: 4096 }] });
  (models.models as MutableModels).setProvider(faux.provider);
  const requests: string[] = [];
  const session = new MikanAgentSession({
    model: faux.getModel(),
    models,
    sessionStore: store,
    tools: [],
    thinkingLevel: "off",
    systemPrompt: "test",
    settings: {
      compaction: {
        enabled: true,
        reserveTokens: 512,
        keepRecentTokens: 256,
        backgroundTokens: 0,
      },
    },
  });
  faux.setResponses(
    answers.map((text) => (ctx) => {
      requests.push(JSON.stringify(ctx.messages));
      return fauxAssistantMessage(text);
    }),
  );
  await session.prompt("continue here");
  return requests;
}

const wordy = (minute: number, ts: string, text: string) => ({
  date: new Date(Date.parse("2020-01-01T00:00:00.000Z") + minute * 60_000).toISOString(),
  ts,
  user: "U1",
  text: `${text} ${"text ".repeat(20)}`,
  isMessagingBot: false,
});

test("Pi Durable compacts old imported history before generation and reopening does not replay it", async () => {
  const key = "C123";
  const manager = new ChatHistorySync({ isCommandText });
  writeLog(
    Array.from({ length: 240 }, (_, i) => wordy(0, `${100 + i}.1`, `old-entry-${i}-boundary`)),
  );
  await resolveScope(manager, { office, sessionKey: key });
  const store = await SessionStore.open(office, key);
  const id = store.getSessionId();
  try {
    const requests = await promptWithSmallWindow(store, ["summary-of-old-entries", "final-answer"]);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain("old-entry-0-boundary");
    expect(requests[1]).toContain("summary-of-old-entries");
    expect(requests[1]).not.toContain("old-entry-0-boundary");
    expect(requests[1]).toContain("continue here");
  } finally {
    await store.close();
  }
  await syncViaRuntimePath(manager, office, key, key);
  const again = await SessionStore.open(office, key);
  try {
    expect(again.getSessionId()).toBe(id);
    const entries = await again.getEntries();
    expect(entries.filter((e) => e.type === "compaction")).toHaveLength(1);
    expect(entries.filter((e) => e.type === "message" && e.history)).toHaveLength(240);
  } finally {
    await again.close();
  }
});

test("history a session takes in late is compacted before generation like any other history", async () => {
  const key = "C123";
  const manager = new ChatHistorySync({ isCommandText });
  writeLog([wordy(0, "100.1", "before-the-outage")]);
  await resolveScope(manager, { office, sessionKey: key });
  appendFileSync(office.logPath, `${JSON.stringify(wordy(900, "900.1", "typed-after-restart"))}\n`);
  await syncViaRuntimePath(manager, office, key, key);
  for (let i = 0; i < 240; i++)
    appendFileSync(
      office.logPath,
      `${JSON.stringify(wordy(1 + i, `${200 + i}.1`, `late-entry-${i}-boundary`))}\n`,
    );
  await syncViaRuntimePath(manager, office, key, key);

  const store = await SessionStore.open(office, key);
  try {
    expect(
      (await store.getEntries()).filter((e) => e.type === "message" && e.history),
    ).toHaveLength(242);
    const requests = await promptWithSmallWindow(store, [
      "summary-of-late-entries",
      "final-answer",
    ]);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain("late-entry-0-boundary");
    expect(requests[1]).toContain("summary-of-late-entries");
    expect(requests[1]).not.toContain("late-entry-0-boundary");
    expect(requests[1]).toContain("continue here");
  } finally {
    await store.close();
  }
});
