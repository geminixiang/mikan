import { AsyncLocalStorage } from "node:async_hooks";
import { runTestTool } from "./tool-api.js";
import { issueTestLink } from "./fixtures/host-links.js";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, onTestFinished, vi } from "vitest";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import {
  createModels,
  fauxProvider,
  fauxToolCall,
  fauxAssistantMessage,
  fauxText,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  admittedOwnerWork,
  personalActionKernel,
  privateReceiptSelections,
} from "../runtime/live-receipts.js";
import { openInstallationSigningKey } from "../vault/signing-key.js";
import { privateReceiptFixture } from "./fixtures/vault-private-receipt.js";
import { SessionStore, personalToolInvocations } from "../sessions/session-store.js";

import { enrollmentNoticeDelivery } from "../runtime/reply-outbox.js";
import { createWorkspace } from "./workspace-fixture.js";
interface TaskSelection {
  labels: readonly string[];
  boundActions: readonly {
    invoke(effect: object): Promise<{ outcome: string }>;
  }[];
}
interface EngineFixture {
  realEffects?: boolean;
  hooks: Parameters<typeof personalActionKernel>[1];
  claims: object[];
}
interface FixtureAccount {
  id: string;
  alias: string;
  scope: string;
  providerAccountId: string;
  service: string;
  status: string;
  authType: string;
}
async function fixture(
  detailAt?: number,
  issuerExpiry = 700_000,
  engine?: EngineFixture,
  at?: { stateDir: string; signingKey: Uint8Array; accounts?: Map<string, FixtureAccount> },
  family = "sentry",
  question?: string,
) {
  const { mountPersonalVault } = await import("../vault/personal-kernel.js");
  const { endpoint, adminToken, openConnectorFixture, ownerA, ownerB, fixtureJournalFiles } =
    await import("./fixtures/open-connector/dispatch.js");
  const stateDir = at?.stateDir ?? mkdtempSync(join(realpathSync(tmpdir()), "mikan-kernel-"));
  if (!at) onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const oc = openConnectorFixture();
  function barrier() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { resolve, promise };
  }
  const submitted = barrier();
  const release = barrier();
  const retirements: string[] = [];
  const nonTokenDeletes: string[] = [];
  let hold = false,
    holdSelection = false,
    holdMint = false,
    holdMetadata = false,
    metadataReads = 0;
  const invoked = barrier(),
    releaseMetadata = barrier();
  let driftSelfSchema = false;
  const writes: string[] = [];
  let loseAck = false;
  let present = true;
  let request = 0,
    failTokenDelete = false,
    loseMintReply = false;
  const accounts = at?.accounts ?? new Map<string, FixtureAccount>();
  oc.settings.apps = (scope) => [...accounts.values()].filter((a) => a.scope === scope);
  let lostDelete: "before" | "after" | undefined;
  let appId = ownerA.id;
  const initialFamily = family;
  let now = 100_000;
  let seq = at ? 1000 : 0;
  let issuerRequests = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    issuerRequests++;
    const path = new URL(String(input)).pathname;
    if (init?.method === "DELETE" && !path.startsWith("/api/runtime-tokens/"))
      nonTokenDeletes.push(path);
    if (holdSelection && ["/v1/connections", "/v1/apps"].includes(path) && init?.method === "GET") {
      submitted.resolve();
      await Promise.race([
        release.promise,
        new Promise((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(Error("cancelled")), { once: true }),
        ),
      ]);
    }
    if (failTokenDelete && init?.method === "DELETE" && path.startsWith("/api/runtime-tokens/")) {
      failTokenDelete = false;
      return new Response(null, { status: 503 });
    }
    const data = (body: object) => Response.json({ success: true, data: body });
    const expiresAt = new Date(issuerExpiry).toISOString();
    if (path === "/v1/connections") return data([...accounts.values()]);
    if (path === `/api/connections/${family}` && init?.method === "DELETE") {
      if (lostDelete === "before") throw Error("offline");
      const alias = JSON.parse(String(init.body)).connectionName;
      retirements.push(alias);
      for (const r of accounts.values())
        if (r.service === family && r.alias === alias) accounts.delete(r.id);
      if (lostDelete === "after") throw Error("lost reply");
      return Response.json({ configured: false });
    }
    if (path === `/v1/connections/${family}/connect`) {
      const prefix = family === initialFamily ? "" : family + "-";
      const target = oc.accounts.find(
        (a) => a.id === prefix + (person.user === "two" ? ownerB.id : ownerA.id),
      )!;
      appId = target.id;
      if (present)
        accounts.set(appId, {
          id: appId,
          alias: target.alias,
          scope: JSON.parse(String(init?.body)).scope,
          providerAccountId:
            family === "github" ? target.principal : target.principal + "@example.com",
          service: family,
          status: "active",
          authType: "oauth2",
        });
      return data({
        connectionRequestId: `req-${at ? "reopened-" : ""}${++request}`,
        status: "initiated",
        authorizationUrl: "https://example.com/authorize",
        expiresAt,
      });
    }
    if (path.startsWith("/v1/connection-requests/"))
      return data({
        connectionRequestId: path.split("/").at(-1),
        status: "connected",
        appId,
        service: family,
        expiresAt,
      });
    if (path.startsWith("/v1/connections/by-id/")) {
      if (detailAt !== undefined) now = detailAt;
      const r = accounts.get(path.split("/").at(-1)!);
      return r ? data(r) : new Response(null, { status: 404 });
    }
    const before = oc.dispatches.length;
    const reply = await oc.fetch(input, init);
    if (driftSelfSchema && path === "/v1/actions/github.get_current_user") {
      const wire = (await reply.text()).replace('"type":"integer"', '"type":"string"');
      return new Response(wire, { headers: reply.headers });
    }
    if (loseMintReply && path === "/api/runtime-tokens" && init?.method === "POST") {
      loseMintReply = false;
      throw Error("lost issuer acknowledgement");
    }
    if (holdMint && path === "/api/runtime-tokens" && init?.method === "POST") {
      submitted.resolve();
      await release.promise;
    }
    if (holdMetadata && path.includes("/v1/actions/") && ++metadataReads === 2) {
      invoked.resolve();
      await releaseMetadata.promise;
    }
    if (loseAck && oc.dispatches.length > before) {
      writes.push("synthetic write");
      throw new Error("lost ACK /private/provider");
    }
    if (hold && path === "/mcp" && oc.dispatches.length > before) {
      submitted.resolve();
      await release.promise;
    }
    return reply;
  };
  const config = {
    stateDir,
    endpoint,
    adminToken,
    fetch,
    journalFiles: fixtureJournalFiles(stateDir),
    publicJournalFiles: fixtureJournalFiles(stateDir),
  };
  const receipt = await privateReceiptFixture(
    at ? mkdtempSync(join(stateDir, "receipt-")) : stateDir,
    question,
  );
  const person = { platform: "slack", installation: "acme", user: "one" };
  const actual = {};
  const work = receipt.actual;
  const invocation = {};
  const effect = {};
  const pins = new WeakMap<object, string>();
  const claimed: object[] = [];
  function pin(receiptEffect: object, action: object) {
    const generation = Reflect.get(action, "grantGeneration");
    if (typeof generation === "string" && !pins.has(receiptEffect))
      pins.set(receiptEffect, generation);
  }
  if (!engine) work.attachEngine("fixture-instance", 1);
  let office = "dm-one";
  let kind = "direct";
  let origin = "own_message";
  let command = "enroll";
  let confirmation: string | undefined;
  const notices: string[] = [];
  let peer = "one";
  let matched = true;
  const readReceipt = (h: object) =>
    h === actual
      ? {
          thread: null,
          person,
          office,
          peer,
          kind,
          origin,
          occurrence: String(seq),
          family,
          confirmation,
          command,
        }
      : undefined;
  const native = receipt.enrollment;
  const commandAdmitted = barrier();
  interface Result {
    labels: readonly string[];
    boundActions: readonly { invoke(effect: object): Promise<{ outcome: string }> }[];
  }
  let receive!: (handle: object) => Promise<string | undefined>;
  const port = privateReceiptSelections<Result>(
    receipt.journal,
    engine?.hooks ?? {
      onInvocationEnd: () => {},
      currentOccurrence: () => invocation,
      proof: async () =>
        matched
          ? {
              occurrence: invocation,
              workId: work.workId,
              instance: "fixture-instance",
              conversation: 1,
            }
          : undefined,
    },
  );
  const kernel = engine?.realEffects
    ? personalActionKernel(receipt.journal, engine.hooks)
    : undefined;
  let ownerAdmission = (candidate: object) => admittedOwnerWork(receipt.journal, candidate);
  const k = await mountPersonalVault({
    ownerAdmission: (candidate) => ownerAdmission?.(candidate),
    issuerIdentity: "fixture-issuer",
    computerAdmission: (projection) =>
      projection === actual ? { person, office, verify: async () => matched } : undefined,
    issueLinkToken: issueTestLink,
    ...config,
    connectNotices: enrollmentNoticeDelivery([
      {
        platform: "slack",
        installation: "acme",
        locate: async (dm) => ({
          peer: dm.slice(3),
          reply: async (text) => {
            notices.push(text);
            confirmation = text.match(/confirm (?:sentry|github) ([0-9a-f-]{36})/)?.[1];
          },
        }),
      },
    ]),
    pageOrigin: "https://mikan.example.com",
    installPrivateSelection: kernel?.installPrivateSelection ?? port.installPrivateSelection,
    clock: () => now,
    signingKey: at?.signingKey ?? Buffer.alloc(32, 7),

    installReceipt: (handler: typeof receive) => {
      receive = handler;
      native.installReceipt((handle) => {
        const reply = handler(handle);
        commandAdmitted.resolve();
        return reply;
      });
    },
    readReceipt: (handle) => native.readReceipt(handle) ?? readReceipt(handle),
    readEffectGeneration: kernel?.readEffectGeneration ?? ((e: object) => pins.get(e)),
    claimEffect:
      (kernel
        ? (...args: Parameters<typeof kernel.claimEffect>) => {
            claimed.push(args[0]);
            return kernel.claimEffect(...args);
          }
        : undefined) ??
      ((e: object, w: object, action: string) => {
        claimed.push(e);
        if (engine) {
          engine.claims.push(e);
          return undefined;
        }
        return e === effect && w === work && action === "sentry.list_organization_integrations"
          ? { input: { organizationIdOrSlug: "acme" } }
          : undefined;
      }),
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await k.close();
  };
  onTestFinished(close);
  return {
    close,
    openMcp: (candidate: object = work) => k.openOwnerMcp(candidate),
    anotherOwner: () => receipt.another("two"),
    async registeredJob() {
      const job = await receipt.registered("job");
      ownerAdmission = personalActionKernel(job.journal, personalToolInvocations()).ownerAdmission;
      return job.actual;
    },
    useFamily(next: string) {
      family = next;
      if (next !== initialFamily && !oc.accounts.some((c) => c.id === next + "-" + ownerA.id))
        oc.accounts.push({
          ...ownerA,
          id: next + "-" + ownerA.id,
          alias: next + "-" + ownerA.alias,
        });
    },
    overlapAliases() {
      oc.settings.scopeOf = (id) => accounts.get(id)?.scope;
      for (const [i, account] of oc.accounts.entries())
        oc.accounts[i] = { ...account, alias: "shared" };
    },
    computer: () => k.githubOwnerFor(actual),
    tools: () => kernel?.tools(work) ?? [],
    dueFires: receipt.journal.acceptDueFires,
    postedButtons: receipt.postedButtons,
    messages: receipt.messages,
    loseAck: () => {
      loseAck = true;
    },
    writes,
    oc,
    retirements,
    nonTokenDeletes,
    commandAdmitted: commandAdmitted.promise,
    accounts,
    rejectRevoke: () => {
      failTokenDelete = true;
    },
    driftSelfSchema: () => {
      driftSelfSchema = true;
    },
    loseMintReply: () => {
      loseMintReply = true;
    },
    starts: () => request,
    issuerRequests: () => issuerRequests,
    loseDelete: (when: "before" | "after") => {
      lostDelete = when;
    },
    asOwner: (user: string) => {
      person.user = user;
      peer = user;
      office = "dm-" + user;
    },
    tokenIds: async () => {
      const inventory = await (
        await oc.fetch(new URL("/api/runtime-tokens", endpoint), {
          headers: { Authorization: "Bearer " + adminToken },
        })
      ).json();
      if (!Array.isArray(inventory)) throw Error("Invalid issuer inventory");
      return inventory.map((t) => String(t.id));
    },
    reopenIssuer: async () =>
      (await import("../vault/connector-binding/transport.js")).prepareOpenConnector({
        ...config,
        issuerIdentity: "fixture-issuer",
        ownsStoredConnection: () => true,
      }),
    holdMint: (metadata: boolean) => {
      holdMint = true;
      holdMetadata = metadata;
      return {
        entered: submitted.promise,
        release: release.resolve,
        invoked: invoked.promise,
        finish: releaseMetadata.resolve,
      };
    },
    holdSelection: () => {
      holdSelection = true;
      return { entered: submitted.promise, release: release.resolve };
    },
    holdReply: () => {
      hold = true;
      return { submitted: submitted.promise, release: () => release.resolve() };
    },
    stateDir,
    effect,
    pin,
    claimed,
    setReceipt: (changes: { office?: string; origin?: string; kind?: string; peer?: string }) => {
      office = changes.office ?? office;
      origin = changes.origin ?? origin;
      kind = changes.kind ?? kind;
      peer = changes.peer ?? peer;
    },
    enroll: async (confirm = true) => {
      seq++;
      command = "enroll";
      const link = await receive(actual);
      if (link?.startsWith("https://"))
        await k.handlePage(
          new Request(link, {
            method: "POST",
            headers: {
              origin: "https://mikan.example.com",
              "content-type": "application/x-www-form-urlencoded",
            },
            body: "",
          }),
        );
      now += 2000;
      await k.poll();
      if (confirm && confirmation) {
        seq++;
        command = "confirm";
        await receive(actual);
        confirmation = undefined;
      }
      return link;
    },
    notices,
    advance: (ms: number) => {
      now += ms;
    },
    confirm: async (nonce?: string) => {
      if (nonce) confirmation = nonce;
      seq++;
      command = "confirm";
      return receive(actual);
    },
    nativeForget: () => receipt.loginSlash(person.user, `forget ${family}`),
    forget: async () => {
      seq++;
      command = "forget";
      return receive(actual);
    },
    work,
    select: () => port.select(work),
    foreign: () => port.select({ ...work }),
    selectOther: async () => {
      const other = await receipt.another();
      other.attachEngine("fixture-instance", 1);
      return port.select(other);
    },
    fence: work.retire,
    closeWork: receipt.close,
    restart: receipt.restart,
    missing: () => {
      present = false;
      accounts.delete(appId);
    },
    sibling: () => {
      matched = false;
    },
  };
}

