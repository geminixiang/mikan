import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { expect, onTestFinished, test } from "vitest";
import { createOfficeAddress } from "../office/index.js";
import { installSessionStorage, SessionStore } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";

test.each(["before", "during"])(
  "a read started %s a recovery check leaves cancellation to the next writer",
  async (timing) => {
    const dir = mkdtempSync(join(tmpdir(), "mikan-storage-recovery-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const office = createWorkspace({ root: join(dir, "workspace"), stateDir: dir }).office(
      createOfficeAddress("slack", "C1"),
    );
    const key = "C1:1000.1";
    const requestId = "interrupted";
    const thread = await SessionStore.open(office, key);
    try {
      const { harness, conversation } = await thread.bindHarness({ models: createModels() });
      await harness.commit(async (tx) => {
        await conversation.admit(tx, { type: "input", content: "pending", requestId });
      }, BACKGROUND_CONTEXT);
    } finally {
      await thread.close();
    }
    const handle = {};
    await installSessionStorage(
      handle,
      () => office.sessionsPath,
      async () => {
        const registration = () => SessionStore.engineRegistration(handle, key, requestId);
        const inspect = () => SessionStore.inspect(office, key);
        let reading = timing === "before" ? inspect() : undefined;
        await SessionStore.whileCheckingInterruption(handle, async () => {
          reading ??= inspect();
          expect(await registration()).toBeDefined();
        });
        const channel = await SessionStore.open(office, "C1");
        try {
          expect(await reading).toBeDefined();
          expect(await registration()).toBeUndefined();
        } finally {
          await channel.close();
        }
      },
    );
  },
);
