import type { ConnectPublicReads } from "../runtime/types.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { runTestTool } from "./tool-api.js";
import { issueTestLink } from "./fixtures/host-links.js";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { personalCatalog } from "../vault/personal-catalog.js";
import { endpoint as fixtureEndpoint } from "./fixtures/open-connector/dispatch.js";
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
import { personalActionKernel, privateReceiptSelections } from "../runtime/live-receipts.js";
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
  let lostDelete: "before" | "after" | undefined;
  let appId = ownerA.id;
  const initialFamily = family;
  let now = 100_000;
  let seq = at ? 1000 : 0;
  let issuerRequests = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    issuerRequests++;
    const path = new URL(String(input)).pathname;
    if (holdSelection && path === "/api/runtime-tokens" && init?.method === "GET") {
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
        connectionRequestId: `req-${++request}`,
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
    if (
      hold &&
      path === "/mcp" &&
      (oc.dispatches.length > before || String(init?.body).includes("hackernews.get_top_stories"))
    ) {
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
  const publicHandle = Object.freeze({});
  let bind!: ReturnType<Parameters<ConnectPublicReads>[0]>;
  const k = await mountPersonalVault({
    connectPublicReads: (install) => {
      bind = install((candidate) =>
        candidate === publicHandle ? { current: () => true, verify: async () => true } : undefined,
      );
    },
    ownerAdmission: (candidate) => kernel?.ownerAdmission(candidate),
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
    },
    readReceipt,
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
    publicWork: () => bind(publicHandle)!,
    bind,
    close,
    openMcp: (candidate: object = work) => k.openOwnerMcp(candidate),
    anotherOwner: () => receipt.another("two"),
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
  expect([...f.accounts.values()].map((c) => c.service)).toEqual(["github"]);
  const fresh = await f.openMcp();
  expect(fresh).toBeDefined();
  await fresh!.revoke();
  await expect(
    handle!.post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })),
  ).rejects.toThrow();
});

test.each(["inspection", "late mint"] as const)(
  "forget waits for owner MCP %s and drains every bearer before removing one connection",
  async (phase) => {
    const f = await fixture(undefined, undefined, {
      realEffects: true,
      hooks: personalToolInvocations(),
      claims: [],
    });
    await f.enroll();
    const live = await f.openMcp();
    expect(live).toBeDefined();
    const hold = phase === "inspection" ? f.holdSelection() : f.holdMint(false);
    const pending = f.openMcp();
    await hold.entered;
    const forget = f.forget();
    hold.release();
    const [retired, late] = await Promise.all([forget, pending]);
    expect(retired).toContain("disconnected");
    expect(late).toBeUndefined();
    expect(await f.tokenIds()).toEqual([]);
    expect(f.retirements).toHaveLength(1);
  },
);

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