test.each([
  [700_000, 900_000],
  [200_000, 200_000],
])(
  "rejects commit at %d after a timely poll (issuer expiry %d)",
  async (detailAt, issuerExpiry) => {
    const f = await fixture(detailAt, issuerExpiry);
    await f.enroll();
    expect((await f.select()).labels).toEqual([]);
  },
);

test("owner MCP resolves an overlapping alias independently inside each enrolled scope", async () => {
  const f = await fixture(undefined, undefined, {
    realEffects: true,
    hooks: personalToolInvocations(),
    claims: [],
  });
  expect(await f.openMcp()).toBeUndefined();
  f.overlapAliases();
  await f.enroll();
  f.asOwner("two");
  f.setReceipt({ office: "DM-two" });
  await f.enroll();
  const a = await f.openMcp(),
    b = await f.openMcp(await f.anotherOwner());
  if (!a || !b) throw Error("Both confirmed owners must receive a client");
  const call = (h: typeof a, alias: string, scope?: string) =>
    h.post(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "execute_action",
          arguments: { actionId: "example.write", connectionName: alias, scope, input: { scope } },
        },
      }),
    );
  const foreign = f.accounts.get("account-b")!.scope;
  await call(a, "shared", foreign);
  await call(b, "shared");
  await call(a, "account-b", foreign);
  await call(b, "account-a");
  expect(f.oc.dispatches).toEqual(["alice", "bob"]);
  expect(await f.nativeForget()).toMatch(
    /Mikan can no longer use sentry for you.*connection still exists.*team.s OpenConnector.*operator.*remove it/i,
  );
  expect(f.accounts.size).toBe(2);
  await expect(call(b, "shared")).rejects.toThrow();
  expect(f.nonTokenDeletes).toEqual([]);
  await call(a, "shared");
  expect(f.oc.dispatches).toEqual(["alice", "bob", "alice"]);
  await f.close();
  const next = await fixture(undefined, undefined, undefined, {
    stateDir: f.stateDir,
    signingKey: Buffer.alloc(32, 7),
    accounts: f.accounts,
  });
  next.overlapAliases();
  const reopened = await next.openMcp();
  expect(reopened).toBeDefined();
  await call(reopened!, "shared");
  expect(next.oc.dispatches).toEqual(["alice"]);
  expect(await next.openMcp(await next.anotherOwner())).toBeUndefined();
  expect(next.retirements).toEqual([]);
});

