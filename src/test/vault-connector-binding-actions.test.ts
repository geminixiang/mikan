import { expect, test, vi } from "vitest";
import { createOpenConnectorSelection } from "../vault/connector-binding.js";
import {
  adminToken,
  endpoint,
  openConnectorFixture,
  ownerA,
} from "./fixtures/open-connector/dispatch.js";

function admittedWork() {
  const oc = openConnectorFixture();
  const fetch = vi.fn(oc.fetch);
  const work = Object.freeze({});
  const effect = Object.freeze({});
  let version = "1";
  let claimed = false;
  const binding = createOpenConnectorSelection({
    endpoint,
    adminToken,
    fetch,
    work,
    currentGrant: () =>
      version
        ? {
            version,
            connectionIds: [ownerA.id],
            actions: [{ id: "example.read", connectionName: ownerA.alias }],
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
    forget: () => {
      version = "";
    },
  };
}

test("select and invoke require the exact work and one matching Run effect", async () => {
  const { binding, work, effect, fetch, oc } = admittedWork();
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

test("a cached invoker denies forgotten work and exposes no provider error body", async () => {
  const { binding, work, effect, oc, forget } = admittedWork();
  const {
    boundActions: [read],
  } = await binding.port.select(work);
  forget();
  expect(await read!.invoke(effect)).toEqual({
    outcome: "denied",
    text: "OpenConnector work is no longer authorized",
  });
  expect(oc.dispatches).toEqual([]);
});

test("a transport failure after submission reports unknown without retry or exposing secrets", async () => {
  const { binding, work, effect, fetch } = admittedWork();
  const {
    boundActions: [read],
  } = await binding.port.select(work);
  const response = new Response(`Authorization: Bearer ${adminToken}`, { status: 502 });
  fetch.mockResolvedValueOnce(response);
  expect(await read!.invoke(effect)).toEqual({
    outcome: "unknown",
    text: "OpenConnector did not confirm the action outcome",
  });
  expect(fetch.mock.calls.filter(([url]) => String(url) === endpoint)).toHaveLength(1);
  await binding.revoke();
});
