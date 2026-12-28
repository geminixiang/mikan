import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { expect, test, vi } from "vitest";
import { createOfficeAddress } from "../office/index.js";
import { SessionStore } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";

test("a failed open preserves competing writers and permits reopening", async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "mikan-writer-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const office = createWorkspace({
    root: join(dir, "workspace"),
    stateDir: join(dir, "state"),
  }).office(createOfficeAddress("slack", "C1"));
  const holder = await SessionStore.open(office, "C1");
  onTestFinished(() => holder.close());
  const { harness } = await holder.bindHarness({ models: createModels() });
  const openThread = () => SessionStore.open(office, "C1:1000.1");
  const thread = await openThread();
  const id = thread.getSessionId();
  await thread.close();

  await expect(SessionStore.open(office, "C1")).rejects.toThrow("active writer");
  const failure = new Error("index unavailable");
  let competing: SessionStore | undefined;
  const lookup = vi.spyOn(harness, "snapshot").mockImplementationOnce(async () => {
    const writer = await openThread();
    onTestFinished(() => writer.close());
    competing = writer;
    throw failure;
  });
  onTestFinished(() => lookup.mockRestore());
  await expect(openThread()).rejects.toBe(failure);
  await expect(openThread()).rejects.toThrow("active writer");
  expect(competing?.getSessionId()).toBe(id);
  await competing?.close();
  const retry = await openThread();
  onTestFinished(() => retry.close());
  expect(retry.getSessionId()).toBe(id);
  await expect(SessionStore.open(office, "C1")).rejects.toThrow("active writer");
  await holder.setSessionName("still open");
  expect(await holder.getSessionName()).toBe("still open");
});
