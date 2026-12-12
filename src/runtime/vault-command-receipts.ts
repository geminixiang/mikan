interface VerifiedCommandSource<Handle extends object, Cause> {
  install(receive: (actual: Handle) => Promise<void>): void;
  delivery(actual: Handle):
    | {
        thread: string | null;
        command: string;
        family: string;
        confirmation?: string;
        reply(link: string): Promise<void>;
      }
    | undefined;
  evidence(actual: Handle):
    | {
        origin: string;
        kind: string;
        occurrence: string;
        peer: string | null;
        installation: string;
        user: string;
        office: { platform: string; conversationId: string };
      }
    | undefined;
  attestDM(actual: Handle): Cause;
  bindAdmission(actual: Handle): { admits(cause: Cause): boolean };
  causeOwner(
    cause: Cause,
  ): Readonly<{ platform: string; installation: string; user: string }> | undefined;
  causeOffice(cause: Cause): Readonly<{ platform: string; conversationId: string }>;
}
export function vaultCommandReceipts<Handle extends object, Cause>(
  source: VerifiedCommandSource<Handle, Cause>,
) {
  function inspect(actual: Handle) {
    const facts = source.evidence(actual);
    const delivery = source.delivery(actual);
    if (
      !facts ||
      !delivery ||
      facts.kind !== "direct" ||
      facts.origin !== "own_message" ||
      !facts.peer ||
      facts.peer !== facts.user
    )
      return;
    const expected = source.bindAdmission(actual);
    const cause = source.attestDM(actual);
    if (!expected.admits(cause)) return;
    const person = source.causeOwner(cause);
    const office = source.causeOffice(cause);
    if (
      !person ||
      person.user !== facts.peer ||
      person.platform !== facts.office.platform ||
      person.installation !== facts.installation ||
      office.platform !== person.platform ||
      office.conversationId !== facts.office.conversationId
    )
      return;
    return {
      reply: delivery.reply,
      receipt: Object.freeze({
        thread: delivery.thread,
        person,
        office: office.conversationId,
        peer: facts.peer,
        kind: facts.kind,
        origin: facts.origin,
        occurrence: facts.occurrence,
        command: delivery.command,
        confirmation: delivery.confirmation,
        family: delivery.family,
      }),
    };
  }
  const receipts = new WeakMap<object, NonNullable<ReturnType<typeof inspect>>["receipt"]>();
  return Object.freeze({
    installReceipt(receive: (handle: object) => Promise<string | undefined>) {
      source.install(async (actual) => {
        const capture = inspect(actual);
        if (!capture) return;
        const handle = Object.freeze({});
        receipts.set(handle, capture.receipt);
        try {
          const link = await receive(handle);
          if (link) await capture.reply(link);
        } finally {
          receipts.delete(handle);
        }
      });
    },
    readReceipt(handle: object) {
      return receipts.get(handle);
    },
  });
}
