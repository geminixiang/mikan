import { expect, test } from "vitest";
import { publicReadPolicy, verifyPublicReadPolicy } from "../vault/public-read-policy.js";

const identity = JSON.stringify(["oc-issuer-v1", "https://issuer.example.com", "fixture-store"]);

test("the public mint authorizes only the reviewed read in a separate per-issuer scope", () => {
  const request = publicReadPolicy(identity);
  expect(request.scope).toMatch(/^pub2:[a-f0-9]{64}$/);
  expect(publicReadPolicy(identity).scope).toBe(request.scope);
  expect(publicReadPolicy(identity + "-replacement").scope).not.toBe(request.scope);
  expect(request).toMatchObject({
    allowedActions: ["hackernews.get_top_stories"],
    allowedConnections: ["hackernews:default"],
    allowedProxies: [],
    allowedTriggers: [],
    allowConnect: false,
  });
  expect(new Set(request.blockedActions).size).toBe(13);
  expect(request.blockedActions).not.toContain("hackernews.get_top_stories");
  expect(verifyPublicReadPolicy(identity, { ...request, allowConnect: undefined })).toBe(true);
});

test.each([
  { allowedActions: [] },
  { allowedActions: ["hackernews.*"] },
  { blockedActions: [] },
  { blockedActions: ["*"] },
  { allowedConnections: [] },
  { allowedProxies: ["*"] },
  { allowedTriggers: ["*"] },
  { allowConnect: true },
  { scope: "p2:" + "a".repeat(64) },
])("refuses a returned token record whose effective policy differs: %j", (changed) => {
  expect(verifyPublicReadPolicy(identity, { ...publicReadPolicy(identity), ...changed })).toBe(
    false,
  );
});