test("review public: Vault shutdown drains a public mint accepted before close", async () => {
  const f = await fixture();
  const h = f.holdMint(false);
  expect(f.bind({})).toBeUndefined();
  const read = f
    .publicWork()
    .publicActions()
    .topStoryIds()
    .catch(() => undefined);
  await h.entered;
  let done = false;
  const closing = f.close().then(() => {
    done = true;
  });
  try {
    await new Promise((r) => setImmediate(r));
    expect(await f.tokenIds()).toHaveLength(1);
    expect(done).toBe(false);
  } finally {
    h.release();
    await Promise.all([closing, read]);
    expect(await f.tokenIds()).toEqual([]);
  }
});
test("review public: Vault shutdown drains an in-flight public read", async () => {
  const f = await fixture();
  const h = f.holdReply();
  const read = f
    .publicWork()
    .publicActions()
    .topStoryIds()
    .catch(() => undefined);
  await h.submitted;
  let done = false;
  const closing = f.close().then(() => {
    done = true;
  });
  try {
    await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);
  } finally {
    h.release();
    await closing;
    expect(await read).toBeUndefined();
    expect(await f.tokenIds()).toEqual([]);
  }
});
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
  "replacement via %s retires precisely the signed account",
  async (command) => {
    const f = await fixture();
    await f.enroll();
    await f[command]();
    expect(f.retirements).toEqual(["alice"]);
  },
);
test.each([
  ["forget", "before"],
  ["forget", "after"],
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
test("an unconfirmed execution token revoke disables login for another owner", async () => {
  const f = await fixture();
  await f.enroll();
  expect((await f.select()).labels).not.toEqual([]);
  f.rejectRevoke();
  expect(await f.forget()).toMatch(/operator/i);
  const n = f.starts();
  f.asOwner("two");
  expect(await f.enroll()).toMatch(/operator/i);
  expect(f.starts()).toBe(n);
  expect(f.accounts.has("account-b")).toBe(false);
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
test("fresh GitHub confirmation refuses a different numeric actor with the same login", async () => {
  const f = await fixture(undefined, undefined, undefined, undefined, "github");
  await f.enroll(false);
  f.oc.settings.output = { login: "alice", id: 202, type: "User" };
  await f.confirm();
  expect(await f.computer()!.grant()).toBeUndefined();
  expect((await f.select()).labels).toEqual([]);
});
test.each([0, -1, 1.5, "101", Number.MAX_SAFE_INTEGER + 1, null])(
  "GitHub never prompts or grants for invalid actor %s",
  async (id) => {
    const f = await fixture(undefined, undefined, undefined, undefined, "github");
    f.oc.settings.output = { login: "alice", id, type: "User" };
    await f.enroll();
    expect(f.notices.join(" ")).not.toMatch(/confirm github|Connected to github as/);
    expect(await f.computer()!.grant()).toBeUndefined();
    expect(await f.tokenIds()).toEqual([]);
  },
);
test.each([
  "scope",
  "expired",
  "forged",
  "other DM",
  "foreign login",
  "malformed profile",
  "oversize",
  "revoke",
])("GitHub confirmation refuses %s", async (mode) => {
  const f = await fixture(undefined, undefined, undefined, undefined, "github");
  await f.enroll(false);
  expect(f.notices.at(-1)).toMatch(/GitHub user ID 101/);
  if (mode === "scope") [...f.accounts.values()][0]!.scope = "p2:" + "a".repeat(64);
  if (mode === "expired") f.advance(600_001);
  if (mode === "other DM") f.asOwner("two");
  if (mode === "foreign login") f.oc.settings.output = { id: 101, type: "User", login: "bob" };
  if (mode === "malformed profile")
    f.oc.settings.output = { id: 101, type: "User", login: "alice", email: { id: 101 } };
  if (mode === "oversize")
    f.oc.settings.output = { id: 101, type: "User", login: "alice", bio: "x".repeat(32768) };
  if (mode === "revoke") f.rejectRevoke();
  await f.confirm(mode === "forged" ? "not-the-generation" : undefined);
  expect(f.notices.join(" ")).not.toContain("Connected to github as");
  expect(await f.computer()?.grant()).toBeUndefined();
  if (mode === "revoke") await f.reopenIssuer();
  expect(await f.tokenIds()).toEqual([]);
});
test.each([
  "foreign profile",
  "foreign connection",
  "wrong auth",
  "contradictory content",
  "missing content",
])("rejects ambiguous self response: %s", async (mode) => {
  const f = await fixture(undefined, undefined, undefined, undefined, "github");
  await f.enroll(false);
  const account = [...f.accounts.values()][0]!;
  const p = {
    ok: true,
    executionId: "self",
    auditPersisted: true,
    data: { type: "User", login: "alice", id: 101 },
    connection: {
      service: "github",
      authType: mode === "wrong auth" ? "api_key" : "oauth2",
      id: mode === "foreign connection" ? "other" : account.id,
      connectionName: account.alias,
      default: false,
      profile: { accountId: mode === "foreign profile" ? "bob" : "alice" },
    },
  };
  f.oc.replies.push(
    Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: {
        structuredContent: p,
        content:
          mode === "missing content"
            ? undefined
            : [{ type: "text", text: mode === "contradictory content" ? "{}" : JSON.stringify(p) }],
      },
    }),
  );
  await f.confirm();
  expect(f.notices.join(" ")).not.toContain("Connected to github as");
  expect(await f.tokenIds()).toEqual([]);
});
test("ambiguous actor numbers in compact JSON are never signed", async () => {
  const f = await fixture(undefined, undefined, undefined, undefined, "github");
  await f.enroll(false);
  const a = [...f.accounts.values()][0]!;
  const data = { type: "User", login: "alice", id: 101 };
  const payload = {
    ok: true,
    executionId: "self",
    auditPersisted: true,
    connection: {
      id: a.id,
      service: "github",
      connectionName: a.alias,
      authType: "oauth2",
      profile: { accountId: "alice" },
    },
    data,
  };
  const wire = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: {
      structuredContent: payload,
      content: [{ type: "text", text: "The complete result is available in structuredContent." }],
    },
  });
  for (const bad of ['"id":202,"id":101', '"id":101.000000000000000000001']) {
    f.oc.replies.push(
      new Response(wire.replace('"id":101', bad), {
        headers: { "content-type": "application/json" },
      }),
    );
    await f.confirm();
    expect(f.notices.join(" ")).not.toContain("Connected to github as");
  }
});
test("closing during a GitHub identity mint waits for verified cleanup", async () => {
  const f = await fixture(undefined, undefined, undefined, undefined, "github");
  const hold = f.holdMint(false);
  const enrolling = f.enroll(false);
  await hold.entered;
  let closed = false;
  const closing = f.close().then(() => {
    closed = true;
  });
  try {
    await new Promise((done) => setImmediate(done));
    expect(closed).toBe(false);
  } finally {
    hold.release();
    await Promise.all([enrolling, closing]);
  }
  expect(await f.tokenIds()).toEqual([]);
  expect(f.notices.join(" ")).not.toContain("confirm github");
});
test("GitHub self schema drift makes no upstream call and reports failure without activating", async () => {
  const f = await fixture(undefined, undefined, undefined, undefined, "github");
  f.driftSelfSchema();
  await f.enroll();
  expect(f.notices.at(-1)).toMatch(/could not verify/i);
  expect(f.oc.dispatches).toEqual([]);
  expect(await f.tokenIds()).toEqual([]);
});
test("lost enrollment mint acknowledgement is reconciled without a confirmation", async () => {
  const f = await fixture(undefined, undefined, undefined, undefined, "github");
  f.loseMintReply();
  await f.enroll();
  expect(f.notices.join(" ")).not.toContain("confirm github");
  expect(await f.tokenIds()).toEqual([]);
  await f.reopenIssuer();
  expect(await f.tokenIds()).toEqual([]);
});
test.each(["fresh", "old confirmation", "old confirmed"])(
  "GitHub restart does not adopt a login as actor proof: %s",
  async (scenario) => {
    const legacy = scenario !== "fresh";
    const confirmed = scenario === "old confirmed";
    const first = await fixture(undefined, undefined, undefined, undefined, "github");
    await first.enroll(false);
    await first.close();
    const db = new DatabaseSync(join(first.stateDir, "personal-vault.sqlite"));
    const g = db
      .prepare(
        "SELECT scope,version,body FROM generations JOIN families USING(version) WHERE phase='confirmation'",
      )
      .get()!;
    const original = JSON.parse(String(g.body));
    expect(original.binding[4]).toBe(101);
    if (legacy) {
      original.binding.pop();
      original.identity = "alice";
      const phase = confirmed ? "confirmed" : "confirmation";
      const body = JSON.stringify(confirmed ? original.binding : original);
      const marker =
        "v2." +
        createHmac("sha256", Buffer.alloc(32, 7))
          .update(
            JSON.stringify([
              "v2",
              "fixture-issuer",
              fixtureEndpoint,
              g.scope,
              personalCatalog().find((f) => f.family === "github"),
              g.version,
              phase,
              body,
            ]),
          )
          .digest("base64url");
      db.prepare("UPDATE families SET phase=?,body=?,marker=?").run(phase, body, marker);
    }
    db.close();
    const next = await fixture(
      undefined,
      undefined,
      undefined,
      { stateDir: first.stateDir, signingKey: Buffer.alloc(32, 7), accounts: first.accounts },
      "github",
    );
    await next.confirm(String(g.version));
    await next.confirm(String(g.version));
    expect(next.notices.filter((x) => x.startsWith("Connected to github"))).toHaveLength(
      legacy ? 0 : 1,
    );
    expect(!!(await next.computer()?.grant())).toBe(confirmed || !legacy);
    expect(next.oc.dispatches).toHaveLength(legacy ? 0 : 1);
    expect((await next.select()).labels).toEqual(
      confirmed || !legacy ? ["github.get_repository"] : [],
    );
    await next.close();
    const saved = new DatabaseSync(join(first.stateDir, "personal-vault.sqlite"));
    const row = saved.prepare("SELECT body FROM families WHERE phase='confirmed'").get();
    saved.close();
    if (confirmed) expect(JSON.parse(String(row?.body))).toEqual(original.binding);
    else if (!legacy) expect(JSON.parse(String(row?.body))[4]).toBe(101);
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
    expect((await f.select()).labels).toEqual([]);
  },
);

test("migration from a signed pre-confirmation grant requires owner re-enrollment", async () => {
  const first = await fixture();
  await first.enroll();
  await first.close();
  const db = new DatabaseSync(join(first.stateDir, "personal-vault.sqlite"));
  const g = db
    .prepare("SELECT scope,family,version,body FROM generations JOIN families USING(version)")
    .get()!;
  const catalog = personalCatalog().find((c) => c.family === g.family);
  const marker =
    "v2." +
    createHmac("sha256", Buffer.alloc(32, 7))
      .update(
        JSON.stringify([
          "v2",
          "fixture-issuer",
          fixtureEndpoint,
          g.scope,
          catalog,
          g.version,
          "linked",
          g.body,
        ]),
      )
      .digest("base64url");
  db.prepare("UPDATE families SET phase='linked', marker=?").run(marker);
  db.close();
  const next = await fixture(undefined, undefined, undefined, {
    stateDir: first.stateDir,
    signingKey: Buffer.alloc(32, 7),
    accounts: first.accounts,
  });
  expect((await next.select()).labels).toEqual([]);
  await next.forget();
  expect(next.accounts.size).toBe(0);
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
