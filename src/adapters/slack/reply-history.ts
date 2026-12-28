import { AsyncLocalStorage } from "node:async_hooks";
import type { SlackMessagingBotOptions } from "./types.js";
import type { SlackSend } from "../../office/types.js";
export class SlackReplyHistory {
  readonly #posts = new AsyncLocalStorage<
    (ref: Pick<SlackSend, "channel" | "ts" | "thread">) => void
  >();
  readonly #proofs = new WeakMap<object, SlackSend>();
  readonly #bind:
    | ReturnType<NonNullable<SlackMessagingBotOptions["installReplyHistory"]>>
    | undefined;
  constructor(
    install: SlackMessagingBotOptions["installReplyHistory"],
    private installation: () => string | null,
  ) {
    this.#bind = install?.((proof) => this.#proofs.get(proof));
  }
  posted(channel: string, ts: string, thread?: string) {
    this.#posts.getStore()?.({ channel, ts, thread });
  }
  forTarget(target: object) {
    const installation = this.installation();
    let sent: SlackSend | undefined;
    return {
      post: <T>(send: () => Promise<T>) =>
        this.#posts.run((ref) => {
          sent = { ...ref, target, installation: installation ?? "" };
        }, send),
      finish: (text: string, id: string, suggestions?: readonly string[]) => {
        if (!this.#bind || !sent || sent.ts !== id || this.installation() !== installation) return;
        const proof = Object.freeze({});
        this.#proofs.set(proof, { ...sent, suggestions });
        sent = undefined;
        try {
          this.#bind(proof).append(text);
        } finally {
          this.#proofs.delete(proof);
        }
      },
    };
  }
}
