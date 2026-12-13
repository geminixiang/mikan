import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../unknown-values.js";

export const topStories = "hackernews.get_top_stories";
const siblings = [
  "get_ask_stories",
  "get_best_stories",
  "get_item",
  "get_item_with_id",
  "get_job_stories",
  "get_latest_posts",
  "get_max_item_id",
  "get_new_stories",
  "get_show_stories",
  "get_updates",
  "get_user",
  "get_user_by_username",
  "search_posts",
];

export function publicReadPolicy(issuerIdentity: string) {
  if (!issuerIdentity.trim()) throw Error("Missing attested issuer identity");
  return {
    scope: "pub2:" + createHash("sha256").update(issuerIdentity).digest("hex"),
    allowConnect: false,
    allowedActions: [topStories],
    blockedActions: siblings.map((name) => "hackernews." + name),
    allowedConnections: ["hackernews:default"],
    allowedProxies: [],
    allowedTriggers: [],
  };
}

export function verifyPublicReadPolicy(issuerIdentity: string, record: unknown) {
  if (!isRecord(record)) return false;
  return Object.entries(publicReadPolicy(issuerIdentity)).every(([key, value]) =>
    key === "allowConnect" && record[key] === undefined
      ? true
      : isDeepStrictEqual(record[key], value),
  );
}
