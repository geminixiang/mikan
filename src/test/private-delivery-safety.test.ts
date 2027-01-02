import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, vi, onTestFinished } from "vitest";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { mountLiveReceipts } from "../runtime/live-receipts.js";
import { piFileCalls } from "./fixtures/pi-file-calls.js";
import { WebAPIPlatformError } from "@slack/web-api";
import { privateSlackStream, stopSlackStream } from "../adapters/slack/private-stream.js";
import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";
import { privateResponseParts } from "../adapters/response-parts.js";
import { disclosePrivateReply } from "../harness/tools/secret-redaction.js";

import { createIdentity } from "../identity/index.js";
import type { SlackSocketEventArgs } from "../adapters/slack/types.js";

test.each([
  Error("message_not_in_streaming_state"),
  new WebAPIPlatformError({ ok: false, error: "channel_not_found" }),
])("does not treat an unconfirmed Slack closure as expiration #%#", async (error) => {
  const apiCall = vi.fn(async () => {
    throw error;
  });
  await expect(stopSlackStream({ apiCall }, "D", "confirmed")).rejects.toBe(error);
  expect(apiCall).toHaveBeenCalledExactlyOnceWith("chat.stopStream", {
    channel: "D",
    ts: "confirmed",
  });
});

test.each([
  "expired stream",
  "lost append",
  "embedded bearer",
  "atomic stream confirmation",
  "review stream revised status",
  "review canonical without preview",
  "retired transport",
  "retired stream start",
  "retired progress close",
  "retired settlement close",
  "lost settlement close",
  "cancel",
  "bare-token",
  "stale preview",
  "ambiguous continuation",
  "no preview continuation",
  "ambiguous first post",
  "model link",
])("admitted private delivery: %s", async (mode) => {
  const uploads = vi.fn(async (_file: unknown) => ({
    ok: true,
    files: [{ ok: true, files: [{ id: "F1" }] }],
  }));
  const calls: string[] = [];
  if (mode === "expired stream") {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }
  let expires = 0;
  const chunks: string[] = [];
  const rendered: string[] = [],
    stopped: string[] = [];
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
  let pauseNextEdit = mode === "stale preview";
  let late: Promise<void> | undefined;
  const edits: { channel: string; ts: string; text?: string }[] = [];
  async function boot(retryOnly = false) {
    const journal = startTurnJournal(path, connectOfficeRecords, undefined, undefined, {
      disclosePrivateReply,
      planPrivateReply: privateResponseParts,
    });
    journals.push(journal);
    let receive!: (args: SlackSocketEventArgs) => unknown;
    let commit!: () => Promise<void>;
    const source = await listenSlackReceipts({
      renderReply: (text) => {
        rendered.push(text);
        return { text, blocks: [] };
      },
      stream: [
        "review stream revised status",
        "lost append",
        "retired stream start",
        "retired progress close",
        "retired settlement close",
        "lost settlement close",
        "atomic stream confirmation",
      ].includes(mode)
        ? () => ({
            reserve: () => true,
            start: async () => {
              if (!installed) throw Error("sender stopped before submission");
              calls.push("chat.startStream");
              return {
                message: "confirmed",
                append: async (delta: string) => {
                  chunks.push(delta);
                  if (mode === "lost append") throw Error("accepted; acknowledgment lost");
                },
              };
            },
            stop: async (id) => {
              if (!installed) throw Error("sender stopped before submission");
              stopped.push(id);
              if (mode === "lost settlement close" && stopped.length === 1)
                throw Error("response lost after submission");
            },
          })
        : mode === "expired stream"
          ? (channel, thread, peer, installation) =>
              privateSlackStream({
                channel,
                thread,
                peer,
                installation,
                current: () => installed,
                reserve: () => true,
                chunks: (text) => [text],
                apiCall: async (method, args) => {
                  calls.push(method);
                  if (method === "chat.startStream") {
                    expires = Date.now() + 5 * 60_000;
                    return { ok: true, channel, ts: "confirmed" };
                  }
                  if (args?.ts !== "confirmed" || args.channel !== channel)
                    throw Error("Unexpected stream target");
                  if (Date.now() < expires) return { ok: true };
                  throw new WebAPIPlatformError({
                    ok: false,
                    error: "message_not_in_streaming_state",
                  });
                },
              })
          : undefined,
      current: () => installed,
      socket: {
        on: (_event, fn) => {
          receive = fn;
        },
      },

      web: {
        files: { uploadV2: uploads },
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
            if (pauseNextEdit) {
              pauseNextEdit = false;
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
    const ready = retryOnly
      ? journal.connectOutbox(source.recovery).retry()
      : mountLiveReceipts({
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
            if (mode === "review canonical without preview")
              return "Hello @fixture-user, see #example-channel";
            if (mode === "review stream revised status") {
              await run.progress?.("Thinking…");
              await run.progress?.("⏳ Reading a file");
              await run.progress?.("✓ Reading a file\n\nVisible interim answer");
              expect(edits.at(-1)).toMatchObject({
                channel: "D",
                ts: "confirmed",
                text: "✓ Reading a file\n\nVisible interim answer",
              });
              return "done";
            }
            if (mode === "lost append") {
              for (const draft of ["X", "XY", "XYZ"]) await run.progress?.(draft);
              return "ABC";
            }
            if (mode === "embedded bearer") {
              for (const draft of ["cache_oc", "cache_oct_SYNTHETIC_ONLY", "abcOct_SYNTHETIC_ONLY"])
                await run.progress?.(draft);
              return "cache_oct_SYNTHETIC_ONLY";
            }
            if (mode === "atomic stream confirmation") {
              const db = new DatabaseSync(path);
              try {
                db.exec(
                  "CREATE TRIGGER reject_stream BEFORE INSERT ON private_streams BEGIN SELECT RAISE(ABORT,'fault'); END",
                );
                await run.progress?.("X");
                expect(
                  db.prepare("SELECT message FROM private_previews").get()?.message,
                ).toBeNull();
                db.exec("DROP TRIGGER reject_stream");
              } finally {
                db.close();
              }
              return "ABC";
            }
            if (["retired transport", "retired stream start"].includes(mode))
              retireDuringLookup = true;
            if (
              [
                "retired progress close",
                "retired settlement close",
                "lost settlement close",
              ].includes(mode)
            ) {
              await run.progress?.("first draft");
              if (mode !== "lost settlement close") retireDuringLookup = true;
              if (mode === "retired progress close") await run.progress?.("revised draft");
              return "result";
            }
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
            if (mode === "expired stream") {
              await run.progress?.("Draft");
              vi.advanceTimersByTime(300_001);
              await run.progress?.("Draft extended");
              await piFileCalls(root, run.workId, {
                "report.txt": async (task) => {
                  uploads.mockRejectedValueOnce(Error("accepted; acknowledgment lost"));
                  await expect(
                    run.attachBytes(Buffer.from("report"), "report.txt", undefined, task),
                  ).rejects.toThrow(/outcome unknown/);
                },
              });
            }
            if (mode === "no preview continuation" || mode === "expired stream")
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
  const commit = first.commit();
  if (mode === "stale preview") {
    await paused;
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
  }
  await commit;
  if (mode === "atomic stream confirmation") {
    first.journal.close();
    const stopsBeforeRecovery = stopped.length;
    const recovery = await boot(true);
    await recovery.ready;
    expect(calls).toEqual(["chat.startStream"]);
    expect(stopped).toHaveLength(stopsBeforeRecovery);
    expect(sent).toEqual([]);
    expect(edits).toEqual([]);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(db.prepare("SELECT phase FROM private_streams").all()).toEqual([]);
      expect(
        db.prepare("SELECT message, text FROM private_previews JOIN replies ON reply = id").all(),
      ).toEqual([{ message: null, text: "ABC" }]);
    } finally {
      db.close();
    }
  }
  if (mode === "lost append") {
    expect(chunks).toEqual(["Y"]);
    expect(sent).toEqual([]);
    expect(stopped).toEqual(["confirmed"]);
    expect(edits).toEqual([{ channel: "D", ts: "confirmed", text: "ABC" }]);
  }
  if (mode === "embedded bearer") {
    expect(sent.length + edits.length).toBeGreaterThanOrEqual(3);
    for (const p of [...sent, ...edits]) expect(p.text).not.toMatch(/(?:cache_|abc)oc|SYNTHETIC/i);
    expect(edits.at(-1)?.text).toBe("cache_[REDACTED]");
  }
  if (mode === "review stream revised status") {
    expect(sent).toEqual([]);
    expect(stopped).toEqual(["confirmed"]);
    expect(edits.at(-1)).toMatchObject({ ts: "confirmed", text: "done" });
  }
  if (mode === "review canonical without preview") {
    expect(rendered).toContain("Hello @fixture-user, see #example-channel");
    expect(sent).toHaveLength(1);
  }
  if (mode === "stale preview") {
    await late;
    expect(edits.map((edit) => edit.text)).toEqual([
      disclosePrivateReply("late progress", true),
      "result",
    ]);
  }
  if (mode === "expired stream") {
    expect(edits).toHaveLength(1);
    first.journal.close();
    const recovery = await boot(true);
    await recovery.ready;
    expect(uploads).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channel_id: "D", thread_ts: "1", filename: "report.txt" }),
    );
    expect(calls).toEqual(["chat.startStream", "chat.appendStream", "chat.stopStream"]);
    expect(edits).toEqual([
      { channel: "D", ts: "confirmed", text: expect.stringContaining("Report paragraph.") },
    ]);
    expect(sent).toEqual([
      { channel: "D", thread_ts: "1", text: expect.stringContaining("Report ends here") },
    ]);
  }
  if (mode === "no preview continuation") {
    expect(sent).toHaveLength(2);
    expect(rendered).toEqual(sent.map((p) => p.text));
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
  if (mode.startsWith("retired ") || mode === "lost settlement close") {
    const stream = [
      "retired progress close",
      "retired settlement close",
      "lost settlement close",
    ].includes(mode);
    const lost = mode === "lost settlement close";
    expect(sent).toEqual([]);
    expect(edits).toEqual([]);
    expect(stopped).toEqual(lost ? ["confirmed"] : []);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(db.prepare("SELECT message FROM private_previews").all()).toEqual(
        stream ? [{ message: "confirmed" }] : [],
      );
      expect(db.prepare("SELECT phase FROM private_streams").all()).toEqual(
        stream ? [{ phase: lost ? "closing" : "open" }] : [],
      );
    } finally {
      db.close();
    }
    first.journal.close();
    installed = true;
    retireDuringLookup = false;
    for (let generation = 0; generation < 2; generation++) {
      const next = await boot(true);
      await next.ready;
      expect(sent).toEqual(stream ? [] : [{ channel: "D", thread_ts: "1", text: "result" }]);
      expect(stopped).toEqual(stream ? Array(lost ? 2 : 1).fill("confirmed") : []);
      expect(edits).toEqual(stream ? [{ channel: "D", ts: "confirmed", text: "result" }] : []);
      next.journal.close();
    }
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

test("Slack DM continuations prefer a nearby line break over splitting a word", () => {
  const source =
    "SlackTestFixture BEGIN\n" + "Regression fixture.\n".repeat(1800) + "SlackTestFixture END";
  const parts = privateResponseParts("slack", source);
  expect(parts).toHaveLength(2);
  expect(parts[0]).toMatch(/fixture\.\n\n_\(continued 1\)_$/);
  expect(parts[1]).toMatch(/^Regression fixture\./);
  expect(parts[0]?.replace("\n_(continued 1)_", "") + String(parts[1])).toBe(source);
});

test("Slack long unbroken output round-trips without cutting an emoji in half", () => {
  const source = "A".repeat(34977) + "🍊".repeat(20000);
  const parts = privateResponseParts("slack", source);
  expect(parts.every((part) => part.length <= 35000 && Buffer.from(part).toString() === part)).toBe(
    true,
  );
  expect(parts.map((p) => p.replace(/\n_\(continued \d+\)_$/, "")).join("")).toBe(source);
});
