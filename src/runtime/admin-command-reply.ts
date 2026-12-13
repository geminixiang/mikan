import type { ReceiptRun, ConversationRuntimeOptions } from "./types.js";

export class AdminCommandReply {
  readonly #work: string;
  readonly #link: string;

  constructor(run: ReceiptRun, base: string, store: ConversationRuntimeOptions["adminTokenStore"]) {
    if (run.recovered || !run.current() || run.fileInputOnly) throw Error("Inactive admin command");
    const { address } = run.officeView();
    const { token } = store.create({
      platform: address.platform,
      platformUserId: run.userId,
      conversationId: address.conversationId,
    });
    this.#work = run.workId;
    this.#link = base + "/admin?token=" + token;
  }

  forSettlement(work: string) {
    if (work !== this.#work) throw Error("Admin reply belongs to different work");
    return this.#link;
  }
}
export type PrivateReply = string | AdminCommandReply | undefined;
