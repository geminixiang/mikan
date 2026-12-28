import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { expect, onTestFinished, test, vi } from "vitest";
import { createOfficeAddress } from "../office/index.js";
import { SessionStore } from "../sessions/session-store.js";
import type { ImportedSessionEntry } from "../sessions/types.js";
import { withTestSession } from "./fixtures/history-session.js";
import { createWorkspace } from "./workspace-fixture.js";

test.each(["C1", "C1:1000.1"])(
  "a failed history bootstrap for %s does not register a partial session or block retry",
  async (sessionKey) => {
    const dir = mkdtempSync(join(tmpdir(), "mikan-history-bootstrap-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const office = createWorkspace({
      root: join(dir, "workspace"),
      stateDir: join(dir, "state"),
    }).office(createOfficeAddress("slack", "C1"));
    const message: ImportedSessionEntry = {
      type: "message",
      message: { role: "user", content: [{ type: "text", text: "history" }], timestamp: 1 },
      history: { messageId: "1" },
    };
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await withTestSession({ office, sessionKey }, async (storage) => {
      await expect(
        SessionStore.bootstrapHistory(storage, sessionKey, [
          message,
          { type: "custom", customType: "mikan.test", data: circular, timestamp: 2 },
        ]),
      ).rejects.toThrow(/circular/i);
      expect(await SessionStore.historyExists(storage, sessionKey)).toBe(false);
      expect(await SessionStore.sessionEntries(office, sessionKey)).toBeUndefined();
      await SessionStore.bootstrapHistory(storage, sessionKey, [message]);
    });
    expect(await SessionStore.sessionEntries(office, sessionKey)).toMatchObject([message]);
  },
);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

test.each(["C1", "C1:1000.1"])(
  "two first history bootstraps for %s publish only one session and one history batch",
  async (sessionKey) => {
    const dir = mkdtempSync(join(tmpdir(), "mikan-history-race-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const office = createWorkspace({
      root: join(dir, "workspace"),
      stateDir: join(dir, "state"),
    }).office(createOfficeAddress("slack", "C1"));
    const sibling = await SessionStore.open(office, "C1:2000.1");
    onTestFinished(() => sibling.close());
    const { harness } = await sibling.bindHarness({ models: createModels() });
    const bothReachedCreate = deferred();
    const firstFinished = deferred();
    let attempts = 0;
    async function afterBothMissedLookup() {
      if (++attempts === 1) await bothReachedCreate.promise;
      else {
        bothReachedCreate.resolve();
        await firstFinished.promise;
      }
    }
    const root = harness.root.bind(harness);
    const create = harness.createConversation.bind(harness);
    const spy =
      sessionKey === "C1"
        ? vi.spyOn(harness, "root").mockImplementation(async (...args) => {
            await afterBothMissedLookup();
            return root(...args);
          })
        : vi.spyOn(harness, "createConversation").mockImplementation(async (...args) => {
            await afterBothMissedLookup();
            return create(...args);
          });
    onTestFinished(() => spy.mockRestore());

    const entries: ImportedSessionEntry[] = [
      {
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "seed" }], timestamp: 1 },
        history: { messageId: "1" },
      },
    ];
    const bootstrap = () =>
      withTestSession({ office, sessionKey }, (storage) =>
        SessionStore.bootstrapHistory(storage, sessionKey, entries),
      );
    const first = bootstrap()
      .then(async () => {
        const session = (await SessionStore.list(office)).find(({ key }) => key === sessionKey);
        expect(session).toBeDefined();
        return session?.id;
      })
      .finally(firstFinished.resolve);
    const [id] = await Promise.all([first, bootstrap()]);
    spy.mockRestore();

    const sessions = await SessionStore.list(office);
    expect(sessions).toHaveLength(2);
    expect.soft(sessions.find(({ key }) => key === sessionKey)?.id).toBe(id);
    expect.soft(await SessionStore.sessionEntries(office, sessionKey)).toMatchObject(entries);
    const stored = await harness.commit((tx) => tx.scanConversations({}, 100), BACKGROUND_CONTEXT);
    expect.soft(stored.items).toHaveLength(2);

    const writer = await SessionStore.open(office, sessionKey);
    onTestFinished(() => writer.close());
    await expect(bootstrap()).rejects.toThrow("active writer");
    await expect(SessionStore.open(office, "C1:2000.1")).rejects.toThrow("active writer");
    expect(writer.getSessionId()).toBe(id);
    await writer.close();
    await bootstrap();
    expect(await SessionStore.sessionEntries(office, sessionKey)).toMatchObject(entries);
  },
);
