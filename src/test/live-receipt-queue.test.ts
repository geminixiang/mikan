import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { officeInstallations } from "../office/installations.js";
import { writeFile } from "node:fs/promises";
import { installSessionStorage } from "../sessions/session-store.js";
import { storedOfficeRecords } from "../office/scope.js";
import { verifiedComputerAdmission } from "../runtime/live-receipts.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { divertEnrollmentCommands } from "../adapters/enrollment-commands.js";
import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";
import { createIdentity } from "../identity/index.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { buildPromptPayload } from "../harness/prompt.js";
import { MikanModels } from "../harness/models.js";
import { runtimeServices } from "./runtime-services.js";
import type { SlackSocketEventArgs } from "../adapters/slack/types.js";
import { createWorkspace } from "./workspace-fixture.js";

test("queued DM receipts cannot exchange text, attachments, or reply destinations", async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "mikan-receipt-"));
  const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir: join(dir, "state") });
  const journal = startTurnJournal(
    join(dir, "turns.sqlite"),
    storedOfficeRecords(workspace.stateDir, installSessionStorage, workspace),
  );
  onTestFinished(() => {
    journal.close();
    rmSync(dir, { force: true, recursive: true });
  });
  let receive!: (args: SlackSocketEventArgs) => unknown;
  const post = vi.fn(async (_message: unknown) => ({ ok: true }));
  const upload = vi.fn(async (_file: unknown) => ({
    ok: true,
    files: [{ ok: true, files: [{ id: "F1" }] }],
  }));
  const downloads: string[] = [];
  let releaseSecond!: () => void;
  const firstQueued = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const snapshots = officeInstallations(workspace, installSessionStorage);
  const native = await listenSlackReceipts({
    installIntake: snapshots.installSlackIntake,
    current: () => true,
    download: async (url, dest) => {
      const id = new URL(url).pathname.slice(1);
      downloads.push(id);
      if (id === "broken") throw new Error("/private/download-canary");
      if (id === "second") {
        expect(journal.recorded("slack", "install-a", "D1", "slack:D1:200.1")).toBe(true);
        await firstQueued;
      }
      await writeFile(dest, id);
    },
    socket: {
      on(event, listener) {
        expect(event).toBe("message");
        receive = listener;
      },
    },
    web: {
      auth: { test: async () => ({ ok: true, team_id: "install-a", user_id: "bot" }) },
      users: {
        info: async () => ({
          ok: true,
          user: { id: "alice", team_id: "install-a", is_bot: false, is_app_user: false },
        }),
      },
      conversations: {
        info: async ({ channel }: { channel: string }) => ({
          ok: true,
          channel: { id: channel, is_im: true, user: "alice" },
        }),
      },
      chat: { postMessage: post },
      files: { uploadV2: upload },
    },
  });
  const enrollment = vi.fn(async () => {});
  const source = divertEnrollmentCommands(
    { ...native, evidence: snapshots.nativeIngress(native.evidence) },
    enrollment,
  );
  const identity = createIdentity({
    evidence: source.evidence,
    hostRecords: () => undefined,
    clock: Date.now,
  });
  const queued: (() => Promise<void>)[] = [];
  const inputs: string[] = [];
  const runtime = createConversationRuntime(
    {
      ...runtimeServices(workspace.stateDir),
      models: MikanModels.create({ modelsJsonPath: join(dir, "models.json") }),
      openOwnerMcp: async () => {
        throw Error("File receipt cannot select owner MCP");
      },
      runnerFactory: async ({ address }) => ({
        compact: async () => {
          throw new Error("unexpected compact");
        },

        dispose: async () => {},
        syncChatHistory: async () => {},
        run: async (message, responder, _platform, submission) => {
          expect(message).not.toHaveProperty("taskFence");
          expect(submission.taskFence?.openOwnerMcp).toBeUndefined();
          expect(message.projection).toBeDefined();
          expect(verifiedComputerAdmission(journal, message.projection!)).toBeUndefined();
          inputs.push(message.text);
          const payload = await buildPromptPayload(message);
          const path = payload.userMessage.match(/<attachments>\n([^\n]+)\n<\/attachments>/)?.[1];
          if (!path) throw new Error("missing prompt file");
          await responder.attachBytes(Buffer.from(message.text), "cleaned.csv", undefined, 1);
          await responder.respond(
            message.text + ":" + readFileSync(join(workspace.office(address).dir, path), "utf8"),
          );
          return { stopReason: "stop" };
        },
      }),
    },
    {
      source,
      journal,
      causeOwner: identity.causeOwner,
      persistenceFor: identity.persistenceFor,
      attestDM: identity.attestDM,
      bindAdmission: identity.bindAdmission,
      queue: (commit) => {
        queued.push(commit);
        releaseSecond();
      },
    },
  );
  onTestFinished(() => runtime.shutdown());
  const value = "a".repeat(32);
  const buttonText = `mikan:confirm:${value}`;
  const deliver = (text: string, thread: string, ids = [text], extra = {}) => {
    const event = {
      type: "message",
      subtype: "file_share",
      actions: [{ type: "button", action_id: "mikan:confirm", value }],
      channel_type: "im",
      channel: "D1",
      user: "alice",
      ts: thread + ".1",
      thread_ts: thread,
      text,
      files: ids.map((id) => ({
        name: `${id}.pdf`,
        id,
        url_private_download: id === "unavailable" ? undefined : `https://files.slack.com/${id}`,
      })),
      ...extra,
    };
    return receive({
      ack: async () => {},
      body: { type: "event_callback", team_id: "install-a", event },
      event,
    });
  };
  for (const [i, extra] of [
    { user: "mallory" },
    { bot_id: "B1" },
    { app_id: "A1" },
    { webhook_id: "W1" },
    { user_team: "foreign" },
    { text: "/login github" },
    { text: "/admin" },
    { text: "/new" },
  ].entries()) {
    await deliver("read", String(600 + i), ["denied"], extra);
  }
  expect(enrollment).not.toHaveBeenCalled();
  expect(downloads).toEqual([]);
  expect(post).not.toHaveBeenCalled();
  expect(queued).toHaveLength(0);
  for (const [thread, ids] of [
    ["300", ["good", "broken"]],
    ["400", ["broken"]],
    ["500", ["unavailable"]],
  ] as const) {
    await deliver("read", thread, [...ids]);
    await deliver("read", thread, [...ids]);
    expect(queued).toHaveLength(0);
    expect(post.mock.calls.at(-1)).toEqual([
      {
        channel: "D1",
        thread_ts: thread,
        text: "I didn't start work on one message with attachments. Some files may already be in the workspace. Other messages are handled separately.",
      },
    ]);
  }
  expect(post).toHaveBeenCalledTimes(3);
  post.mockClear();
  downloads.length = 0;
  await Promise.all([deliver(buttonText, "100", ["first"]), deliver("second", "200")]);
  await deliver(buttonText, "100", ["first"]);
  expect(queued).toHaveLength(2);
  expect(downloads.toSorted()).toEqual(["first", "second"]);
  await Reflect.apply(queued[0]!, undefined, [{ text: "second", reply: post }]);
  expect(inputs).toEqual([]);
  await queued[1]!();
  await queued[0]!();
  await queued[1]!();
  expect(inputs).toEqual(["second", buttonText]);
  expect(upload.mock.calls).toEqual(
    ["second", buttonText].map((text) => [
      expect.objectContaining({
        channel_id: "D1",
        thread_ts: text === "second" ? "200" : "100",
        filename: "cleaned.csv",
        file: Buffer.from(text),
      }),
    ]),
  );
  expect(post.mock.calls).toEqual([
    [{ channel: "D1", thread_ts: "200", text: "second:second" }],
    [{ channel: "D1", thread_ts: "100", text: `${buttonText}:first` }],
  ]);
});
