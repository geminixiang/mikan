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
import type { SlackSocketEventArgs, SlackWebApi } from "../adapters/slack/types.js";
import { Bot } from "grammy";
import { slackReceiptJournal } from "./workspace-fixture.js";
import type { ConnectNativeSource, NativeRecovery } from "../adapters/types.js";
import { SlackMessagingBot } from "../adapters/slack/bot.js";
import { TelegramMessagingBot } from "../adapters/telegram/bot.js";

const telegramFetch = vi.hoisted(() => vi.fn());
vi.mock("grammy", async (load) => {
  const sdk = await load<typeof import("grammy")>();
  return {
    ...sdk,
    Api: class extends sdk.Api {
      constructor(token: string, options?: import("grammy").ApiClientOptions) {
        super(token, { ...options, fetch: telegramFetch });
      }
    },
    Bot: class extends sdk.Bot {
      constructor(token: string, options?: ConstructorParameters<typeof sdk.Bot>[1]) {
        super(token, { client: { ...options?.client, fetch: telegramFetch } });
      }
      override async start() {}
      override async stop() {}
    },
  };
});

const privateDeliveryCases = [
  "live",
  "recovered",
  "terminal failure",
  "missing model",
  "confirmed preview",
  "composite",
] as const;
test.each(privateDeliveryCases)(
  "%s delivery retries only proven refusals without leaving execution current",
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
      const post: SlackWebApi["chat"]["postMessage"] = async (msg) => {
        sent.push({
          channel: msg.channel,
          thread_ts: msg.thread_ts,
          text: "text" in msg ? msg.text : undefined,
        });
        seen.push(isCurrent());
        if (mode !== "confirmed preview" && sent.length === 1)
          return { ok: false, error: "not_in_channel" };
        return { ok: true, channel: msg.channel, ts: "confirmed" };
      };
      const source = await listenSlackReceipts({
        socket: {
          on: (_event, fn) => {
            receive = fn;
          },
        },

        web: {
          postOnce: mode === "composite" ? undefined : post,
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
            postMessage: mode === "composite" || mode === "confirmed preview" ? post : vi.fn(),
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
        ? "I couldn't confirm the outcome. Before trying again, check this chat for replies or files and check whether any requested action took effect."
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
    if (mode === "composite") {
      expect(sent).toEqual([{ channel: "D", thread_ts: "1", text }]);
      expect(consume).toHaveBeenCalledOnce();
      return;
    }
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

for (const platform of ["slack", "telegram"] as const) {
  const extra =
    platform === "telegram"
      ? [
          "injected SDK",
          "transformed",
          "redirects allowed",
          "wrong reply",
          "wrong reply chat",
          "unexpected topic",
          "reply chain",
          "wrong topic",
        ]
      : ["wrong thread", "unexpected thread", "outer thread"];
  const privateRecoveryCases = [
    "refusal",
    "lost then denied",
    "transport 403",
    "server error",
    "timeout",
    "contradiction",
    "smaller id",
    ...extra,
  ];
  test.each(privateRecoveryCases)(
    platform + " private recovery with a single submission boundary: %s",
    async (mode) => {
      const root = mkdtempSync(join(tmpdir(), "private-recovery-"));
      const path = join(root, "journal.db");
      const slack = platform === "slack";
      const installation = slack ? "T" : "999";
      const office = slack ? "D" : "42";
      const initial = startTurnJournal(path, connectOfficeRecords);
      const work = initial.start({
        platform,
        installation,
        privateOfficeId: office,
        privatePeerId: slack ? "U" : office,
        ownerUserId: slack ? "U" : office,
        replyThreadId:
          mode === "wrong thread"
            ? "9"
            : mode === "wrong topic"
              ? "topic-9"
              : mode === "reply chain"
                ? "8"
                : null,
        occurrenceId: "11",
        encodedCause: "test",
      })!;
      work.registerJob("test");
      work.settle();
      initial.close();
      let journal = startTurnJournal(path, connectOfficeRecords);
      const db = new DatabaseSync(path, { readOnly: true });
      const state = () =>
        ["replies", "legacy_notice_attempts"].map(
          (table) => db.prepare("SELECT count(*) n FROM " + table).get()?.n,
        );
      let posts = 0,
        accepted = 0;
      const response = (body: unknown, status = 200) => Response.json(body, { status });
      const chat = { id: 42, type: "private" };
      async function transport(input: unknown) {
        const method = String(input).split("/").at(-1);
        switch (method) {
          case "auth.test":
            return response({ ok: true, team_id: installation, user_id: "bot" });
          case "users.list":
            return response({ ok: true, members: [] });
          case "conversations.list":
            return response({ ok: true, channels: [] });
          case "conversations.info":
            return response({ ok: true, channel: { id: office, is_im: true, user: "U" } });
          case "users.info":
            return response({
              ok: true,
              user: { id: "U", team_id: installation, is_bot: false, is_app_user: false },
            });
          case "getMe":
            return response({ ok: true, result: { id: 999 } });
          case "getChat":
            return response({ ok: true, result: chat });
          case "setMyCommands":
            return response({ ok: true, result: true });
          case "chat.postMessage":
          case "sendMessage":
            break;
          default:
            throw Error("Unexpected API method");
        }
        posts++;
        if (mode === "outer thread")
          return response({ ok: true, channel: office, ts: "101.1", thread_ts: "99" });
        if (mode === "wrong thread" || mode === "unexpected thread")
          return response({ ok: true, channel: office, ts: "101.1", message: { thread_ts: "99" } });
        if (mode === "wrong topic" || mode === "unexpected topic")
          return response({
            ok: true,
            result: { chat, message_id: 101, is_topic_message: true, message_thread_id: 99 },
          });
        if (mode === "wrong reply chat")
          return response({
            ok: true,
            result: {
              chat,
              message_id: 101,
              reply_to_message: { message_id: 11, chat: { id: 99 } },
            },
          });
        if (mode === "wrong reply")
          return response({
            ok: true,
            result: { chat, message_id: 101, reply_to_message: { message_id: 99 } },
          });
        if (mode === "contradiction") {
          accepted++;
          return slack
            ? response({ ok: false, error: "not_in_channel", channel: office, ts: "101.1" })
            : response(
                {
                  ok: false,
                  error_code: 403,
                  description: "Forbidden",
                  result: { chat, message_id: 101 },
                },
                403,
              );
        }
        if (mode === "smaller id" || mode === "reply chain") {
          accepted++;
          return slack
            ? response({ ok: true, channel: office, ts: "7.000001" })
            : response({
                ok: true,
                result:
                  mode === "smaller id"
                    ? { chat, message_id: 7 }
                    : {
                        chat,
                        message_id: 101,
                        message_thread_id: 8,
                        reply_to_message: { message_id: 11 },
                      },
              });
        }
        if (mode === "lost then denied" && posts === 1) {
          accepted++;
          throw Error("lost response");
        }
        if (mode === "timeout") throw new DOMException("Timed out", "TimeoutError");
        if (mode === "transport 403")
          throw Object.assign(Error("403 Forbidden"), { error_code: 403 });
        if (mode === "server error")
          return slack
            ? response({ ok: false, error: "internal_error" })
            : response({ ok: false, error_code: 500, description: "error" }, 500);
        if (posts === 1 || mode === "lost then denied")
          return slack
            ? response({ ok: false, error: "channel_not_found" })
            : response({ ok: false, error_code: 403, description: "Forbidden" }, 403);
        accepted++;
        return slack
          ? response({ ok: true, channel: office, ts: "101.1" })
          : response({ ok: true, result: { chat, message_id: 101 } });
      }
      let route: NativeRecovery | undefined;
      const connectLive: ConnectNativeSource = (source) => {
        route = source.recovery;
        source.install(async () => {});
      };
      const handler = {
        isRunning: vi.fn(),
        getRunningSessions: vi.fn(),
        handleEvent: vi.fn(),
        handleStop: vi.fn(),
        forceStop: vi.fn(),
      };
      telegramFetch.mockImplementation(transport);
      const client =
        mode === "injected SDK" || mode === "transformed" || mode === "redirects allowed"
          ? new Bot("1:fixture", {
              client: {
                baseFetchConfig: { redirect: mode === "redirects allowed" ? "follow" : "error" },
              },
            })
          : undefined;
      if (mode === "transformed")
        client?.api.config.use((prev, method, payload, signal) => prev(method, payload, signal));
      const bot = slack
        ? new SlackMessagingBot(handler, {
            connectLive,
            receiptJournal: slackReceiptJournal(root),
            appToken: "fixture",
            botToken: "fixture",
            socket: { on: vi.fn(), start: async () => {}, disconnect: async () => {} },
            fetch: transport,
          })
        : new TelegramMessagingBot(handler, { connectLive, client, token: "fixture" });
      onTestFinished(async () => {
        telegramFetch.mockReset();
        vi.useRealTimers();
        await bot.stop();
        db.close();
        journal.close();
        rmSync(root, { force: true, recursive: true });
      });
      await bot.start();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const box = journal.connectOutbox(route);
      await box.retry();
      expect(posts).toBe(1);
      const refused = mode === "refusal";
      const confirmed = mode === "smaller id" || mode === "reply chain";
      expect(state()).toEqual(confirmed ? [0, 0] : [1, refused ? 0 : 1]);
      const after = confirmed || refused ? [0, 0] : [1, 1];
      await vi.advanceTimersByTimeAsync(30000);
      expect(posts).toBe(refused ? 2 : 1);
      expect(state()).toEqual(after);
      await box.retry();
      journal.close();
      journal = startTurnJournal(path, connectOfficeRecords);
      await journal.connectOutbox(route).retry();
      expect(posts).toBe(refused ? 2 : 1);
      expect(accepted).toBe(
        confirmed || refused || mode === "lost then denied" || mode === "contradiction" ? 1 : 0,
      );
      expect(state()).toEqual(after);
    },
  );
}
