import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, onTestFinished } from "vitest";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { mountLiveReceipts } from "../runtime/live-receipts.js";
import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";
import { privateResponseParts } from "../adapters/response-parts.js";
import { disclosePrivateReply } from "../harness/tools/secret-redaction.js";

import { createIdentity } from "../identity/index.js";
import type { SlackSocketEventArgs } from "../adapters/slack/types.js";

test.each([
  "retired transport",
  "cancel",
  "bare-token",
  "stale preview",
  "ambiguous continuation",
  "no preview continuation",
  "ambiguous first post",
  "model link",
])("admitted private delivery: %s", async (mode) => {
  const root = mkdtempSync(join(tmpdir(), "reply-outbox-")),
    path = join(root, "journal.db");
  const journals: ReturnType<typeof startTurnJournal>[] = [];
  onTestFinished(() => {
    for (const j of journals) j.close();
    rmSync(root, { force: true, recursive: true });
  });
  let installed = true,
    retireDuringLookup = false;
  const sent: { channel: string; thread_ts?: string; text?: string }[] = [];

  let release!: () => void, entered!: () => void;
  const paused = new Promise<void>((r) => {
      entered = r;
    }),
    resume = new Promise<void>((r) => {
      release = r;
    });
  let late: Promise<void> | undefined;
  const edits: { channel: string; ts: string; text?: string }[] = [];
  async function boot() {
    const journal = startTurnJournal(path, connectOfficeRecords, undefined, undefined, {
      disclosePrivateReply,
      planPrivateReply: privateResponseParts,
    });
    journals.push(journal);
    let receive!: (args: SlackSocketEventArgs) => unknown;
    let commit!: () => Promise<void>;
    const source = await listenSlackReceipts({
      current: () => installed,
      socket: {
        on: (_event, fn) => {
          receive = fn;
        },
      },

      web: {
        auth: { test: async () => ({ ok: true, team_id: "T", user_id: "bot" }) },
        users: {
          info: async () => {
            if (retireDuringLookup) installed = false;
            return {
              ok: true,
              user: { id: "U", team_id: "T", is_bot: false, is_app_user: false },
            };
          },
        },
        conversations: {
          info: async ({ channel }: { channel: string }) => ({
            ok: true,
            channel: { id: channel, is_im: true, user: "U" },
          }),
        },
        chat: {
          update: async (msg) => {
            if (mode === "stale preview" && "text" in msg && msg.text === "late progress") {
              entered();
              await resume;
            }
            edits.push({
              channel: msg.channel,
              ts: msg.ts,
              text: "text" in msg ? msg.text : undefined,
            });
            return { ok: true, channel: msg.channel, ts: msg.ts };
          },
          postMessage: async (msg) => {
            sent.push({
              channel: msg.channel,
              thread_ts: msg.thread_ts,
              text: "text" in msg ? msg.text : undefined,
            });

            if (
              mode === "ambiguous first post" ||
              (mode === "ambiguous continuation" && sent.length > 1)
            )
              throw Error("lost acknowledgment after platform acceptance");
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
        if (mode === "retired transport") retireDuringLookup = true;
        if (mode === "model link") {
          const text = "https://example.com/admin?token=mikan_link_" + "1".repeat(64);
          await run.progress?.(text);
          return text;
        }
        if (mode === "bare-token") {
          for (const draft of ["Public: oc", "Public: oct_SYNTHETIC_ONLY"])
            await run.progress?.(draft);
          return "Public: oct_SYNTHETIC_ONLY";
        }
        if (mode === "no preview continuation")
          return "Report paragraph.\n".repeat(2800) + "Report ends here";
        await run.progress?.("Thinking…");
        if (mode === "stale preview") {
          late = run.progress?.("late progress");
          await paused;
        }
        if (mode === "ambiguous continuation")
          return "Report paragraph.\n".repeat(2800) + "Report ends here";
        if (mode === "cancel") run.retire();
        return "result";
      },
    });
    return {
      journal,
      ready,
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
  const commit = first.commit();
  if (mode === "stale preview") {
    await paused;
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
  }
  await commit;
  if (mode === "stale preview") {
    await late;
    expect(edits.at(-1)?.text).toBe("result");
  }
  if (mode === "no preview continuation") {
    expect(sent).toHaveLength(2);
    expect(sent[0]?.text).not.toContain("Report ends here");
    expect(sent[1]?.text).toContain("Report ends here");
    expect(sent.every((p) => p.channel === "D" && p.thread_ts === "1")).toBe(true);
  }
  if (mode === "ambiguous continuation") {
    first.journal.close();
    const recovery = await boot();
    await recovery.ready;
    expect(sent.slice(1)).toHaveLength(1);
    expect(sent[1]).toMatchObject({ channel: "D", thread_ts: "1" });
    expect(sent[1]?.text).toContain("Report ends here");
  }
  if (mode === "ambiguous first post") {
    first.journal.close();
    const recovery = await boot();
    await recovery.ready;
    expect(sent.map((p) => p.text)).toEqual(["Thinking…"]);
    expect(edits).toEqual([]);
  }
  if (mode === "model link") {
    expect(sent).toHaveLength(1);
    expect(edits).toHaveLength(1);
    for (const write of [...sent, ...edits])
      expect(write.text).toBe("https://example.com/admin?token=[link]");
  }
  if (mode === "retired transport") {
    expect(sent).toEqual([]);
    expect(edits).toEqual([]);
  }
  if (mode === "bare-token") {
    expect(edits.length).toBeGreaterThan(0);
    for (const payload of [...sent, ...edits])
      expect(payload.text).not.toMatch(/Public: oc|SYNTHETIC_ONLY/);
  }
  if (mode === "cancel") {
    first.journal.close();
    const recovery = await boot();
    await recovery.ready;
    expect(sent.map((p) => p.text)).toEqual(["Thinking…"]);
    expect(edits.at(-1)).toMatchObject({ channel: "D", ts: "confirmed" });
    expect(edits.at(-1)?.text).not.toBe("Thinking…");
  }
});