test("forget of an issuer-managed service does not claim it was absent or delete remotely", async () => {
  const f = await fixture();
  await f.enroll();
  const other = {
    ...f.accounts.get("account-a")!,
    id: "external",
    service: "company_fixture",
    alias: "external",
  };
  f.accounts.set(other.id, other);
  f.useFamily(other.service);
  expect(await f.forget()).toMatch(/could not be confirmed/i);
  expect(f.retirements).toEqual([]);
  expect(f.accounts.get(other.id)).toEqual(other);
});
test("opening a confirmed owner's MCP does not read another owner's broken consent", async () => {
  const f = await fixture();
  await f.enroll();
  const db = new DatabaseSync(join(f.stateDir, "personal-vault.sqlite"));
  try {
    db.prepare("INSERT INTO consents VALUES(?,?,?,?,?)").run(
      "other",
      JSON.stringify(["slack", "acme", "two", "dm-two"]),
      "github",
      "broken",
      "broken",
    );
  } finally {
    db.close();
  }
  expect(await f.openMcp()).toBeDefined();
});
test("owner MCP is journaled for the original work and forget retires an already open client", async () => {
  const f = await fixture(undefined, undefined, {
    realEffects: true,
    hooks: personalToolInvocations(),
    claims: [],
  });
  await f.enroll();
  f.useFamily("github");
  await f.enroll();
  f.useFamily("sentry");
  expect(await f.openMcp({ ...f.work })).toBeUndefined();
  const handle = await f.openMcp();
  expect(handle).toBeDefined();
  expect(await f.tokenIds()).toHaveLength(1);
  expect(f.accounts.size).toBe(2);
  await f.forget();
  expect(await f.tokenIds()).toEqual([]);
  expect([...f.accounts.values()].map((c) => c.service)).toEqual(["sentry", "github"]);
  const fresh = await f.openMcp();
  expect(fresh).toBeDefined();
  await fresh!.revoke();
  await expect(
    handle!.post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })),
  ).rejects.toThrow();
});

