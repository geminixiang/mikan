import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, onTestFinished } from "vitest";

async function fixture() {
  const { mountPersonalVault } = await import("../vault/personal-kernel.js");
  const { endpoint, adminToken, openConnectorFixture, ownerA } =
    await import("./fixtures/open-connector/dispatch.js");
  const { prepareOpenConnector } = await import("../vault/connector-binding/transport.js");
  const stateDir = mkdtempSync(join(tmpdir(), "mikan-kernel-"));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const oc = openConnectorFixture();
  let present = true;
  let request = 0;
  let now = 100_000;
  let seq = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const data = (body: object) => Response.json({ success: true, data: body });
    const expiresAt = new Date(700_000).toISOString();
    if (path === "/v1/connections/example/connect")
      return data({
        connectionRequestId: `req-${++request}`,
        status: "initiated",
        authorizationUrl: "https://example.com/authorize",
        expiresAt,
      });
    if (path.startsWith("/v1/connection-requests/"))
      return data({
        connectionRequestId: path.split("/").at(-1),
        status: "connected",
        appId: ownerA.id,
        service: "example",
        expiresAt,
      });
    if (path === `/v1/connections/by-id/${ownerA.id}`)
      return present
        ? data({ id: ownerA.id, alias: ownerA.alias, service: "example", status: "active" })
        : new Response(null, { status: 404 });
    return oc.fetch(input, init);
  };
  const config = { stateDir, endpoint, adminToken, fetch };
  const deployment = await prepareOpenConnector(config);
  const person = { platform: "slack", installation: "acme", user: "one" };
  const actual = {};
  const other = {};
  const work = {};
  const invocation = {};
  const effect = {};
  let live = true;
  let office = "dm-one";
  let kind = "direct";
  let origin = "own_message";
  let command = "enroll";
  let peer = "one";
  let matched = true;
  const readReceipt = (h: object) =>
    h === actual
      ? { person, office, peer, kind, origin, occurrence: String(seq), family: "example", command }
      : undefined;
  type Result = {
    labels: readonly string[];
    boundActions: readonly { invoke(effect: object): Promise<{ outcome: string }> }[];
  };
  let receive!: (handle: object) => Promise<string | undefined>;
  let atTask!: (actual: object) => Promise<Result>;
  const k = mountPersonalVault({
    ...config,
    deployment,
    clock: () => now,
    signingKey: Buffer.alloc(32, 7),
    catalog: [{ family: "example", service: "example", actions: [{ id: "example.read" }] }],
    installReceipt: (handler: typeof receive) => {
      receive = handler;
    },
    readReceipt,
    installInvocation: (handler: typeof atTask) => {
      atTask = handler;
    },
    invocationWork: (h: object) => (h === invocation ? work : undefined),
    registeredWork: (w: object) =>
      w === work && live ? { person, office: "dm-one", peer: "one" } : undefined,
    ownsTask: async (h: object, w: object) => h === invocation && w === work && matched,
    claimEffect: (e: object, w: object, action: string) =>
      e === effect && w === work && action === "example.read"
        ? { input: { projectId: "project-within-this-account" } }
        : undefined,
  });
  onTestFinished(() => k.close());
  return {
    oc,
    stateDir,
    effect,
    setReceipt: (changes: { office?: string; origin?: string; kind?: string; peer?: string }) => {
      office = changes.office ?? office;
      origin = changes.origin ?? origin;
      kind = changes.kind ?? kind;
      peer = changes.peer ?? peer;
    },
    enroll: async () => {
      seq++;
      command = "enroll";
      const link = await receive(actual);
      now += 2000;
      await k.poll();
      return link;
    },
    forget: async () => {
      seq++;
      command = "forget";
      await receive(actual);
    },
    select: () => atTask(invocation),
    foreign: () => atTask(other),
    fence: () => {
      live = false;
    },
    missing: () => {
      present = false;
    },
    sibling: () => {
      matched = false;
    },
  };
}

test("no grant or foreign hook selects no personal action", async () => {
  const f = await fixture();
  expect((await f.select()).labels).toEqual([]);
  await f.enroll();
  expect((await f.foreign()).labels).toEqual([]);
});
test.each([
  { kind: "channel" },
  { origin: "history" },
  { peer: "other" },
  { office: "different-dm" },
])("nonmatching receipt %o cannot authorize this work", async (changes) => {
  const f = await fixture();
  f.setReceipt(changes);
  await f.enroll();
  expect((await f.select()).labels).toEqual([]);
  expect(f.oc.dispatches).toEqual([]);
});
test("an enrolled action calls only the attested connection, never a retargeted alias", async () => {
  const f = await fixture();
  await f.enroll();
  const action = (await f.select()).boundActions[0]!;
  expect((await action.invoke(f.effect)).outcome).toBe("ok");
  f.oc.accounts.reverse();
  f.oc.accounts[0] = { ...f.oc.accounts[0]!, alias: "alice" };
  expect((await action.invoke(f.effect)).outcome).not.toBe("ok");
  expect(f.oc.dispatches).toEqual(["alice"]);
});
test("sibling task, revoked work and missing connection are denied", async () => {
  const f = await fixture();
  await f.enroll();
  const action = (await f.select()).boundActions[0]!;
  f.sibling();
  expect((await f.select()).labels).toEqual([]);
  f.fence();
  expect((await action.invoke(f.effect)).outcome).toBe("denied");
  expect(f.oc.dispatches).toEqual([]);
});
test("missing connector never substitutes a default", async () => {
  const f = await fixture();
  f.missing();
  await f.enroll();
  expect((await f.select()).labels).toEqual([]);
});
test.each(["forget", "rotate"] as const)(
  "%s invalidates an outstanding lease",
  async (operation) => {
    const f = await fixture();
    await f.enroll();
    const action = (await f.select()).boundActions[0]!;
    await (operation === "forget" ? f.forget() : f.enroll());
    expect((await action.invoke(f.effect)).outcome).toBe("denied");
    expect(f.oc.dispatches).toEqual([]);
  },
);
test.each(["tampered", "v1.legacy"])(
  "rejects %s marker even for a matching owner and DM",
  async (marker) => {
    const f = await fixture();
    await f.enroll();
    const db = new DatabaseSync(join(f.stateDir, "personal-vault.sqlite"));
    try {
      db.prepare("UPDATE families SET marker=?").run(marker);
    } finally {
      db.close();
    }
    expect((await f.select()).labels).toEqual([]);
  },
);
