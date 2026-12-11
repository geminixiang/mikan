import type { startTurnJournal } from "./turn-journal.js";

type Journal = ReturnType<typeof startTurnJournal>;
export interface ReceiptInput {
  readonly text: string;
  readonly attachments: readonly Readonly<{ name: string; workspaceFile: string }>[];
}
interface LiveSource<H> {
  install(receive: (actual: H) => Promise<void>): void;
  evidence(actual: H):
    | Readonly<{
        office: Readonly<{ platform: string; conversationId: string }>;
        installation: string;
        occurrence: string;
        user: string;
        peer: string | null;
        origin: string;
        kind: string;
      }>
    | undefined;
  delivery(
    actual: H,
  ):
    | {
        text: string;
        materialize(): Promise<ReceiptInput["attachments"]>;
        thread: string | null;
        reply(text: string): Promise<void>;
      }
    | undefined;
}
export interface ReceiptRun {
  readonly platform: string;
  readonly conversationId: string;
  readonly installation: string;
  readonly userId: string;
  readonly thread: string | null;
  readonly occurrence: string;
  readonly workId: string;
  readonly sessionInstanceId: string;
  current(): boolean;
}
export interface LiveReceiptOptions<H, C> {
  source: LiveSource<H>;
  journal: Journal;
  attestDM(actual: H): C;
  bindAdmission(actual: H): Readonly<{ admits(cause: C): boolean }>;
  persistenceFor(cause: C): Readonly<{ encodeCause(): string }>;
  causeOwner(
    cause: C,
  ): Readonly<{ platform: string; installation: string; user: string }> | undefined;
  queue(commit: () => Promise<void>): void;
  consume(input: ReceiptInput, run: ReceiptRun): Promise<string>;
}

export function mountLiveReceipts<H, C>({
  source,
  journal,
  attestDM,
  bindAdmission,
  persistenceFor,
  causeOwner,
  queue,
  consume,
}: LiveReceiptOptions<H, C>) {
  const pending = new Set<string>();
  source.install(async (actual) => {
    const delivery = source.delivery(actual);
    const receipt = source.evidence(actual);
    if (
      !delivery ||
      receipt?.kind !== "direct" ||
      receipt.origin !== "own_message" ||
      !receipt.peer ||
      receipt.peer !== receipt.user
    )
      return;
    const binding = bindAdmission(actual);
    const cause = attestDM(actual);
    if (!binding.admits(cause)) return;
    const owner = causeOwner(cause);
    if (
      !owner ||
      owner.platform !== receipt.office.platform ||
      owner.installation !== receipt.installation ||
      owner.user !== receipt.peer
    )
      return;
    const { text, materialize, reply, thread } = delivery;
    const coordinates = [
      receipt.office.platform,
      receipt.installation,
      receipt.office.conversationId,
      receipt.occurrence,
    ] as const;
    const occurrence = JSON.stringify(coordinates);
    if (pending.has(occurrence) || journal.recorded(...coordinates)) return;
    pending.add(occurrence);
    try {
      const attachments = await materialize();
      const input = Object.freeze({
        text,
        attachments: Object.freeze(
          attachments.map(({ name, workspaceFile }) => Object.freeze({ name, workspaceFile })),
        ),
      });
      const work = journal.start(
        {
          platform: receipt.office.platform,
          privateOfficeId: receipt.office.conversationId,
          installation: receipt.installation,
          privatePeerId: receipt.peer,
          ownerUserId: owner.user,
          occurrenceId: receipt.occurrence,
          replyThreadId: thread,
          encodedCause: persistenceFor(cause).encodeCause(),
        },
        input,
      );
      if (!work) return;
      let consumed = false;
      queue(async function commit() {
        if (arguments.length || consumed || !work.current()) return;
        consumed = true;
        const result = await consume(
          input,
          Object.freeze({
            platform: work.anchor.platform,
            conversationId: work.anchor.privateOfficeId,
            installation: work.anchor.installation,
            userId: work.anchor.ownerUserId,
            thread: work.anchor.replyThreadId,
            occurrence: work.anchor.occurrenceId,
            workId: work.anchor.workId,
            sessionInstanceId: work.anchor.sessionInstanceId,
            current: work.current,
          }),
        );
        if (!work.current()) return;
        await reply(result);
        work.settle();
      });
    } finally {
      pending.delete(occurrence);
    }
  });
}
