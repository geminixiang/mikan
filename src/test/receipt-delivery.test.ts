import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, vi, onTestFinished } from "vitest";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { mountLiveReceipts } from "../runtime/live-receipts.js";
import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";
import { disclosePrivateReply } from "../harness/tools/secret-redaction.js";
import { MikanModels } from "../harness/models.js";
import { createIdentity } from "../identity/index.js";
import type { SlackSocketEventArgs } from "../adapters/slack/types.js";

test.each(["live", "recovered", "terminal failure", "missing model", "confirmed preview"] as const)(
  "%s delivery retries without leaving execution current",
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), "reply-outbox-")),
      path = join(root, "journal.db");
    const journals: ReturnType<typeof startTurnJournal>[] = [];
    onTestFinished(() => {
      for (const j of journals) j.close();
      rmSync(root, { force: true, recursive: true });
    });
    const unsettled = () => {
      const db = new DatabaseSync(path);
      try {
        return db.prepare("SELECT count(*) AS n FROM turns WHERE settled IS NULL").get()!.n;
      } finally {
        db.close();
      }
    };
    let isCurrent!: () => boolean;
    const consume = vi.fn();
    const sent: { channel: string; thread_ts?: string; text?: string }[] = [];
    const seen: boolean[] = [];
    const edits: { channel: string; ts: string; text?: string }[] = [];
    async function boot() {
      const journal = startTurnJournal(path, connectOfficeRecords, undefined, undefined, {
        disclosePrivateReply,
      });
      journals.push(journal);
      let receive!: (args: SlackSocketEventArgs) => unknown;
      let commit!: () => Promise<void>;
      const source = await listenSlackReceipts({
        socket: {
          on: (_event, fn) => {
            receive = fn;
          },
        },

        web: {
          auth: { test: async () => ({ ok: true, team_id: "T", user_id: "bot" }) },
          users: {
            info: async () => ({
              ok: true,
              user: { id: "U", team_id: "T", is_bot: false, is_app_user: false },
            }),
          },
          conversations: {
            info: async ({ channel }: { channel: string }) => ({
              ok: true,
              channel: { id: channel, is_im: true, user: "U" },
            }),
          },
          chat: {
            update: async (msg) => {
              edits.push({
                channel: msg.channel,
                ts: msg.ts,
                text: "text" in msg ? msg.text : undefined,
              });
              if (edits.length === 1) return { ok: false, error: "transient" };
              return { ok: true, channel: msg.channel, ts: msg.ts };
            },
            postMessage: async (msg) => {
              sent.push({
                channel: msg.channel,
                thread_ts: msg.thread_ts,
                text: "text" in msg ? msg.text : undefined,
              });
              seen.push(isCurrent());
              if (mode !== "confirmed preview" && sent.length === 1)
                return { ok: false, error: "private-transport-canary" };
              return { ok: true, channel: msg.channel, ts: "confirmed" };
            },
          },
        },
      });
      const identity = createIdentity({
        evidence: source.evidence,
        hostRecords: journal.facts,
        clock: Date.now,
      });
      const ready = mountLiveReceipts({
        source,
        journal,
        ...identity,
        queue: (fn) => {
          commit = fn;
        },
        consume: async (_input, run) => {
          expect(run.officeView()).toEqual({
            address: { platform: "slack", conversationId: "D" },
            kind: "direct",
          });
          expect(run.workspaceProjection()).toBe(run.workspaceProjection());
          isCurrent = run.current;
          consume(run.recovered);
          if (mode === "terminal failure") throw new Error("/private/setup token=secret");
          if (mode === "missing model")
            MikanModels.create({ modelsJsonPath: join(root, "models.json") }).resolve(
              "private-provider-canary",
              "private-model-canary",
            );
          if (mode === "confirmed preview") await run.progress?.("Thinking…");
          return "result";
        },
      });
      return {
        journal,
        ready: ready.then(() => new Promise<void>((resolve) => setImmediate(resolve))),
        commit: () => commit(),
        admit: () =>
          receive({
            body: { team_id: "T" },
            event: {
              type: "message",
              channel_type: "im",
              channel: "D",
              user: "U",
              ts: "2",
              thread_ts: "1",
              text: "work",
            },
            ack: async () => {},
          }),
      };
    }
    const first = await boot();
    await first.ready;
    await first.admit();
    if (mode !== "recovered") await first.commit().catch(() => {});
    else {
      first.journal.close();
      const second = await boot();
      await second.ready;
      await second.commit();
    }
    expect(unsettled()).toBe(0);
    const text =
      mode === "terminal failure"
        ? "Couldn't start. Try again once. If it still fails, tell the operator which platform you used and when it happened."
        : mode === "missing model"
          ? "This conversation's model isn't available. Pick another with /pi-model or ask the operator."
          : "result";
    if (mode === "confirmed preview") {
      expect(seen).toEqual([true]);
      expect(sent).toEqual([{ channel: "D", thread_ts: "1", text: "Thinking…" }]);
      const final = { channel: "D", ts: "confirmed", text: "result" };
      expect(edits).toEqual([final]);
      first.journal.close();
      const retry = await boot();
      await retry.ready;
      expect(edits).toEqual([final, final]);
      retry.journal.close();
      const replay = await boot();
      await replay.ready;
      await replay.admit();
      expect(sent).toHaveLength(1);
      expect(edits).toHaveLength(2);
      expect(consume).toHaveBeenCalledOnce();
      return;
    }
    expect(seen).toEqual([false]);
    journals.at(-1)!.close();
    const retry = await boot();
    await retry.ready;
    expect(sent).toEqual(Array.from({ length: 2 }, () => ({ channel: "D", thread_ts: "1", text })));
    expect(seen).toEqual([false, false]);
    expect(consume.mock.calls).toEqual([[mode === "recovered"]]);
    retry.journal.close();
    const last = await boot();
    await last.ready;
    expect(sent).toHaveLength(2);
    expect(consume).toHaveBeenCalledTimes(1);
  },
);
