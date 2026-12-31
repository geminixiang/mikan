import { DatabaseSync } from "node:sqlite";
import { fileOutbox } from "../runtime/file-outbox.js";
import { createEventTool } from "../harness/tools/event.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { EventStore } from "../events/types.js";
import { createMikanTools } from "../harness/tools/index.js";
import { createOfficeAddress, officeKey } from "../office/index.js";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { TurnResponder } from "../harness/types.js";
import { conversationIdOf } from "../sessions/session-key.js";
import { runTestTool } from "./tool-api.js";

const address = createOfficeAddress("slack", "C1");
let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function eventStore(): EventStore {
  return {
    address,
    create: vi.fn(),
    list: vi.fn().mockResolvedValue([]),
    read: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };
}

function boundAttachTool(attachBytes: TurnResponder["attachBytes"]) {
  root = mkdtempSync(join(tmpdir(), "mikan-bind-run-"));
  const env = new NodeExecutionEnv({ cwd: root });
  const { tools, bindRun } = createMikanTools(
    { env: () => env },
    createEventTool(eventStore()),
    {},
  );
  bindRun({
    message: { address, sessionKey: "C1", conversationKind: "shared", userId: "U1" },
    responder: { attachBytes } as TurnResponder,
    platformName: "slack",
    runtimeWorkspaceRoot: join(root, officeKey(address)),
  });
  const attach = tools.find((tool) => tool.name === "attach");
  if (!attach) throw new Error("attach tool missing");
  return { attach, root };
}

describe("createMikanTools bindRun", () => {
  test.each([
    ["slack", "direct", "D1:1000.5", undefined, { thread: "1000.5" }],
    ["slack", "shared", "C1", "1000.5", {}],
    ["slack", "shared", "C1:event-run-123-old", undefined, {}],
    ["telegram", "shared", "-10:topic-42", "19", { thread: "topic-42" }],
    ["telegram", "direct", "10:19", "19", { thread: "19" }],
    ["discord", "shared", "123:456", "456", { thread: "456" }],
    ["discord", "shared", "123:456", undefined, { parentMessageId: "456" }],
    ["discord", "direct", "123:456", "456", { parentMessageId: "456" }],
  ] as const)(
    "binds events to the %s %s session %s (thread marker %s)",
    async (platform, conversationKind, sessionKey, threadTs, target) => {
      const conversationId = conversationIdOf(sessionKey);
      const runAddress = createOfficeAddress(platform, conversationId);
      const create = vi.fn().mockResolvedValue({ size: 1 });
      const { tools, bindRun } = createMikanTools(
        { env: () => undefined },
        createEventTool({ ...eventStore(), address: runAddress, create }),
        {},
      );
      bindRun({
        message: { address: runAddress, sessionKey, threadTs, conversationKind, userId: "U1" },
        responder: {} as TurnResponder,
        platformName: platform,
        runtimeWorkspaceRoot: "/workspace",
      });
      const event = tools.find((tool) => tool.name === "event")!;
      await runTestTool(event, { type: "immediate", text: "Check" });
      expect(create).toHaveBeenCalledWith(expect.any(String), {
        platform,
        conversationId,
        conversationKind,
        userId: "U1",
        type: "immediate",
        text: "Check",
        ...target,
      });
    },
  );

  test("only explicit linked-account events use the current DM turn and task's writer", async () => {
    const store = eventStore();
    const runAddress = createOfficeAddress("slack", "D1");
    const create = vi.fn().mockResolvedValue({ size: 1 });
    const { tools, bindRun } = createMikanTools(
      { env: () => undefined },
      createEventTool({ ...store, address: runAddress, create }),
      {},
    );
    const run = {
      message: {
        address: runAddress,
        sessionKey: "D1:1000.5",
        conversationKind: "direct" as const,
        userId: "U1",
      },
      responder: {} as TurnResponder,
      platformName: "slack",
      runtimeWorkspaceRoot: "/workspace",
    };
    const write = vi.fn(() => "work-actual.json");
    const schedule = vi.fn(() => write);
    bindRun({ ...run, schedule });
    const event = tools.find((tool) => tool.name === "event")!;
    const once = { type: "one-shot", at: "2099-01-01T09:00:00Z", text: "Check" };
    await runTestTool(event, { ...once, personalSchedule: true });
    expect(schedule).not.toHaveBeenCalled();
    const personal = { ...once, personal: true, filename: "ignored.json", userId: "U2" };
    const result = await runTestTool(event, personal, { taskId: 42 });
    expect(schedule).toHaveBeenCalledWith(42);
    expect(write).toHaveBeenCalledWith({
      ...once,
      platform: "slack",
      conversationId: "D1",
      conversationKind: "direct",
      thread: "1000.5",
      userId: "U1",
    });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("work-actual.json") });

    bindRun(run);
    await expect(runTestTool(event, personal)).rejects.toThrow(/personal/i);
    expect(write).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
  });

  test("attach uploads a staged copy of a workspace file through the run's responder", async () => {
    let uploaded: { content: string; title?: string } | undefined;
    const { attach, root: workspace } = boundAttachTool(async (bytes, _name, title) => {
      uploaded = { content: Buffer.from(bytes).toString("utf8"), title };
    });
    const conversationDir = join(workspace, officeKey(address));
    mkdirSync(conversationDir);
    writeFileSync(join(conversationDir, "report.txt"), "hello");

    await runTestTool(attach, { label: "share", path: "report.txt" });

    expect(uploaded).toEqual({ content: "hello", title: "report.txt" });
  });

  test("resumed attach cannot dispatch changed bytes after lost ACK; distinct tasks may send identical files", async () => {
    const target = {
      platform: "slack",
      installation: "team",
      office: "C1",
      thread: null,
      kind: "shared" as const,
      peer: "shared",
      occurrence: "1",
    };
    let outbox: ReturnType<typeof fileOutbox>;
    const { attach, root: workspace } = boundAttachTool((bytes, name, title, task) =>
      outbox.enqueue({ work: "work", task }, target, bytes, name, title),
    );
    const file = join(workspace, officeKey(address), "report.txt");
    mkdirSync(join(workspace, officeKey(address)));
    const upload = vi.fn(async () => {}).mockRejectedValueOnce(Error("lost ACK"));
    function boot() {
      const db = new DatabaseSync(join(workspace, "journal.sqlite"));
      outbox = fileOutbox(db, () => false);
      outbox.connect({ ...target, locateFile: async () => upload });
      return db;
    }
    const invoke = (taskId: number, title: string) =>
      runTestTool(attach, { label: "share", path: "report.txt", title }, { taskId });
    let db = boot();
    try {
      writeFileSync(file, "first");
      await expect(invoke(21, "first")).rejects.toThrow(/unknown/);
      db.close();
      db = boot();
      writeFileSync(file, "regenerated");
      await expect(invoke(21, "changed")).rejects.toThrow(/changed on replay/);
      expect(upload).toHaveBeenCalledTimes(1);
      await invoke(22, "changed");
      await invoke(23, "changed");
      await invoke(23, "changed");
      expect(upload).toHaveBeenCalledTimes(3);
    } finally {
      db.close();
    }
  });

  test("attach refuses paths outside the run's workspace", async () => {
    const uploadFile = vi.fn();
    const { attach } = boundAttachTool(uploadFile);

    await expect(runTestTool(attach, { label: "x", path: "../outside.txt" })).rejects.toThrow(
      /parent-directory traversal/,
    );
    expect(uploadFile).not.toHaveBeenCalled();
  });
});