test.each(["inspection", "late mint"] as const)(
  "native unlink waits for owner MCP %s and drains every bearer before replying",
  async (phase) => {
    const f = await fixture(undefined, undefined, {
      realEffects: true,
      hooks: personalToolInvocations(),
      claims: [],
    });
    f.setReceipt({ office: "DM-one" });
    await f.enroll();
    const live = await f.openMcp();
    expect(live).toBeDefined();
    const hold = phase === "inspection" ? f.holdSelection() : f.holdMint(false);
    const pending = f.openMcp();
    await hold.entered;
    const forget = f.nativeForget();
    // Wait until the command has fenced the live client before releasing the issuer response.
    try {
      await f.commandAdmitted;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.messages).toEqual([]);
    } finally {
      hold.release();
    }
    const [retired, late] = await Promise.all([forget, pending]);
    expect(retired).toContain("can no longer use");
    expect(late).toBeUndefined();
    expect(await f.tokenIds()).toEqual([]);
    expect(f.nonTokenDeletes).toEqual([]);
  },
);

test("an admitted job and fresh work after restart can use only the sibling until explicit enrollment", async () => {
  const engine = { realEffects: true, hooks: personalToolInvocations(), claims: [] };
  const f = await fixture(undefined, undefined, engine);
  f.setReceipt({ office: "DM-one" });
  await f.enroll();
  f.useFamily("github");
  await f.enroll();
  f.useFamily("sentry");
  const job = await f.registeredJob();
  const stale = await f.openMcp(job);
  expect(stale).toBeDefined();
  const call = (alias: string) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "execute_action",
        arguments: { actionId: "example.write", connectionName: alias, input: {} },
      },
    });
  await stale!.post(call("alice"));
  expect(await f.nativeForget()).toContain("can no longer use");
  await expect(stale!.post(call("alice"))).rejects.toThrow();
  const fresh = await f.openMcp(job);
  await fresh!.post(call("alice"));
  expect(f.oc.dispatches).toEqual(["alice"]);
  await fresh!.post(call("github-alice"));
  expect(f.oc.dispatches).toHaveLength(2);
  await f.close();
  const next = await fixture(undefined, undefined, engine, {
    stateDir: f.stateDir,
    signingKey: Buffer.alloc(32, 7),
    accounts: f.accounts,
  });
  next.useFamily("github");
  const restarted = await next.openMcp();
  await restarted!.post(call("alice"));
  expect(next.oc.dispatches).toEqual([]);
  await restarted!.post(call("github-alice"));
  expect(next.oc.dispatches).toHaveLength(1);
  next.useFamily("sentry");
  next.setReceipt({ office: "DM-one" });
  expect(await next.enroll()).toMatch(/^https:/);
  expect(next.notices.at(-1)).toMatch(/Connected to sentry/);
  await (await next.openMcp())!.post(call("alice"));
  expect(next.oc.dispatches).toHaveLength(2);
  expect([...f.nonTokenDeletes, ...next.nonTokenDeletes]).toEqual([]);
});

test("native unlink does not report success when token revocation fails", async () => {
  const f = await fixture(undefined, undefined, {
    realEffects: true,
    hooks: personalToolInvocations(),
    claims: [],
  });
  f.setReceipt({ office: "DM-one" });
  await f.enroll();
  expect(await f.openMcp()).toBeDefined();
  f.rejectRevoke();
  expect(await f.nativeForget()).toMatch(/could not be confirmed.*operator/i);
  expect(await f.tokenIds()).toHaveLength(1);
  expect(f.nonTokenDeletes).toEqual([]);
  await expect(f.closeWork()).rejects.toThrow(/revocation/);
  await f.reopenIssuer();
  expect(await f.tokenIds()).toEqual([]);
});

test.each(["failed call", "retired work", "restart"] as const)(
  "owner MCP %s invalidates the outstanding token",
  async (mode) => {
    const f = await fixture(undefined, undefined, {
      realEffects: true,
      hooks: personalToolInvocations(),
      claims: [],
    });
    await f.enroll();
    const lease = await f.openMcp();
    if (!lease) throw Error("Missing positive control");
    if (mode === "failed call") {
      f.oc.replies.push(new Response(null, { status: 502 }));
      await expect(
        lease.post(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "execute_action", arguments: {} },
          }),
        ),
      ).rejects.toThrow();
    } else if (mode === "restart") await f.reopenIssuer();
    else f.fence();
    await vi.waitFor(async () => expect(await f.tokenIds()).toEqual([]));
    await expect(
      lease.post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })),
    ).rejects.toThrow();
  },
);

