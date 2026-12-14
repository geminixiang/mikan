import { expect, test } from "vitest";
import { prepareOpenConnector } from "../vault/connector-binding/transport.js";
import {
  adminToken,
  fixtureJournalFiles,
  openConnectorFixture,
} from "./fixtures/open-connector/dispatch.js";

const endpoint = "http://127.0.0.1:48701/mcp";

test("starting without outstanding work does not inventory tenant connections or runtime tokens", async () => {
  const oc = openConnectorFixture();
  const scans: string[] = [];
  await prepareOpenConnector({
    issuerIdentity: "fixture",
    endpoint,
    adminToken,
    journalFiles: fixtureJournalFiles(),
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (["/v1/connections", "/api/connections", "/api/runtime-tokens"].includes(path))
        scans.push(path);
      return oc.fetch(input, init);
    },
  });
  expect(scans).toEqual([]);
  expect(oc.dispatches).toEqual([]);
});

test("startup still rejects an unauthenticated MCP endpoint", async () => {
  const oc = openConnectorFixture(false);
  await expect(
    prepareOpenConnector({
      issuerIdentity: "fixture",
      endpoint,
      adminToken,
      journalFiles: fixtureJournalFiles(),
      fetch: oc.fetch,
    }),
  ).rejects.toThrow(/authentication/i);
});
