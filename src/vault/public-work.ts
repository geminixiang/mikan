import { isRecord } from "../unknown-values.js";
import { pilotLimits } from "./read-metadata.js";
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
    const connection = payload.connection,
      data = payload.data;
    if (
      payload.ok === true &&
      isRecord(connection) &&
      connection.service === "hackernews" &&
      connection.id === "hackernews:default" &&
      connection.connectionName === "default" &&
      connection.default === true &&
      (connection.virtual === undefined || connection.virtual === true) &&
      connection.authType === "no_auth" &&
      isRecord(connection.profile) &&
      connection.profile.accountId === "hackernews:public" &&
      Array.isArray(connection.profile.grantedScopes) &&
      connection.profile.grantedScopes.length === 0 &&
      isRecord(data) &&
      Object.keys(data).length === 2 &&
      Array.isArray(data.story_ids) &&
      data.story_ids.length <= 500 &&
      data.count === data.story_ids.length &&
      data.story_ids.every(
        (id: unknown) => typeof id === "number" && Number.isSafeInteger(id) && id > 0,
      )
    )
      return Object.freeze(data.story_ids.slice(0, pilotLimits.listRows));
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