test("a retained action checks the executing task before claiming even an inert effect", async () => {
  const claims: object[] = [];
  const own = { source: "owner tool" },
    foreign = { source: "other tool" };
  let ownerConversation: ToolExecutionApi["conversationId"] | undefined;
  const hooks = personalToolInvocations();
  const f = await fixture(undefined, undefined, { hooks, claims });
  await f.enroll();
  let ready!: () => void, finish!: () => void;
  const issued = new Promise<void>((r) => {
    ready = r;
  });
  const release = new Promise<void>((r) => {
    finish = r;
  });
  let retained: TaskSelection["boundActions"][number] | undefined;
  const ids: ToolExecutionApi["taskId"][] = [];
  const tool = hooks.wrap(
    defineTool({
      name: "probe",
      description: "Observe task attribution without dispatch",
      parameters: Type.Object({}),
      async execute(_args, api) {
        ids.push(api.taskId);
        if (api.conversationId === ownerConversation) {
          const selection = await f.select();
          retained = selection.boundActions[0];
          if (retained) {
            f.pin(own, retained);
            f.pin(foreign, retained);
          }
          ready();
          await release;
          await retained?.invoke(own);
        } else {
          await retained?.invoke(foreign);
        }
        return { output: [] };
      },
    }),
  );
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const call = () => fauxAssistantMessage([fauxToolCall("probe", {})], { stopReason: "toolUse" });
  const done = () => fauxAssistantMessage([fauxText("done")]);
  faux.setResponses([call(), call(), done(), done()]);
  const office = createWorkspace({
    root: join(f.stateDir, "workspace"),
    stateDir: join(f.stateDir, "host"),
  }).office({ platform: "slack", conversationId: "dm-one" });
  const aStore = await SessionStore.open(office, "dm-one");
  const bStore = await SessionStore.open(office, "dm-one:200");
  try {
    const firstBinding = await aStore.bindHarness({ models });
    const secondBinding = await bStore.bindHarness({ models });
    const a = firstBinding.conversation,
      b = secondBinding.conversation;
    ownerConversation = a.id;
    const extension = defineExtension({ name: "probe", tools: [tool] });
    firstBinding.registry.install(extension);
    const agent = {
      model: { provider: "faux", modelId: "faux-1" },
      extensions: [extension],
      tools: [tool],
    };
    await a.configure(agent, context);
    await b.configure(agent, context);
    expect(f.work.attachEngine(aStore.getSessionId(), a.id)).toBe(true);
    const first = await a.submit(
      { type: "input", requestId: f.work.workId, content: "probe" },
      context,
    );
    await issued;
    expect(retained).toBeDefined();
    const second = await b.submit(
      { type: "input", requestId: "registered-b", content: "probe" },
      context,
    );
    await second.wait(context);
    finish();
    await first.wait(context);
    expect(new Set(ids).size).toBe(2);
    expect(f.oc.dispatches).toEqual([]);
    expect(claims).toEqual([own]);
  } finally {
    finish();
    await bStore.close();
    await aStore.close();
  }
});

test("only the matching engine submission reaches OC through the pinned action receipt", async () => {
  const f = await fixture(undefined, undefined, {
    realEffects: true,
    hooks: personalToolInvocations(),
    claims: [],
  });
  await f.enroll();
  const office = createWorkspace({
    root: join(f.stateDir, "workspace"),
    stateDir: join(f.stateDir, "host"),
  }).office({ platform: "slack", conversationId: "dm-one" });
  const store = await SessionStore.open(office, "dm-one");
  try {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const { registry, conversation } = await store.bindHarness({ models });
    const tool = f
      .tools()
      .find((t) => t.name === "personal_sentry_list_organization_integrations")!;
    const button = f.tools().find((t) => t.name === "owner_button")!;
    const scheduled = f.tools().find((t) => t.name === "schedule_once")!;
    const tools = [tool, button, scheduled];
    const extension = defineExtension({ name: "personal-test", tools });
    registry.install(extension);
    await conversation.configure(
      { model: { provider: "faux", modelId: "faux-1" }, extensions: [extension], tools },
      context,
    );
    expect(f.work.attachEngine(store.getSessionId(), conversation.id)).toBe(true);
    for (const [requestId, count] of [
      ["wrong", 0],
      [f.work.workId, 1],
    ] as const) {
      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall(button.name, { text: "Confirm", actionId: "approve" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [fauxToolCall(scheduled.name, { text: "Check inventory", at: "2000-01-01T00:00:00Z" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxToolCall(tool.name, { organizationIdOrSlug: "acme" })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage([fauxText("done")]),
      ]);
      const result = await conversation.submit(
        { type: "input", requestId, content: "test" },
        context,
      );
      await result.wait(context);
      expect(f.oc.dispatches).toHaveLength(count);
      expect(f.postedButtons).toEqual(count ? ["dm-one"] : []);
      expect(f.dueFires()).toHaveLength(count);
    }
  } finally {
    await store.close();
  }
});

test.each(["fresh", "unrelated enrollment", "operator", "success"])(
  "verified DM scripted action: %s",
  async (mode) => {
    const missing = mode === "fresh" || mode === "unrelated enrollment";
    const question = missing
      ? "Do you have GitHub? Clone acme/example."
      : "Check my Sentry integrations.";
    const f = await fixture(
      undefined,
      undefined,
      { realEffects: true, hooks: personalToolInvocations(), claims: [] },
      undefined,
      mode === "fresh" ? "github" : "sentry",
      question,
    );
    if (mode !== "fresh") await f.enroll();
    if (missing) {
      const computer = await f.computer();
      expect(computer?.gitSupported).toBe(false);
      expect(await computer?.grant()).toBeUndefined();
    }
    if (mode === "operator") {
      f.oc.replies.push(
        Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            structuredContent: {
              ok: false,
              error: { code: "action_not_allowed", message: "private provider detail" },
            },
          },
        }),
      );
    }
    const office = createWorkspace({
      root: join(f.stateDir, "workspace"),
      stateDir: join(f.stateDir, "host"),
    }).office({ platform: "slack", conversationId: "dm-one" });
    const store = await SessionStore.open(office, "dm-one");
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const { registry, conversation } = await store.bindHarness({ models });
      const tools = [...f.tools()];
      const extension = defineExtension({ name: "personal-test", tools });
      registry.install(extension);
      await conversation.configure(
        { model: { provider: "faux", modelId: "faux-1" }, extensions: [extension], tools },
        context,
      );
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall(
            missing
              ? "personal_github_get_repository"
              : "personal_sentry_list_organization_integrations",
            missing ? { owner: "acme", repo: "example" } : { organizationIdOrSlug: "acme" },
          ),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          mode === "success"
            ? "I checked Sentry."
            : "I completed the work. private provider detail",
        ),
      ]);
      const before = f.issuerRequests();
      let toolContent: unknown;
      await f.closeWork(async (content, run) => {
        expect(run.attachEngine(store.getSessionId(), conversation.id)).toBe(true);
        const result = await conversation.submit(
          { type: "input", requestId: run.workId, content },
          context,
        );
        expect((await result.wait(context)).status).toBe("done");
        const entries = await conversation.entries({ order: "ascending" }, 100, undefined, context);
        const messages = entries.items.flatMap((e) => e.model ?? []);
        const answer = messages.at(-1);
        if (answer?.role !== "assistant" || answer.content[0]?.type !== "text")
          throw Error("No scripted answer");
        toolContent = messages.find((m) => m.role === "toolResult")?.content;
        return answer.content[0].text;
      });
      const text = missing
        ? "I'm not connected to your GitHub yet. Send /pi-login github in this DM to connect."
        : mode === "success"
          ? "I checked Sentry."
          : "The service refused this Sentry action. Ask the operator to check whether this action is allowed.";
      expect.soft(f.messages).toEqual([{ channel: "dm-one", text }]);
      expect(toolContent).toEqual([
        { type: "text", text: mode === "success" ? "OpenConnector action succeeded" : text },
      ]);
      if (mode === "success") expect(f.oc.dispatches).toEqual(["alice"]);
      if (missing) {
        expect(f.oc.dispatches).toEqual([]);
        expect(f.issuerRequests()).toBe(before);
      }
    } finally {
      await store.close();
    }
  },
);

