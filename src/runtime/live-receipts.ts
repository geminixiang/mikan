import type { Person, BoundHostRecord } from "../identity/types.js";
import type { startTurnJournal } from "./turn-journal.js";

type Journal = ReturnType<typeof startTurnJournal>;
export interface ReceiptInput {
  readonly text: string;
  readonly attachments: readonly Readonly<{ name: string; workspaceFile: string }>[];
}
type Work = NonNullable<ReturnType<Journal["start"]>>;
interface LiveSource<H> {
  recovery?: {
    platform: string;
    installation: string;
    locate(
      office: string,
      thread: string | null,
      occurrence: string,
    ): Promise<{ peer: string; reply(text: string): Promise<void> } | undefined>;
  };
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
  delivery(actual: H):
    | {
        text: string;
        materialize(): Promise<ReceiptInput["attachments"]>;
        thread: string | null;
        reply(text: string): Promise<void>;
      }
    | undefined;
}
export interface ReceiptRun {
  readonly owner: Person;
  readonly recovered: boolean;
  retire(): void;
  claim(task: number, digest: string): string;
  acknowledge(task: number, digest: string): boolean;
  attachEngine: Work["attachEngine"];
  engineMatches: Work["engineMatches"];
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
  causeOwner(cause: C): Person | undefined;
  recoveryFor?(record: BoundHostRecord): { restoreCause(): C };
  queue(commit: () => Promise<void>): void;
  consume(input: ReceiptInput, run: ReceiptRun): Promise<string | undefined>;
}

const runOf = (work: Work, owner: Person, recovered: boolean): ReceiptRun =>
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
    owner,
    recovered,
    retire: work.settle,
    claim: (task: number, digest: string) => work.claimMutation(task, 0, digest),
    acknowledge: (task: number, digest: string) => work.acknowledge(task, 0, digest),
    attachEngine: work.attachEngine,
    engineMatches: work.engineMatches,
  });

export function mountLiveReceipts<H, C>({
  source,
  journal,
  attestDM,
  bindAdmission,
  persistenceFor,
  causeOwner,
  recoveryFor,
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
        const result = await consume(input, runOf(work, owner, false));
        if (!work.current()) return;
        if (result !== undefined) await reply(result);
        work.settle();
      });
    } finally {
      pending.delete(occurrence);
    }
  });
  return recoverRegistered({ source, journal, recoveryFor, causeOwner, consume });
}

function recoverRegistered<H, C>({
  source,
  journal,
  recoveryFor,
  causeOwner,
  consume,
}: Pick<
  LiveReceiptOptions<H, C>,
  "source" | "journal" | "recoveryFor" | "causeOwner" | "consume"
>) {
  const native = source.recovery;
  if (!native || !recoveryFor) return Promise.resolve();
  return Promise.all(
    journal.recover(native.platform, native.installation).map(async (work) => {
      const { anchor } = work;
      const bound = await native.locate(
        anchor.privateOfficeId,
        anchor.replyThreadId,
        anchor.occurrenceId,
      );
      const owner = causeOwner(recoveryFor(work.record).restoreCause());
      if (
        !bound ||
        !owner ||
        bound.peer !== anchor.privatePeerId ||
        owner.user !== bound.peer ||
        owner.platform !== native.platform ||
        owner.installation !== native.installation
      ) {
        work.settle();
        return;
      }
      const result = await consume({ text: "", attachments: [] }, runOf(work, owner, true));
      if (!work.current()) return;
      if (result !== undefined) await bound.reply(result);
      work.settle();
    }),
  ).then(() => {});
}
