import { AsyncLocalStorage } from "node:async_hooks";
import type { storedOfficeRecords } from "./scope.js";
import type { BoundSessionStorage } from "./types.js";
import { pinOfficeChat } from "./chat-file.js";
import { saveIncomingAttachments } from "./receipt-files.js";
import type {
  Workspace,
  OfficeAddress,
  IncomingAttachment,
  SavedAttachments,
  Office,
} from "./types.js";

import { slackRoutingSnapshot } from "../settings/index.js";
import { registerSlackReplyTarget } from "./slack-reply.js";
interface SlackReceipt {
  readonly control?: true;
  readonly verifiedSlackFileShare?: true;
  readonly interaction?: Readonly<Record<string, unknown>>;
  readonly date?: string;
  readonly directPeer?: string;
  readonly installation: string;
  readonly channel: string;
  readonly ts: string;
  readonly thread?: string;
  readonly text: string;
  readonly user: string;
  readonly userName?: string;
  readonly displayName?: string;
  readonly files: readonly string[];
  readonly items?: readonly IncomingAttachment[];
  readonly bot: boolean;
  readonly botId?: string;
  readonly appId?: string;
  readonly subtype?: string;
}
interface Line {
  ts: string;
  speaker: string;
  text: string;
  isMikan: boolean;
}
function recent(file: ReturnType<typeof pinOfficeChat>, receipt: SlackReceipt) {
  const lines: Line[] = [];
  for (const raw of file.read().split("\n")) {
    let row;
    try {
      row = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!row || typeof row.ts !== "string" || typeof row.text !== "string" || row.ts === receipt.ts)
      continue;
    const thread = row.threadTs === row.ts ? undefined : row.threadTs;
    if (
      receipt.thread ? row.ts !== receipt.thread && thread !== receipt.thread : thread !== undefined
    )
      continue;
    const isMikan = row.user === "bot" && row.isMessagingBot === true;
    const last = lines.at(-1);
    if (last?.isMikan && isMikan && last.ts === row.ts) last.text += row.text;
    else
      lines.push({
        ts: row.ts,
        text: row.text,
        speaker: isMikan
          ? "mikan"
          : String(row.displayName ?? row.userName ?? row.user ?? "unknown"),
        isMikan,
      });
  }
  return lines.slice(-12);
}
function verifiedPeer(r: SlackReceipt) {
  return (
    (r.control || (r.verifiedSlackFileShare && !r.bot && r.files.length > 0)) &&
    r.directPeer &&
    r.directPeer === r.user
  );
}
const intake = new AsyncLocalStorage<object>();
interface ReceiptReads {
  threadExists(): Promise<boolean>;
  requestState(): Promise<"unseen" | "admitted" | "answered">;
  confirmed(reply: string): void;
}
interface QueryBinding {
  source: Pick<SlackReceipt, "channel" | "ts" | "thread" | "user" | "installation"> & {
    actionId?: unknown;
    actionMessage?: unknown;
  };
  check(): void;
  storage<T>(run: (handle: BoundSessionStorage) => Promise<T>): Promise<T>;
}
interface ReceiptQueryOptions<H extends object> {
  records: ReturnType<typeof storedOfficeRecords>;
  actual: H;
  receipt: SlackReceipt;
  address: OfficeAddress;
  check(n: number): void;
}
function receiptQuery<H extends object>({
  records,
  actual,
  receipt,
  address,
  check,
}: ReceiptQueryOptions<H>): QueryBinding {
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
function receiptStaging(
  office: Office,
  receipt: SlackReceipt,
  check: (n: number) => void,
  pinned: () => void,
) {
  const items = (receipt.items ?? []).map((item) => Object.freeze({ ...item }));
  let staged: Promise<SavedAttachments> | undefined;
  function current() {
    check(0);
    pinned();
  }
  return async function stageFiles() {
    check(arguments.length);
    current();
    const result = await (staged ??= saveIncomingAttachments(office, items, current));
    current();
    return result;
  };
}
export function slackIntakeChat(
  workspace: Workspace,
  admit: (
    address: OfficeAddress,
    installation: string,
    kind: "shared" | "direct",
  ) => (() => boolean) | undefined,
  records: ReturnType<typeof storedOfficeRecords>,
) {
  return <H extends object>(
    lookup: (actual: H) => SlackReceipt | undefined,
    bindReads?: (binding: QueryBinding) => ReceiptReads,
  ) => {
    const spent = new WeakSet<H>();
    return async function enter<T>(
      actual: H,
      decide: (operations: {
        routing: ReturnType<typeof slackRoutingSnapshot>;
        stageFiles(): Promise<SavedAttachments>;
        threadExists(): Promise<boolean>;
        requestState(): Promise<"unseen" | "admitted" | "answered">;
        append(): void;
        readRecent(): readonly Line[];
      }) => Promise<T>,
    ) {
      const receipt = lookup(actual);
      if (!receipt || spent.has(actual)) throw new Error("No live Slack intake receipt");
      spent.add(actual);
      const address = Object.freeze({
        platform: "slack",
        conversationId: receipt.channel,
      } as const);
      const direct = receipt.channel.startsWith("D");
      if (direct && !verifiedPeer(receipt)) throw new Error("No verified DM control peer");
      const current = admit(address, receipt.installation, direct ? "direct" : "shared");
      if (!current) throw new Error("Foreign Slack intake office");
      const office = workspace.office(address);
      office.ensure();
      const file = pinOfficeChat(workspace, address);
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
          const reads = bindReads?.(receiptQuery({ records, actual, receipt, address, check }));
          return decide(
            registerSlackReplyTarget(
              Object.freeze({
                stageFiles: receiptStaging(office, receipt, check, file.check),
                threadExists: reads?.threadExists ?? unavailable,
                requestState: reads?.requestState ?? unavailable,
                routing: slackRoutingSnapshot(office),
                append() {
                  check(arguments.length);
                  if (appended) throw new Error("Receipt already appended");
                  appended = true;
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
                workspace,
                address,
                identity: file.identity,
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
