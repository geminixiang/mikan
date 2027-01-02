import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { OfficeEventStore } from "../events/index.js";
import type { EventPayload, EventStore } from "../events/types.js";
import { createEventTool } from "../harness/tools/event.js";
import { createOfficeAddress } from "../office/index.js";
import type { Office } from "../office/types.js";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { callableTool } from "./tool-api.js";
import { createWorkspace } from "./workspace-fixture.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mikan-event-tool-test-"));
  mkdirSync(join(dir, "workspace"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function office(platform: "slack" | "discord" = "slack", conversationId = "C123"): Office {
  const value = createWorkspace({
    root: join(dir, "workspace"),
    stateDir: join(dir, "state"),
  }).office(createOfficeAddress(platform, conversationId));
  value.ensure();
  return value;
}

const context = {
  platform: "slack",
  conversationId: "C123",
  conversationKind: "shared" as const,
  userId: "U123",
};

function firstText(result: { content: readonly (TextContent | ImageContent)[] }): string {
  const first = result.content[0];
  if (first?.type !== "text") throw new Error("expected the first tool result content to be text");
  return first.text;
}

function officeTool(own: Office = office()) {
  const created = createEventTool(new OfficeEventStore(own.eventFiles()));
  created.setEventContext(context);
  return { ...created, own };
}

function fakeStore(overrides: Partial<EventStore>): EventStore {
  return {
    address: createOfficeAddress("slack", "C123"),
    async create() {
      throw new Error("not implemented");
    },
    async list() {
      return [];
    },
    async read() {
      throw new Error("not implemented");
    },
    async update() {
      throw new Error("not implemented");
    },
    async delete() {},
    ...overrides,
  };
}

describe("createEventTool", () => {
  test("describes office scope and the fixed session destination", () => {
    const { tool } = createEventTool(fakeStore({}));
    const task = tool.parameters.properties.text;
    expect(tool.description).toMatch(/other offices' events cannot be listed/i);
    expect(tool.description).toContain("current session");
    expect(tool.description).toContain("thread or topic");
    expect(tool.description).toContain("original session");
    for (const key of ["thread", "threadTs", "parentMessageId", "sessionKey"])
      expect(tool.parameters.properties).not.toHaveProperty(key);
    expect(task).toHaveProperty("description", expect.stringMatching(/self-contained/i));
    expect(JSON.stringify([tool.description, task])).not.toMatch(
      /do not inherit normal conversation history/i,
    );
  });

  test.each(["work", " Work Report "])(
    "keeps ordinary %s prefixes editable",
    async (filenamePrefix) => {
      const { tool } = officeTool();
      const event = callableTool(tool);
      await event.execute("create", { type: "immediate", text: "Check", filenamePrefix });
      const [{ filename }] = JSON.parse(
        firstText(await event.execute("list", { action: "list" })),
      ).events;
      expect(filename).not.toMatch(/^work-/);
      await event.execute("edit", {
        action: "update",
        filename,
        type: "immediate",
        text: "Review",
      });
    },
  );

  test("same-millisecond creates from separate sessions in an office keep both reminders", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1700000000001);
    const { tool, own } = officeTool();
    const other = officeTool(own);
    other.setEventContext({ ...context, userId: "U456", thread: "1000.1" });
    const once = { type: "one-shot", at: "2099-01-01T09:00:00Z" };
    const results = await Promise.all([
      callableTool(tool).execute("first", { ...once, text: "First" }),
      callableTool(other.tool).execute("second", { ...once, text: "Second" }),
    ]);
    const records = await new OfficeEventStore(own.eventFiles()).list();
    expect(records).toHaveLength(2);
    for (const [index, text] of ["First", "Second"].entries()) {
      const record = records.find((entry) => entry.payload?.text === text)!;
      expect(firstText(results[index]!)).toContain(record.filename);
      expect(record.payload?.userId).toBe(index === 0 ? "U123" : "U456");
      expect(record.payload?.thread).toBe(index === 0 ? undefined : "1000.1");
    }
  });

  test("writes a top-level Slack event into the office's host-only events dir", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1700000000000);
    const { tool, own } = officeTool();

    const result = await callableTool(tool).execute("call-1", {
      label: "deploy",
      type: "immediate",
      text: "Check deployment status",
      filenamePrefix: " Deploy / Prod ",
    });

    const files = readdirSync(join(own.stateDir, "events"));
    expect(files).toEqual(["deploy-prod-1700000000000.json"]);
    expect(
      JSON.parse(readFileSync(join(join(own.stateDir, "events"), files[0]!), "utf-8")),
    ).toEqual({
      registrationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      type: "immediate",
      platform: "slack",
      conversationId: "C123",
      conversationKind: "shared",
      userId: "U123",
      text: "Check deployment status",
    });
    expect(existsSync(join(dir, "workspace", "events"))).toBe(false);
    expect(firstText(result)).toContain("Queued immediate event deploy-prod-1700000000000.json");
  });

  test("ignores model-supplied destinations and never moves an event to the editor's session", async () => {
    const { tool, setEventContext } = officeTool();
    const event = callableTool(tool);
    setEventContext({ ...context, thread: "1000.1" });
    const result = await event.execute("create", {
      type: "immediate",
      text: "Check",
      thread: "2000.2",
      parentMessageId: "123",
      sessionKey: "C999:2000.2",
    });
    expect(firstText(result)).toContain("1000.1");
    const [record] = JSON.parse(firstText(await event.execute("list", { action: "list" }))).events;
    expect(record.payload).toEqual({
      ...context,
      thread: "1000.1",
      type: "immediate",
      text: "Check",
    });

    setEventContext({ ...context, userId: "U456", thread: "3000.3" });
    const { filename } = record;
    const update = await event.execute("update", {
      action: "update",
      filename,
      type: "periodic",
      schedule: "0 9 * * *",
      timezone: "UTC",
      text: "Check again",
    });
    expect(firstText(update)).not.toContain("3000.3");
    const read = await event.execute("read", { action: "read", filename });
    expect(JSON.parse(firstText(read)).payload).toMatchObject({
      type: "periodic",
      thread: "1000.1",
      userId: context.userId,
      text: "Check again",
    });
  });

  test.each([
    [{ parentMessageId: "123" }, { thread: "456" }],
    [{ thread: "456" }, { parentMessageId: "123" }],
  ] as const)("Discord edits preserve the original route %j from %j", async (original, editor) => {
    const { tool, setEventContext, own } = officeTool(office("discord"));
    const event = callableTool(tool);
    const base = { ...context, platform: "discord" };
    setEventContext({ ...base, ...original });
    await event.execute("create", { type: "immediate", text: "Check" });
    const [filename] = readdirSync(join(own.stateDir, "events"));
    setEventContext({ ...base, ...editor });
    const updated = await event.execute("edit", {
      action: "update",
      filename,
      type: "immediate",
      text: "New",
    });
    expect(firstText(updated)).toContain("original session");
    const result = await event.execute("read", { action: "read", filename });
    expect(JSON.parse(firstText(result)).payload).toEqual({
      ...base,
      ...original,
      type: "immediate",
      text: "New",
    });
  });

  test("refuses a conflicting Discord thread and reply in host context", async () => {
    const { tool, setEventContext } = officeTool(office("discord", "C123"));
    setEventContext({ ...context, platform: "discord", thread: "456", parentMessageId: "456" });
    await expect(
      callableTool(tool).execute("create", { type: "immediate", text: "Check" }),
    ).rejects.toThrow(/destination/);
  });

  test("creates through the injected store", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1700000000002);
    const writes: Array<{ filename: string; payload: EventPayload }> = [];
    const { tool, setEventContext } = createEventTool(
      fakeStore({
        async create(filename, payload) {
          writes.push({ filename, payload });
          return { path: `/state/events/${filename}`, size: 123 };
        },
      }),
    );
    setEventContext(context);

    await callableTool(tool).execute("call-1", {
      type: "immediate",
      text: "Check",
      filenamePrefix: "deploy",
    });

    expect(writes).toEqual([
      {
        filename: "deploy-1700000000002.json",
        payload: {
          type: "immediate",
          platform: "slack",
          conversationId: "C123",
          conversationKind: "shared",
          userId: "U123",
          text: "Check",
        },
      },
    ]);
  });

  test("uses the stored personal marker to correct a time without replacing the reminder via office tools", async () => {
    const filename = "work-legacy.json";
    const dm = { ...context, conversationKind: "direct" as const };
    const payload = {
      ...dm,
      type: "periodic" as const,
      text: "Review",
      schedule: "38 5 * * *",
      timezone: "Asia/Taipei",
    };
    const read = vi
      .fn()
      .mockResolvedValue({ filename, payload, personalSchedule: true, size: 1, mtimeMs: 1 });
    const store = fakeStore({ read, update: vi.fn(), create: vi.fn(), delete: vi.fn() });
    const { tool, setEventContext } = createEventTool(store);
    const event = callableTool(tool);
    const write = vi.fn(() => "work-updated.json");
    const schedule = vi.fn(() => write);
    setEventContext({ ...dm, schedule });
    const change = {
      action: "update",
      filename,
      type: "periodic",
      text: "Review",
      schedule: "38 17 * * *",
      timezone: payload.timezone,
    };
    const result = firstText(await event.execute("correct", change));
    expect(schedule).toHaveBeenCalledWith(1);
    expect(write).toHaveBeenCalledWith({ ...payload, schedule: change.schedule }, filename);
    expect(result).toContain("Updated periodic event work-updated.json");
    expect(result).toContain("17:38");

    const cancellation = new AbortController();
    const pending = event.execute("cancelled", change, cancellation.signal);
    cancellation.abort(Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
    write.mockImplementationOnce(() => {
      throw Error("owner mismatch");
    });
    await expect(event.execute("wrong-owner", change)).rejects.toThrow("owner mismatch");
    await expect(event.execute("downgrade", { ...change, personal: false })).rejects.toThrow(
      /personal/i,
    );
    setEventContext(dm);
    await expect(event.execute("unverified", change)).rejects.toThrow(/personal/i);
    expect(write).toHaveBeenCalledTimes(2);
    for (const action of [store.create, store.update, store.delete])
      expect(action).not.toHaveBeenCalled();
  });

  test("cannot add personal access to an ordinary event, an immediate event or a shared turn", async () => {
    const { tool, setEventContext, own } = officeTool();
    const event = callableTool(tool);
    const schedule = vi.fn();
    const dm = { ...context, conversationKind: "direct" as const, schedule };
    setEventContext(dm);
    const once = { type: "one-shot", at: "2099-01-01T09:00:00Z", text: "Check" };
    await expect(event.execute("blank", { ...once, text: "  ", personal: true })).rejects.toThrow(
      /text/,
    );
    await event.execute("ordinary", once);
    const [filename] = readdirSync(join(own.stateDir, "events"));
    await expect(
      event.execute("upgrade", { ...once, action: "update", filename, personal: true }),
    ).rejects.toThrow(/personal/i);
    await expect(
      event.execute("immediate", { type: "immediate", text: "Check", personal: true }),
    ).rejects.toThrow(/immediate/i);
    setEventContext({ ...context, schedule });
    await expect(event.execute("shared", { ...once, personal: true })).rejects.toThrow(/personal/i);
    expect(schedule).not.toHaveBeenCalled();
    expect(readdirSync(join(own.stateDir, "events"))).toEqual([filename]);
  });

  test("surfaces store write failures", async () => {
    const { tool, setEventContext } = createEventTool(
      fakeStore({
        async create() {
          throw new Error("control plane unavailable");
        },
      }),
    );
    setEventContext(context);
    await expect(
      callableTool(tool).execute("call-1", { type: "immediate", text: "x" }),
    ).rejects.toThrow("control plane unavailable");
  });

  test("refuses a context that does not match the store's office", async () => {
    const { tool, setEventContext } = createEventTool(new OfficeEventStore(office().eventFiles()));
    setEventContext({ ...context, conversationId: "C999" });
    await expect(
      callableTool(tool).execute("call-1", { type: "immediate", text: "x" }),
    ).rejects.toThrow("Event context does not match the current office");
    await expect(callableTool(tool).execute("call-2", { action: "list" })).rejects.toThrow(
      "Event context does not match the current office",
    );
  });

  test("offers no list scope, and an injected one still lists only this office", async () => {
    await new OfficeEventStore(office("slack", "C999").eventFiles()).create("foreign.json", {
      type: "immediate",
      platform: "slack",
      conversationId: "C999",
      text: "PRIVATE_FIXTURE",
    });
    const { tool } = officeTool(office("slack", "C123"));

    expect(Object.keys(tool.parameters.properties)).not.toContain("scope");
    const result = await callableTool(tool).execute(
      "call-1",
      JSON.parse('{"action":"list","scope":"all"}'),
    );
    const listing = JSON.parse(firstText(result));
    expect(listing).toEqual({ conversationId: "C123", events: [] });
  });

  test("another office's events are unreachable by filename", async () => {
    const other = office("slack", "C999");
    await new OfficeEventStore(other.eventFiles()).create("foreign.json", {
      type: "immediate",
      platform: "slack",
      conversationId: "C999",
      text: "PRIVATE_FIXTURE",
    });
    const { tool } = officeTool(office("slack", "C123"));

    for (const action of ["read", "update", "delete"] as const) {
      await expect(
        callableTool(tool).execute("foreign", {
          action,
          filename: "foreign.json",
          type: "immediate",
          text: "REPLACEMENT_FIXTURE",
        }),
      ).rejects.toThrow(/not found in the current office/);
    }
    expect((await new OfficeEventStore(other.eventFiles()).read("foreign.json")).payload.text).toBe(
      "PRIVATE_FIXTURE",
    );
    const listed = await callableTool(tool).execute("list", { action: "list" });
    expect(firstText(listed)).not.toContain("foreign.json");
  });

  test("supports list, read, update, and delete", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1700000000003);
    const { tool, own } = officeTool();
    await callableTool(tool).execute("call-1", {
      type: "immediate",
      text: "Check deployment status",
      filenamePrefix: "deploy",
    });

    const listResult = await callableTool(tool).execute("call-2", { action: "list" });
    expect(firstText(listResult)).toContain("deploy-1700000000003.json");

    const readResult = await callableTool(tool).execute("call-3", {
      action: "read",
      filename: "deploy-1700000000003.json",
    });
    expect(firstText(readResult)).toContain("Check deployment status");

    await callableTool(tool).execute("call-4", {
      action: "update",
      filename: "deploy-1700000000003.json",
      type: "periodic",
      text: "Check deployment status daily",
      schedule: "0 9 * * *",
      timezone: "Asia/Taipei",
    });
    const path = join(join(own.stateDir, "events"), "deploy-1700000000003.json");
    expect(JSON.parse(readFileSync(path, "utf-8"))).toMatchObject({
      type: "periodic",
      text: "Check deployment status daily",
      schedule: "0 9 * * *",
      timezone: "Asia/Taipei",
    });

    const upcoming = await callableTool(tool).execute("list-updated", { action: "list" });
    expect(JSON.parse(firstText(upcoming)).events[0].nextRun).toBe("2023-11-15T01:00:00.000Z");
    await callableTool(tool).execute("call-5", {
      action: "delete",
      filename: "deploy-1700000000003.json",
    });
    expect(existsSync(path)).toBe(false);
  });

  test("periodic event result lists the next runs in the event timezone", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-29T06:00:00Z"));
    vi.useFakeTimers({ now: Date.parse("2026-09-29T06:00:00Z"), toFake: ["Date"] });
    try {
      const { tool } = officeTool();
      const result = await callableTool(tool).execute("call-1", {
        type: "periodic",
        text: "weekly review",
        schedule: "30 9 * * 1",
        timezone: "Asia/Taipei",
      });

      expect(firstText(result)).toContain(
        "Next runs: Mon 2026-10-05 09:30, Mon 2026-10-12 09:30, Mon 2026-10-19 09:30 (Asia/Taipei)",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("rejects an invalid periodic schedule before writing the event", async () => {
    const { tool, own } = officeTool();
    await expect(
      callableTool(tool).execute("call-1", {
        type: "periodic",
        text: "x",
        schedule: "30 9 * * Monday-ish",
        timezone: "Asia/Taipei",
      }),
    ).rejects.toThrow("Invalid cron `schedule`");
    expect(
      existsSync(join(own.stateDir, "events")) ? readdirSync(join(own.stateDir, "events")) : [],
    ).toEqual([]);
  });

  test("requires event context before execution", async () => {
    const { tool } = createEventTool(new OfficeEventStore(office().eventFiles()));
    await expect(
      callableTool(tool).execute("call-1", { type: "immediate", text: "x" }),
    ).rejects.toThrow("Event context not configured");
  });

  test("top-level one-shot event carries no thread state", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1700000000200);
    const { tool, own } = officeTool();
    await callableTool(tool).execute("call-1", {
      type: "one-shot",
      text: "Follow up",
      at: "2099-01-01T09:00:00+08:00",
      filenamePrefix: "followup",
    });
    const payload = JSON.parse(
      readFileSync(join(join(own.stateDir, "events"), "followup-1700000000200.json"), "utf-8"),
    );
    expect(payload).toEqual({
      registrationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      type: "one-shot",
      platform: "slack",
      conversationId: "C123",
      conversationKind: "shared",
      userId: "U123",
      text: "Follow up",
      at: "2099-01-01T09:00:00+08:00",
    });
    expect(payload).not.toHaveProperty("threadTs");
    expect(payload).not.toHaveProperty("sessionKey");
  });

  test.each(["../escape.json", "nested/file.json", "plain.txt", "  "])(
    "rejects unsafe filename %j for read, update, and delete",
    async (filename) => {
      const { tool } = officeTool();
      for (const action of ["read", "update", "delete"] as const) {
        await expect(
          callableTool(tool).execute("call", { action, filename, type: "immediate", text: "x" }),
        ).rejects.toThrow(/Invalid event filename|`filename` is required/);
      }
    },
  );

  test("update refuses to create a new event file", async () => {
    const { tool, own } = officeTool();
    await expect(
      callableTool(tool).execute("call-1", {
        action: "update",
        filename: "missing.json",
        type: "immediate",
        text: "x",
      }),
    ).rejects.toThrow(/not found in the current office/);
    expect(existsSync(join(join(own.stateDir, "events"), "missing.json"))).toBe(false);
  });

  test("one-shot events require at", async () => {
    const { tool } = officeTool();
    await expect(
      callableTool(tool).execute("call-1", { type: "one-shot", text: "x" }),
    ).rejects.toThrow("`at` is required for one-shot events");
  });

  test("one-shot events reject invalid timestamps", async () => {
    const { tool } = officeTool();
    await expect(
      callableTool(tool).execute("call-1", {
        type: "one-shot",
        text: "x",
        at: "2099-13-01T00:00:00Z",
      }),
    ).rejects.toThrow("`at` must be a valid ISO 8601 timestamp with UTC offset");
  });

  test("one-shot events reject past timestamps", async () => {
    const { tool } = officeTool();
    await expect(
      callableTool(tool).execute("call-1", {
        type: "one-shot",
        text: "x",
        at: "2000-01-01T00:00:00Z",
      }),
    ).rejects.toThrow("`at` must be in the future");
  });

  test("periodic events require schedule and timezone", async () => {
    const { tool } = officeTool();
    await expect(
      callableTool(tool).execute("call-1", { type: "periodic", text: "x" }),
    ).rejects.toThrow("`schedule` is required for periodic events");
    await expect(
      callableTool(tool).execute("call-2", { type: "periodic", text: "x", schedule: "0 9 * * *" }),
    ).rejects.toThrow("`timezone` is required for periodic events");
  });

  test("writes periodic event payload with context", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1700000000300);
    const { tool, own } = officeTool();
    await callableTool(tool).execute("call-1", {
      type: "periodic",
      text: "Daily standup",
      schedule: "0 9 * * 1-5",
      timezone: "Asia/Taipei",
      filenamePrefix: "standup",
    });
    expect(
      JSON.parse(
        readFileSync(join(join(own.stateDir, "events"), "standup-1700000000300.json"), "utf-8"),
      ),
    ).toEqual({
      registrationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      type: "periodic",
      platform: "slack",
      conversationId: "C123",
      conversationKind: "shared",
      userId: "U123",
      text: "Daily standup",
      schedule: "0 9 * * 1-5",
      timezone: "Asia/Taipei",
    });
  });
});
