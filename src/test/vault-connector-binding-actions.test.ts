import { expect, test, vi } from "vitest";
import { createOpenConnectorSelection } from "../vault/connector-binding.js";
import { prepareOpenConnector } from "../vault/connector-binding/transport.js";
import {
  adminToken,
  endpoint,
  fixtureJournalFiles,
  openConnectorFixture,
  ownerA,
} from "./fixtures/open-connector/dispatch.js";

async function admittedWork() {
  const oc = openConnectorFixture();
  const fetch = vi.fn(oc.fetch);
  const deployment = await prepareOpenConnector({
    endpoint,
    adminToken,
    fetch,
    issuerIdentity: "test-issuer",
    journalFiles: fixtureJournalFiles(),
  });
  fetch.mockClear();
  const work = Object.freeze({});
  const effect = Object.freeze({});
  let version = "1";
  let claimed = false;
  const binding = createOpenConnectorSelection({
    deployment,
    work,
    currentGrant: () =>
      version
        ? {
            version,
            ownerScope: "p2:" + "a".repeat(64),
            connectionIds: [ownerA.id],
            actions: [
              { id: "example.read", connectionId: ownerA.id, connectionName: ownerA.alias },
            ],
          }
        : undefined,
    claimEffect: (candidate, actionId, grantVersion) => {
      if (claimed || candidate !== effect || actionId !== "example.read" || grantVersion !== "1")
        return undefined;
      claimed = true;
      return { input: {} };
    },
  });
  return {
    oc,
    fetch,
    work,
    effect,
    binding,
    expireReceipt: () => {
      claimed = true;
    },
    forget: () => {
      version = "";
    },
  };
}

test("select and invoke require the exact work and one matching Run effect", async () => {
  const { binding, work, effect, fetch, oc } = await admittedWork();
  expect(await binding.port.select({ ...work })).toEqual({ labels: [], boundActions: [] });
  expect(fetch).not.toHaveBeenCalled();
  const {
    boundActions: [read],
  } = await binding.port.select(work);
  expect(read?.label).toBe("example.read");
  expect((await read!.invoke({ ...effect })).outcome).toBe("denied");
  expect((await read!.invoke(effect)).outcome).toBe("ok");
  expect((await read!.invoke(effect)).outcome).toBe("denied");
  expect(oc.dispatches).toEqual(["alice"]);
  await binding.revoke();
  expect(await binding.port.select(work)).toEqual({ labels: [], boundActions: [] });
});

test("the durable receipt must still be claimable after the asynchronous issuer fence", async () => {
  const { binding, work, effect, fetch, oc, expireReceipt } = await admittedWork();
  const {
    boundActions: [read],
  } = await binding.port.select(work);
  fetch.mockImplementationOnce(async (url, init) => {
    expireReceipt();
    return oc.fetch(url, init);
  });
  expect((await read!.invoke(effect)).outcome).toBe("denied");
  expect(oc.dispatches).toEqual([]);
  await binding.revoke();
});

test("a cached invoker denies forgotten work and exposes no provider error body", async () => {
  const { binding, work, effect, oc, forget } = await admittedWork();
  const {
    boundActions: [read],
  } = await binding.port.select(work);
  forget();
  expect(await read!.invoke(effect)).toEqual({
    outcome: "denied",
    reason: "stale",
    text: "OpenConnector work is no longer authorized",
  });
  expect(oc.dispatches).toEqual([]);
});

test("a transport failure after submission reports unknown without retry or exposing secrets", async () => {
  const { binding, work, effect, fetch, oc } = await admittedWork();
  const {
    boundActions: [read],
  } = await binding.port.select(work);
  fetch.mockClear();
  const response = new Response(`Authorization: Bearer ${adminToken}`, { status: 502 });
  oc.replies.push(response);
  expect(await read!.invoke(effect)).toEqual({
    outcome: "unknown",
    text: "OpenConnector did not confirm the action outcome",
  });
  expect(fetch.mock.calls.filter(([url]) => String(url) === endpoint)).toHaveLength(1);
  await binding.revoke();
});