test("review: abort while real tool selects scoped bearer returns before held inventory releases", async () => {
  const occurrence = {};
  const claims: object[] = [];
  const f = await fixture(undefined, undefined, {
    realEffects: true,
    claims,
    hooks: {
      currentOccurrence: () => occurrence,
      currentTask: () => 1,
      wrap: (t) => t,
      onInvocationEnd() {},
      proof: async () => ({
        occurrence,
        workId: f.work.workId,
        instance: "engine",
        conversation: 3,
      }),
    },
  });
  f.work.attachEngine("engine", 3);
  await f.enroll();
  const tool = f.tools().find((t) => t.name === "personal_sentry_list_organization_integrations")!;
  const hold = f.holdSelection(),
    abort = new AbortController();
  const p = runTestTool(
    tool,
    { organizationIdOrSlug: "acme" },
    { taskId: 1, signal: abort.signal },
  );
  try {
    await hold.entered;
    abort.abort();
    expect(
      await Promise.race([
        p.then(
          () => true,
          () => true,
        ),
        new Promise((resolve) => setImmediate(() => resolve(false))),
      ]),
    ).toBe(true);
  } finally {
    hold.release();
    await p;
    expect(f.oc.dispatches).toEqual([]);
    expect(f.claimed).toEqual([]);
  }
});
test.each(["late mint", "remaining budget"] as const)(
  "entry deadline fences %s without a claim",
  async (mode) => {
    const occurrence = {};
    const cleanup = new Set<() => Promise<void>>();
    const f = await fixture(undefined, undefined, {
      realEffects: true,
      claims: [],
      hooks: {
        currentOccurrence: () => occurrence,
        currentTask: () => 1,
        wrap: (t) => t,
        onInvocationEnd(close) {
          cleanup.add(close);
        },
        proof: async () => ({
          occurrence,
          workId: f.work.workId,
          instance: "engine",
          conversation: 3,
        }),
      },
    });
    f.work.attachEngine("engine", 3);
    await f.enroll();
    const tool = f
      .tools()
      .find((t) => t.name === "personal_sentry_list_organization_integrations")!;
    const clock = new AbortController(),
      timeout = AbortSignal.timeout.bind(AbortSignal);
    const timer = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => (ms === 30000 ? clock.signal : timeout(ms)));
    const hold = f.holdMint(mode === "remaining budget");
    const p = runTestTool(tool, { organizationIdOrSlug: "acme" }, { taskId: 1 }).finally(() =>
      Promise.all([...cleanup].map((close) => close())),
    );
    try {
      await hold.entered;
      expect(await f.tokenIds()).toHaveLength(1);
      expect(timer.mock.calls.filter(([ms]) => ms === 30000)).toHaveLength(1);
      if (mode === "remaining budget") {
        hold.release();
        await hold.invoked;
      }
      clock.abort();
      expect(
        await Promise.race([
          p.then(() => true),
          new Promise((resolve) => setImmediate(() => resolve(false))),
        ]),
      ).toBe(true);
      expect(timer.mock.calls.filter(([ms]) => ms === 30000)).toHaveLength(1);
      hold.release();
      hold.finish();
      await vi.waitFor(async () => expect(await f.tokenIds()).toEqual([]));
      expect(f.claimed).toEqual([]);
      expect(f.oc.dispatches).toEqual([]);
      await f.close();
      await f.reopenIssuer();
      expect(await f.tokenIds()).toEqual([]);
    } finally {
      hold.release();
      hold.finish();
      await p;
      timer.mockRestore();
    }
  },
);
test.each(["before", "after"])("concurrent task fenced; reopen %s provider ACK", async (phase) => {
  const tasks = new AsyncLocalStorage<number>();
  const occurrence = {};
  const f = await fixture(undefined, undefined, {
    realEffects: true,
    claims: [],
    hooks: {
      currentOccurrence: () => occurrence,
      currentTask: () => tasks.getStore(),
      wrap: (tool) => tool,
      onInvocationEnd() {},
      proof: async () => ({
        occurrence,
        workId: f.work.workId,
        instance: "engine",
        conversation: 3,
      }),
    },
  });
  f.work.attachEngine("engine", 3);
  await f.enroll();
  const tool = f.tools().find((t) => t.name === "personal_sentry_list_organization_integrations")!;
  const call = (task: number) =>
    tasks.run(task, () =>
      runTestTool(tool, { organizationIdOrSlug: task === 1 ? "acme" : "other" }, { taskId: task }),
    );
  const hold = f.holdReply();
  const first = call(1);
  try {
    await hold.submitted;
    const blocked = await call(2);
    expect(blocked.content).toEqual([
      {
        type: "text",
        text: unknownOutcome,
      },
    ]);
    if (phase === "after") {
      hold.release();
      await first;
    }
    await f.restart();
  } finally {
    hold.release();
    await first;
  }
  expect(f.oc.dispatches).toEqual(["alice"]);
  expect(f.messages).toEqual([
    {
      channel: "dm-one",
      text:
        phase === "before"
          ? unknownOutcome
          : "An action was confirmed. Do not repeat it. Check the result before continuing with the remaining request.",
    },
  ]);
});

