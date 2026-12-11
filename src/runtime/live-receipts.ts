import type { startTurnJournal } from "./turn-journal.js";

type Journal = ReturnType<typeof startTurnJournal>;
interface Input {
  readonly text: string;
  readonly attachments: readonly Readonly<{ name: string }>[];
}
interface LiveSource<H> {
  install(receive: (actual: H) => Promise<void>): void;
  evidence(
    actual: H,
  ):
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
  ): (Input & { thread: string | null; reply(text: string): Promise<void> }) | undefined;
}
interface LiveReceiptOptions<H, C> {
  source: LiveSource<H>;
  journal: Journal;
  attestDM(actual: H): C;
  bindAdmission(actual: H): Readonly<{ admits(cause: C): boolean }>;
  persistenceFor(cause: C): Readonly<{ encodeCause(): string }>;
  causeOwner(
    cause: C,
  ): Readonly<{ platform: string; installation: string; user: string }> | undefined;
  queue(commit: () => Promise<void>): void;
  consume(input: Input, requestId: string): Promise<string>;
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
    const { text, attachments, reply, thread } = delivery;
    const input = Object.freeze({
      text,
      attachments: Object.freeze(attachments.map(({ name }) => Object.freeze({ name }))),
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
      const result = await consume(input, work.anchor.workId);
      if (!work.current()) return;
      await reply(result);
      work.settle();
    });
  });
}
