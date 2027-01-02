import { AsyncLocalStorage } from "node:async_hooks";
import type { storedOfficeRecords } from "./scope.js";
import { openIntakeChat, type pinOfficeChat } from "./chat-file.js";
import { stageReceiptFiles } from "./receipt-files.js";
import { SLACK_SLASH_SUBTYPE } from "./types.js";
import type {
  Workspace,
  OfficeAddress,
  BindInstallation,
  SlackIntakeMessage,
  SlackRecentLine,
  SlackIntakeScope,
  SlackQueryBinding,
} from "./types.js";

import { slackRoutingSnapshot } from "../settings/index.js";
import { registerSlackReplyTarget } from "./slack-reply.js";
type SlackReceipt = Readonly<SlackIntakeMessage>;
function alreadyLogged(file: ReturnType<typeof pinOfficeChat>, ts: string) {
  let found = false;
  file.visitNewest((row) => {
    found = row.ts === ts && row.subtype !== SLACK_SLASH_SUBTYPE;
    return !found;
  });
  return found;
}
const RECENT_LINES = 12;
function recent(file: ReturnType<typeof pinOfficeChat>, receipt: SlackReceipt) {
  const lines: SlackRecentLine[] = [];
  file.visitNewest((row) => {
    if (typeof row.ts !== "string" || typeof row.text !== "string" || row.ts === receipt.ts)
      return true;
    const thread = row.threadTs === row.ts ? undefined : row.threadTs;
    if (
      receipt.thread ? row.ts !== receipt.thread && thread !== receipt.thread : thread !== undefined
    )
      return true;
    const isMikan = row.user === "bot" && row.isMessagingBot === true;
    const last = lines.at(-1);
    if (last?.isMikan && isMikan && last.ts === row.ts) last.text = row.text + last.text;
    else {
      if (lines.length === RECENT_LINES) return false;
      lines.push({
        ts: row.ts,
        text: row.text,
        speaker: isMikan
          ? "mikan"
          : String(row.displayName ?? row.userName ?? row.user ?? "unknown"),
        isMikan,
      });
    }
    return isMikan || lines.length < RECENT_LINES;
  }, receipt.thread);
  return lines.toReversed();
}
function verifiedPeer(r: SlackReceipt) {
  return (
    (r.control || (r.verifiedSlackFileShare && !r.bot && r.files.length > 0)) &&
    r.directPeer &&
    r.directPeer === r.user
  );
}
const intake = new AsyncLocalStorage<object>();
interface ReceiptReads extends Pick<SlackIntakeScope, "requestState"> {
  confirmed(reply: string): void;
}
interface ReceiptQueryOptions<H extends object> {
  records: ReturnType<typeof storedOfficeRecords>;
  actual: H;
  receipt: SlackReceipt;
  address: OfficeAddress;
  check(n: number): void;
}
function receiptQuery<H extends object>(options: ReceiptQueryOptions<H>): SlackQueryBinding {
  const { records, actual, receipt, address, check } = options;
  const { channel, ts, thread, user, installation, interaction } = receipt;
  const sessionKey = thread ? channel + ":" + thread : channel;
  const enter = records<H>((candidate) => {
    check(0);
    return candidate === actual ? { office: address, sessionKey, installation } : undefined;
  });
  return {
    source: {
      channel,
      ts,
      thread,
      user,
      installation,
      actionId: interaction?.actionId,
      actionMessage: interaction?.messageTs,
    },
    check: () => check(0),
    storage: (run) => enter(actual, (scope) => run(scope.sessionStorage())),
  };
}
const unavailable = async (): Promise<never> => {
  throw new Error("Run receipt reads unavailable");
};
export function slackIntakeChat(
  workspace: Workspace,
  admit: BindInstallation,
  records: ReturnType<typeof storedOfficeRecords>,
  project?: (address: OfficeAddress) => boolean,
) {
  return <H extends object>(
    lookup: (actual: H) => SlackReceipt | undefined,
    bindReads?: (binding: SlackQueryBinding) => ReceiptReads,
  ) => {
    const spent = new WeakSet<H>();
    return async function enter<T>(
      actual: H,
      decide: (operations: SlackIntakeScope) => Promise<T>,
    ) {
      const receipt = lookup(actual);
      if (!receipt || spent.has(actual)) throw new Error("No live Slack intake receipt");
      spent.add(actual);
      const address = Object.freeze({
        platform: "slack",
        conversationId: receipt.channel,
      } as const);
      const direct = receipt.channel.startsWith("D");
      const projectOnly = direct && project?.(address);
      if (direct && !verifiedPeer(receipt)) throw new Error("No verified DM control peer");
      const current = admit(address, receipt.installation, direct ? "direct" : "shared");
      if (!current) throw new Error("Foreign Slack intake office");
      const { office, file, target } = openIntakeChat(workspace, address);
      let active = true;
      let appended = false;
      function check(n: number) {
        if (
          n ||
          !active ||
          intake.getStore() !== actual ||
          lookup(actual) !== receipt ||
          !current?.()
        )
          throw new Error("Intake operation is outside the original decision");
      }
      try {
        return await intake.run(actual, () => {
          const reads =
            receipt.control && receipt.subtype === SLACK_SLASH_SUBTYPE
              ? undefined
              : bindReads?.(receiptQuery({ records, actual, receipt, address, check }));
          const items = (receipt.items ?? []).map((item) => Object.freeze({ ...item }));
          const checkFiles = () => {
            check(0);
            file.check();
          };
          return decide(
            registerSlackReplyTarget(
              Object.freeze({
                stageFiles: stageReceiptFiles(office, items, checkFiles, check, projectOnly),
                requestState: reads?.requestState ?? unavailable,
                routing: slackRoutingSnapshot(office),
                append(mode?: "if-missing") {
                  check(mode === "if-missing" ? arguments.length - 1 : arguments.length);
                  if (appended) throw new Error("Receipt already appended");
                  appended = true;
                  if (mode === "if-missing" && alreadyLogged(file, receipt.ts)) return;
                  file.append(
                    `${JSON.stringify({ date: receipt.date ?? new Date(Number(receipt.ts) * 1000).toISOString(), platform: receipt.interaction ? "slack" : undefined, slackInteraction: receipt.interaction, ts: receipt.ts, threadTs: receipt.thread, user: receipt.user, userName: receipt.userName, displayName: receipt.displayName, text: receipt.text, isMessagingBot: receipt.bot, botId: receipt.botId, appId: receipt.appId, subtype: receipt.subtype, attachments: receipt.files.map((name) => ({ name })) })}\n`,
                  );
                },
                readRecent() {
                  check(arguments.length);
                  if (direct || receipt.control)
                    throw new Error("A control cannot read chat history");
                  return recent(file, receipt);
                },
              }),
              {
                ...target,
                confirmed: reads?.confirmed,
                installation: receipt.installation,
                occurrence: receipt.ts,
                thread: receipt.thread,
                check: () => {
                  if (!current()) throw new Error("Inactive Slack reply");
                },
              },
            ),
          );
        });
      } finally {
        active = false;
        file.close();
      }
    };
  };
}