const unknownOutcome =
  "I couldn't confirm whether the action completed. Do not repeat it until you've checked the provider state.";
const personalCases = [
  ["conflicting status", unknownOutcome],
  ["lost ack", unknownOutcome],
  ["replay", unknownOutcome],
  ["confirmed then lost ack", unknownOutcome],
  [
    "unconfirmed connection",
    "I couldn't verify access for this Sentry action. Check your connection status in this DM.",
  ],
  [
    "pending confirmation",
    "I couldn't verify access for this Sentry action. Check your connection status in this DM.",
  ],
  [
    "action_not_allowed",
    "The service refused this Sentry action. Ask the operator to check whether this action is allowed.",
  ],
  [
    "connection_not_found",
    "The service couldn't find the connection for this Sentry action. Check the connected account before making a new request.",
  ],
  [
    "not enrolled",
    "I'm not connected to your Sentry yet. Send /pi-login sentry in this DM to connect.",
  ],
  [
    "login disabled",
    "I'm not connected to your OpenAI. Personal login for OpenAI isn't enabled on this installation. Don't send an API key in this DM.",
  ],
  ["invalid_input", "Narrow the request and send it again with valid, smaller input."],
  ["too large", "Narrow the request and send it again with valid, smaller input."],
  [
    "connection_not_allowed",
    "The service refused this Sentry action. Ask the operator to check whether this action is allowed.",
  ],
  ["malformed", "Narrow the request and send it again with valid, smaller input."],
  ["invalid then corrected", "Narrow the request and send it again with valid, smaller input."],
  [
    "confirmed then invalid",
    "An action was confirmed. Do not repeat it. Check the result before continuing with the remaining request.",
  ],
  ["cancelled", "The action did not start. Send a new request if you still want it."],
  ["wrong invocation", undefined],
] as const;
test.each(
  personalCases.flatMap(([mode, text]) =>
    ([
      "lost ack",
      "confirmed then lost ack",
      "action_not_allowed",
      "not enrolled",
      "connection_not_found",
      "pending confirmation",
      "confirmed then invalid",
      "malformed",
    ].includes(mode)
      ? [false, true]
      : [false]
    ).map((restart) => ({ mode, text, restart })),
  ),
)(
  "$mode (restart: $restart): only admitted work delivers a fixed next step to its DM",
  async ({ mode, text, restart }) => {
    const occurrence = {};
    let task = 3;
    const f = await fixture(undefined, undefined, {
      realEffects: true,
      claims: [],
      hooks: {
        currentOccurrence: () => occurrence,
        currentTask: () => task,
        onInvocationEnd: () => {},
        wrap: (tool) => tool,
        proof: async () => ({
          occurrence,
          workId: mode === "wrong invocation" ? "foreign" : f.work.workId,
          instance: "engine",
          conversation: 3,
        }),
      },
    });
    f.work.attachEngine("engine", 3);
    if (mode !== "not enrolled" && mode !== "login disabled")
      await f.enroll(mode !== "pending confirmation");
    if (mode === "lost ack") f.loseAck();
    else if (mode === "conflicting status")
      f.oc.replies.push(
        Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: { isError: true, structuredContent: { ok: true, data: {} } },
        }),
      );
    else if (mode === "unconfirmed connection") f.missing();
    else if (
      ![
        "replay",
        "invalid then corrected",
        "confirmed then invalid",
        "confirmed then lost ack",
      ].includes(mode)
    )
      f.oc.replies.push(
        Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            structuredContent: {
              ok: false,
              error: { code: mode, message: "Bearer fake /private/provider" },
            },
          },
        }),
      );
    const tool = f
      .tools()
      .find(
        (t) =>
          t.name ===
          (mode === "login disabled"
            ? "personal_openai_list_models"
            : "personal_sentry_list_organization_integrations"),
      )!;
    const call = () =>
      runTestTool(
        tool,
        mode === "malformed" || mode === "login disabled"
          ? {}
          : { organizationIdOrSlug: mode === "too large" ? "x".repeat(256 * 1024) : "acme" },
        { signal: mode === "cancelled" ? AbortSignal.abort() : undefined },
      );
    if (mode === "invalid then corrected") {
      await runTestTool(tool, {});
      task++;
    }
    await call();
    if (mode === "invalid then corrected") expect(f.oc.dispatches).toEqual([]);
    if (mode === "confirmed then invalid") {
      task++;
      await runTestTool(tool, {});
      expect(f.oc.dispatches).toEqual(["alice"]);
    }
    if (mode === "confirmed then lost ack") {
      task++;
      f.loseAck();
      await runTestTool(tool, { organizationIdOrSlug: "other" });
      task++;
      await call();
      expect(f.oc.dispatches).toEqual(["alice", "alice"]);
    }
    if (mode === "lost ack" || mode === "replay") {
      if (mode === "lost ack") {
        task++;
        await runTestTool(tool, { organizationIdOrSlug: "other" });
      } else await call();
      expect(f.oc.dispatches).toEqual(["alice"]);
    }
    if (mode === "connection_not_found") expect(f.oc.replies).toHaveLength(0);
    if (restart) {
      const calls = [...f.oc.dispatches];
      await f.restart();
      expect(f.messages).toEqual([{ channel: "dm-one", text }]);
      expect(f.oc.dispatches).toEqual(calls);
      return;
    }
    if (mode === "lost ack") f.rejectRevoke();
    const completed = f.closeWork(text ? "Misleading model answer /private/provider" : undefined);
    if (mode === "lost ack") await completed.catch(() => {});
    else await completed;
    expect(f.writes).toEqual(mode.includes("lost ack") ? ["synthetic write"] : []);
    expect(f.messages).toEqual(text ? [{ channel: "dm-one", text }] : []);
  },
);

