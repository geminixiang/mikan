import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { OfficeEventStore } from "../events/index.js";
import { createOfficeAddress } from "../office/index.js";
import { createWorkspace } from "./workspace-fixture.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "mikan-admin-portal-test-"));
  tempDirs.push(dir);
  return dir;
}

function eventOffice(conversationId: string) {
  const root = makeWorkspace();
  const office = createWorkspace({
    root,
    stateDir: join(root, "..", `${conversationId}-state`),
  }).office(createOfficeAddress("slack", conversationId));
  tempDirs.push(office.workspace.stateDir);
  office.ensure();
  return office;
}

describe("admin portal events listing", () => {
  test("lists one office's events through its store, sorted by filename", async () => {
    const office = eventOffice("C123");
    const store = new OfficeEventStore(office.eventFiles());
    await store.create("b-reminder.json", {
      type: "one-shot",
      platform: "slack",
      conversationId: "C123",
      conversationKind: "shared",
      text: "ship it",
      at: "2099-01-01T00:00:00Z",
    });
    await store.create("a-standup.json", {
      type: "periodic",
      platform: "slack",
      conversationId: "C123",
      conversationKind: "shared",
      text: "standup",
      schedule: "0 9 * * 1-5",
      timezone: "Asia/Taipei",
    });

    const events = await store.listSummaries();

    expect(events.map((e) => e.name)).toEqual(["a-standup.json", "b-reminder.json"]);
    expect(events[1]).toMatchObject({
      name: "b-reminder.json",
      officePlatform: "slack",
      officeConversationId: "C123",
      type: "one-shot",
      text: "ship it",
      at: "2099-01-01T00:00:00Z",
      schedule: null,
    });
    expect(events[0]).toMatchObject({ type: "periodic", schedule: "0 9 * * 1-5", at: null });
    expect(events[0]!.size).toBeGreaterThan(0);
    expect(events[0]!.mtimeMs).toBeGreaterThan(0);
  });

  test("keeps unparseable event files visible with null fields and the owning office", async () => {
    const office = eventOffice("C123");
    const eventsDir = join(office.stateDir, "events");
    mkdirSync(eventsDir, { recursive: true });
    writeFileSync(join(eventsDir, "broken.json"), "{not json");
    writeFileSync(join(eventsDir, "notes.txt"), "ignored: not a .json file");

    const events = await new OfficeEventStore(office.eventFiles()).listSummaries();

    expect(events.map((e) => e.name)).toEqual(["broken.json"]);
    expect(events[0]).toMatchObject({
      officePlatform: "slack",
      officeConversationId: "C123",
      type: null,
      platform: null,
      conversationId: null,
      text: null,
      at: null,
      schedule: null,
      timezone: null,
    });
    expect(events[0]!.size).toBeGreaterThan(0);
  });
});
