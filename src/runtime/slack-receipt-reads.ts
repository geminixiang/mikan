import type { DatabaseSync } from "node:sqlite";
import type { ReceiptRun } from "./types.js";

export const slackReceiptSchema = `CREATE TABLE IF NOT EXISTS slack_receipt_bindings (delivery TEXT PRIMARY KEY, route TEXT NOT NULL, instance TEXT, reply TEXT);
   CREATE TABLE IF NOT EXISTS slack_channel_streams (team TEXT NOT NULL,bot TEXT NOT NULL,channel TEXT NOT NULL,ts TEXT NOT NULL,PRIMARY KEY(team,bot,channel,ts))`;
interface Source {
  readonly channel: string;
  readonly installation: string;
  readonly ts: string;
  readonly thread?: string;
  readonly user: string;
  readonly actionId?: unknown;
  readonly actionMessage?: unknown;
}
interface Binding {
  source: Source;
  check(): void;
  storage<T>(run: (handle: ReturnType<ReceiptRun["sessionStorage"]>) => Promise<T>): Promise<T>;
}
type Active = (address: { platform: "slack"; conversationId: string }, key: string) => boolean;
interface SessionReads {
  active: Active;
  historyExists: (
    handle: ReturnType<ReceiptRun["sessionStorage"]>,
    key: string,
  ) => Promise<boolean>;
  receiptSubmission: (
    handle: ReturnType<ReceiptRun["sessionStorage"]>,
    key: string,
    request: string,
  ) => Promise<{ instance: string; admitted: boolean } | undefined>;
}
function receiptIdentity(source: Source) {
  const { installation, channel, ts, thread, user, actionId: action, actionMessage } = source;
  if (
    !ts ||
    !user ||
    !installation ||
    !channel ||
    (ts.startsWith("action:") ? typeof action !== "string" || !action : action !== undefined)
  )
    throw new Error("Unknown Slack receipt");
  const key = thread ? `${channel}:${thread}` : channel;
  const delivery = JSON.stringify(["slack", installation, channel, ts]);
  const route = JSON.stringify([key, user, action ?? null, actionMessage ?? null]);
  const request = `slack:${channel}:${ts}`;
  return { installation, channel, ts, thread, user, action, key, delivery, route, request };
}
function channelStreams(db: DatabaseSync) {
  return {
    opened(team: string, bot: string, channel: string, ts: string) {
      db.prepare("INSERT OR IGNORE INTO slack_channel_streams VALUES(?,?,?,?)").run(
        team,
        bot,
        channel,
        ts,
      );
    },
    closed(team: string, bot: string, channel: string, ts: string) {
      db.prepare(
        "DELETE FROM slack_channel_streams WHERE team=? AND bot=? AND channel=? AND ts=?",
      ).run(team, bot, channel, ts);
    },
    pending(team: string, bot: string) {
      return db
        .prepare("SELECT channel,ts FROM slack_channel_streams WHERE team=? AND bot=?")
        .all(team, bot)
        .flatMap(({ channel, ts }) =>
          typeof channel === "string" &&
          typeof ts === "string" &&
          /^[CG][A-Z0-9]+$/.test(channel) &&
          /^\d+\.\d+$/.test(ts)
            ? [{ channel, ts }]
            : [],
        );
    },
  };
}
export function slackReceiptJournal(db: DatabaseSync) {
  const get = db.prepare(
    "SELECT route,instance,reply FROM slack_receipt_bindings WHERE delivery=?",
  );
  const claimed = db.prepare("SELECT 1 FROM public_occurrences WHERE id=?");
  return {
    channelStreams: channelStreams(db),
    registerSlackSubmission(delivery: string, key: string, instance: string) {
      const row = get.get(delivery);
      if (!row) return;
      if (JSON.parse(String(row.route))[0] !== key || !instance || !claimed.get(delivery))
        throw new Error("Mismatched Slack submission");
      if (row.instance !== null && row.instance !== instance)
        throw new Error("Replaced Slack submission");
      db.prepare(
        "UPDATE slack_receipt_bindings SET instance=? WHERE delivery=? AND instance IS NULL",
      ).run(instance, delivery);
    },
    slackReceiptReads({ active, historyExists, receiptSubmission }: SessionReads) {
      return ({ source, storage, check }: Binding) => {
        const { installation, channel, ts, thread, user, action, key, delivery, route, request } =
          receiptIdentity(source);
        const existing = get.get(delivery);
        if (existing && existing.route !== route) throw new Error("Mismatched Slack occurrence");
        if (!existing && !claimed.get(delivery))
          db.prepare("INSERT INTO slack_receipt_bindings(delivery,route) VALUES(?,?)").run(
            delivery,
            route,
          );
        function current() {
          check();
          const row = get.get(delivery);
          if (!row || row.route !== route) throw new Error("Unknown Slack receipt binding");
          return row;
        }
        return {
          async threadExists() {
            if (arguments.length) throw new Error("Receipt takes no selectors");
            current();
            if (!thread) return false;
            const result =
              active({ platform: "slack", conversationId: channel }, key) ||
              (await storage((handle) => historyExists(handle, key)));
            current();
            return result;
          },
          async requestState(): Promise<"unseen" | "admitted" | "answered"> {
            if (arguments.length) throw new Error("Receipt takes no selectors");
            current();
            const native = await storage((handle) => receiptSubmission(handle, key, request));
            const row = current();
            const privateId = action
              ? "button:" + channel + ":" + ts.slice("action:".length)
              : request;
            const personal = db
              .prepare(
                "SELECT r.original,p.instance,f.message FROM receipts r LEFT JOIN pi_sessions p ON p.work=r.work LEFT JOIN reply_forks f ON f.parent=r.work WHERE r.occurrence=?",
              )
              .get(JSON.stringify(["slack", installation, channel, privateId]));
            if (personal) {
              const original = JSON.parse(String(personal.original));
              if (
                original.privatePeerId !== user ||
                original.replyThreadId !== (thread ?? null) ||
                (personal.instance !== null && personal.instance !== native?.instance)
              )
                throw new Error("Mismatched Slack receipt registration");
              return personal.message ? "answered" : "admitted";
            }
            if (row.instance !== null && row.instance !== native?.instance)
              throw new Error("Replaced Slack session instance");
            if (claimed.get(delivery)) return row.reply && row.instance ? "answered" : "admitted";
            return native?.admitted ? "admitted" : "unseen";
          },
          confirmed(reply: string) {
            const row = get.get(delivery);
            if (row?.route === route && row.instance && claimed.get(delivery))
              db.prepare(
                "UPDATE slack_receipt_bindings SET reply=? WHERE delivery=? AND reply IS NULL",
              ).run(reply, delivery);
          },
        };
      };
    },
  };
}
