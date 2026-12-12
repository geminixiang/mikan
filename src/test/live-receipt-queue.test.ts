import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createWorkspace } from "../office/index.js";
import { publishReceiptFiles } from "../office/receipt-files.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { storedOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";
import { createIdentity } from "../identity/index.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { buildPromptPayload } from "../harness/prompt.js";
import { MikanModels } from "../harness/models.js";
import { runtimeServices } from "./runtime-services.js";
import type { SlackSocketEventArgs } from "../adapters/slack/types.js";

test("queued DM receipts cannot exchange text, attachments, or reply destinations", async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "mikan-receipt-"));
  const journal = startTurnJournal(
    join(dir, "turns.sqlite"),
    storedOfficeRecords(join(dir, "state"), installSessionStorage),
  );
  onTestFinished(() => {
    journal.close();
    rmSync(dir, { force: true, recursive: true });
  });
  let receive!: (args: SlackSocketEventArgs) => unknown;
  const post = vi.fn(async (_message: unknown) => ({ ok: true }));
  const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir: join(dir, "state") });
  const downloads: string[] = [];
  const source = await listenSlackReceipts({
    publishFiles(channel, files) {
      downloads.push(...files.map((f) => f.id));
      const scope = publishReceiptFiles(
        workspace.office({ platform: "slack", conversationId: channel }),
        files.map((f) => ({ name: f.name, nativeId: f.id, bytes: Buffer.from(f.id) })),
      );
      return Promise.resolve(
        scope.refs.map((ref) => ({ name: ref.name, workspaceFile: scope.workspaceFile(ref) })),
      );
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
      conversations: { info: async () => ({ ok: true, channel: { is_im: true, user: "alice" } }) },
      chat: { postMessage: post },
    },
  });
  const identity = createIdentity({
    evidence: source.evidence,
    hostRecords: () => undefined,
    clock: Date.now,
  });
  const queued: (() => Promise<void>)[] = [];
  const inputs: string[] = [];
  const runtime = createConversationRuntime(
    {
      workspace,
      ...runtimeServices(workspace.stateDir),
      models: MikanModels.create({ modelsJsonPath: join(dir, "models.json") }),
      runnerFactory: async ({ address }) => ({
        compact: async () => {
          throw new Error("unexpected compact");
        },
        abort: () => {},
        dispose: async () => {},
        syncChatHistory: async () => {},
        run: async (message, responder) => {
          inputs.push(message.text);
          const payload = await buildPromptPayload(message);
          const path = payload.userMessage.match(/<attachments>\n([^\n]+)\n<\/attachments>/)?.[1];
          if (!path) throw new Error("missing prompt file");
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
      },
    },
  );
  onTestFinished(() => runtime.shutdown());
  const deliver = (text: string, thread: string) =>
    receive({
      ack: async () => {},
      body: { team_id: "install-a" },
      event: {
        type: "message",
        channel_type: "im",
        channel: "D1",
        user: "alice",
        ts: thread + ".1",
        thread_ts: thread,
        text,
        files: [
          { name: "report.pdf", id: text, url_private_download: `https://files.slack.com/${text}` },
        ],
      },
    });
  await Promise.all([deliver("first", "100"), deliver("second", "200")]);
  await deliver("first", "100");
  expect(queued).toHaveLength(2);
  expect(downloads.toSorted()).toEqual(["first", "second"]);
  await Reflect.apply(queued[0]!, undefined, [{ text: "second", reply: post }]);
  expect(inputs).toEqual([]);
  await queued[1]!();
  await queued[0]!();
  await queued[1]!();
  expect(inputs).toEqual(["second", "first"]);
  expect(post.mock.calls).toEqual([
    [{ channel: "D1", thread_ts: "200", text: "second:second" }],
    [{ channel: "D1", thread_ts: "100", text: "first:first" }],
  ]);
});
