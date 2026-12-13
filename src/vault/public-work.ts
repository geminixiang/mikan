import { isRecord } from "../unknown-values.js";
import { topStories } from "./public-read-policy.js";

interface PublicMint {
  read(): Promise<readonly number[]>;
  revoke(): Promise<void>;
}
export const publicStoryRequest = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: {
    name: "execute_action",
    arguments: { actionId: topStories, connectionName: "default", input: {} },
  },
});
export function storyIds(reply: unknown): readonly number[] {
  if (
    isRecord(reply) &&
    reply.jsonrpc === "2.0" &&
    reply.id === 1 &&
    isRecord(reply.result) &&
    !reply.result.isError &&
    isRecord(reply.result.structuredContent)
  ) {
    const payload = reply.result.structuredContent;
    if (
      payload.ok === true &&
      isRecord(payload.data) &&
      Array.isArray(payload.data.story_ids) &&
      payload.data.story_ids.every(
        (id: unknown) => typeof id === "number" && Number.isSafeInteger(id) && id > 0,
      )
    )
      return Object.freeze([...payload.data.story_ids]);
  }
  throw Error("Public read unavailable");
}
export function bindPublicWork(current: () => boolean, mint: () => Promise<PublicMint>) {
  const selection = Object.freeze({
    async topStoryIds() {
      if (arguments.length || !current()) throw Error("Public read unavailable");
      try {
        const token = await mint();
        let ids: readonly number[];
        try {
          if (!current()) throw Error("Public read unavailable");
          ids = await token.read();
        } finally {
          await token.revoke();
        }
        if (current()) return ids;
      } catch {
        throw Error("Public read unavailable");
      }
      throw Error("Public read unavailable");
    },
  });
  return Object.freeze({ publicActions: () => selection });
}