test("no grant or foreign hook selects no personal action", async () => {
  const f = await fixture();
  expect((await f.select()).labels).toEqual([]);
  await f.enroll();
  expect((await f.foreign()).labels).toEqual([]);
  expect((await f.selectOther()).labels).toEqual([]);
  expect((await f.select()).labels).toEqual(["sentry.list_organization_integrations"]);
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
test.each(["forget", "enroll"] as const)(
  "issuer connection retirement applies to replacement enrollment, not local unlink (%s)",
  async (command) => {
    const f = await fixture();
    await f.enroll();
    await f[command]();
    expect(f.retirements).toEqual(command === "forget" ? [] : ["alice"]);
  },
);
test.each([
  ["enroll", "before"],
  ["enroll", "after"],
] as const)(
  "restart after %s reconciles a lost delete %s removal without deleting the other owner",
  async (command, when) => {
    const f = await fixture();
    await f.enroll();
    f.asOwner("two");
    await f.enroll();
    expect(f.accounts.size).toBe(2);
    f.asOwner("one");
    f.loseDelete(when);
    expect(await f[command]()).toMatch(/do not retry a write.*operator/i);
    await f.close();
    const reopened = await fixture(undefined, undefined, undefined, {
      stateDir: f.stateDir,
      signingKey: Buffer.alloc(32, 7),
      accounts: f.accounts,
    });
    expect([...f.accounts.keys()]).toEqual(["account-b"]);
    expect(reopened.retirements).toEqual(when === "before" ? ["alice"] : []);
  },
);
test("an unconfirmed execution token revoke leaves another owner's login available", async () => {
  const f = await fixture();
  await f.enroll();
  expect((await f.select()).labels).not.toEqual([]);
  f.rejectRevoke();
  expect(await f.forget()).toMatch(/operator/i);
  const n = f.starts();
  f.asOwner("two");
  await f.enroll();
  expect(f.starts()).toBe(n + 1);
  expect(f.accounts.has("account-b")).toBe(true);
});
test("an enrolled action calls only the attested connection, never a retargeted alias", async () => {
  const f = await fixture();
  await f.enroll();
  const action = (await f.select()).boundActions[0]!;
  f.pin(f.effect, action);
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
test("GitHub confirmation uses the verified connection without a profile read", async () => {
  const f = await fixture(undefined, undefined, undefined, undefined, "github");
  await f.enroll(false);
  await f.confirm();
  expect((await f.computer()!.grant())?.current()).toBe(true);
  expect(f.oc.dispatches).toEqual([]);
});
test.each(["scope", "expired", "forged", "other DM"])(
  "GitHub confirmation refuses %s",
  async (mode) => {
    const f = await fixture(undefined, undefined, undefined, undefined, "github");
    await f.enroll(false);
    if (mode === "scope") [...f.accounts.values()][0]!.scope = "p2:" + "a".repeat(64);
    if (mode === "expired") f.advance(600_001);
    if (mode === "other DM") f.asOwner("two");
    await f.confirm(mode === "forged" ? "not-the-generation" : undefined);
    expect(await f.computer()?.grant()).toBeUndefined();
  },
);
test("a computer grant requires the signed confirmed GitHub account, not a pending confirmation or forgotten binding", async () => {
  const f = await fixture(undefined, undefined, undefined, undefined, "github");
  await f.enroll(false);
  const owner = f.computer()!;
  expect(await owner.grant()).toBeUndefined();
  await f.confirm();
  const grant = await owner.grant();
  expect(grant?.current()).toBe(true);
  await f.forget();
  expect(grant?.signal.aborted).toBe(true);
  expect(await owner.grant()).toBeUndefined();
});
test("forget during an already dispatched action withholds the result and blocks the next call", async () => {
  const f = await fixture();
  await f.enroll();
  const action = (await f.select()).boundActions[0]!;
  const wait = f.holdReply();
  f.pin(f.effect, action);
  const pending = action.invoke(f.effect);
  await wait.submitted;
  await f.forget();
  wait.release();
  expect((await pending).outcome).toBe("unknown");
  expect((await action.invoke(f.effect)).outcome).toBe("denied");
  expect(f.oc.dispatches).toEqual(["alice"]);
});

test("missing connector never substitutes a default", async () => {
  const f = await fixture();
  f.missing();
  await f.enroll();
  expect((await f.select()).labels).toEqual([]);
});
test.each(["substituted generation", "forget", "rotate"] as const)(
  "rejects an effect pinned before %s without claiming it",
  async (change) => {
    const f = await fixture();
    await f.enroll();
    const selected = (await f.select()).boundActions[0]!;
    f.pin(f.effect, selected);
    if (change === "forget") await f.forget();
    else await f.enroll();
    const dispatch =
      change === "substituted generation" ? (await f.select()).boundActions[0]! : selected;
    expect((await dispatch.invoke(f.effect)).outcome).toBe("denied");
    expect(f.claimed).toEqual([]);
    expect(f.oc.dispatches).toHaveLength(0);
    expect(typeof Reflect.get(selected, "grantGeneration")).toBe("string");
    expect(Object.keys(selected)).not.toContain("grantGeneration");
  },
);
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
    expect(await f.openMcp()).toBeUndefined();
    expect(await f.forget()).toMatch(/could not be confirmed/i);
    expect(await f.openMcp()).toBeUndefined();
    expect(f.retirements).toEqual([]);
  },
);

test("a current confirmed grant reopens and can be disconnected", async () => {
  const first = await fixture();
  await first.enroll();
  await first.close();
  const next = await fixture(undefined, undefined, undefined, {
    stateDir: first.stateDir,
    signingKey: Buffer.alloc(32, 7),
    accounts: first.accounts,
  });
  expect(await next.openMcp()).toBeDefined();
  await next.forget();
  expect(next.accounts.size).toBe(1);
});
test("a lost signing key quarantines old grants: they stay inert and a fresh /login enrolls again", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "mikan-kernel-lost-key-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const first = await fixture(undefined, undefined, undefined, {
    stateDir: root,
    signingKey: openInstallationSigningKey(root).key,
  });
  await first.enroll();
  expect((await first.select()).labels).not.toEqual([]);
  await first.close();

  rmSync(join(root, "installation-signing.key"));
  const reopened = openInstallationSigningKey(root);
  expect(reopened.quarantined).toBeDefined();
  expect(existsSync(join(root, "personal-vault.sqlite"))).toBe(false);

  const second = await fixture(undefined, undefined, undefined, {
    stateDir: root,
    signingKey: reopened.key,
  });
  expect((await second.select()).labels).toEqual([]);
  await second.enroll();
  expect((await second.select()).labels).not.toEqual([]);
});
