import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, expect, onTestFinished } from "vitest";
import { createWorkspace } from "./workspace-fixture.js";
import { createOfficeAddress } from "../office/index.js";
import { appendOfficeLog, readOfficeLog } from "../office/log.js";
import { materializeWorkspace } from "../office/projection.js";
import { storedOfficeRecords } from "../office/scope.js";
import { SessionStore, installSessionStorage } from "../sessions/session-store.js";
import { deriveSessionKey } from "../sessions/session-key.js";
import { COMMAND_MANIFEST, isRetiredNewCommand } from "../adapters/commands/manifest.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { normalizeAttachRuntimePath } from "../harness/tools/attach.js";

const address = createOfficeAddress("slack", "C123");
const key = "v1-slack-c123-f1bbf4ab194ff2ea";
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "mikan-v2-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "work"),
    stateDir = join(home, "state");
  const workspace = createWorkspace({ root, stateDir });
  return { root, stateDir, workspace, office: workspace.office(address) };
}

test("v2: platform-scoped office, host-only chat and session files survive reopening", async () => {
  const { workspace, office, root, stateDir } = fixture();
  const state = join(stateDir, "conversations", key);
  expect(office.key).toBe(key);
  expect(office.dir).toBe(join(root, key));
  expect(workspace.office(createOfficeAddress("discord", "C123")).key).not.toBe(key);
  appendOfficeLog(office, { text: "host message", ts: "1.1" });
  expect(JSON.parse(readFileSync(join(state, "log.jsonl"), "utf8"))).toMatchObject({
    text: "host message",
  });
  expect(existsSync(join(office.dir, "log.jsonl"))).toBe(false);
  writeFileSync(join(office.dir, "log.jsonl"), '{"text":"guest"}\n');
  const writer = await SessionStore.open(office, "C123");
  const id = writer.getSessionId();
  try {
    await writer.appendMessage({
      role: "user",
      content: [{ type: "text", text: "persistent" }],
      timestamp: 1,
    });
  } finally {
    await writer.close();
  }
  expect(existsSync(join(state, "sessions.db"))).toBe(true);
  expect(existsSync(join(office.dir, "sessions.db"))).toBe(false);
  const reopened = createWorkspace({ root, stateDir }).office(address);
  expect(readOfficeLog(reopened).map((row) => row.text)).toEqual(["host message"]);
  expect(await SessionStore.list(reopened)).toMatchObject([{ id, key: "C123", root: true }]);
  expect(JSON.stringify(await SessionStore.sessionEntries(reopened, "C123"))).toContain(
    "persistent",
  );
});

test("v2: a thread changes context, not the computer or the writable mount", async () => {
  const { workspace, root, stateDir } = fixture();
  const enter = storedOfficeRecords(
    stateDir,
    installSessionStorage,
    workspace,
  )((record: { sessionKey: string }) => ({
    office: address,
    kind: "shared",
    sessionKey: record.sessionKey,
  }));
  const resolver = new ActorExecutionResolver(undefined);
  for (const [sessionKey, thread_ts] of [
    ["C123", undefined],
    ["C123:1.1", "1.1"],
  ] as const) {
    expect(deriveSessionKey({ address, ts: "2.2", thread_ts })).toBe(sessionKey);
    await enter({ sessionKey }, async (scope) => {
      const projection = scope.workspaceProjection();
      const plan = materializeWorkspace(projection);
      expect(plan.key).toBe(key);
      expect(plan.mounts).toHaveLength(3);
      expect(plan.mounts).toEqual(
        expect.arrayContaining([
          { source: join(root, key), target: "/workspace", readOnly: false },
          { source: join(root, "MEMORY.md"), target: "/shared/MEMORY.md", readOnly: true },
          { source: join(root, "skills"), target: "/shared/skills", readOnly: true },
        ]),
      );
      const run = await resolver.resolve({ address, projection, userId: "fixture" });
      try {
        expect(run.env.cwd).toBe("/workspace");
        expect(run.pathContext).toMatchObject({
          runtimeWorkspaceRoot: "/workspace",
          runtimeSharedRoot: "/shared",
        });
      } finally {
        run.release();
      }
    });
  }
  expect(normalizeAttachRuntimePath("report.txt", "/workspace")).toBe("/workspace/report.txt");
  for (const path of ["../shared/report.txt", "/shared/report.txt", "/workspace-other/report.txt"])
    expect(() => normalizeAttachRuntimePath(path, "/workspace")).toThrow();
});

test("v2: no reset command or caller-selected foreign session", () => {
  for (const form of ["/new", "/pi-new"]) expect(isRetiredNewCommand(form)).toBe(true);
  expect(
    COMMAND_MANIFEST.some(
      (command) => command.name === "new" || command.slackCommand === "/pi-new",
    ),
  ).toBe(false);
  expect(() => deriveSessionKey({ address, ts: "1", sessionKey: "C999:1" })).toThrow();
});
