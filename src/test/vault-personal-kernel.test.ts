import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, onTestFinished } from "vitest";

import { BACKGROUND_CONTEXT as context, type Context } from "@earendil-works/chord/context";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  MemoryStorage,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import {
  createModels,
  fauxProvider,
  fauxToolCall,
  fauxAssistantMessage,
  fauxText,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { vaultTaskHooks } from "../runtime/vault-task-hooks.js";

interface TaskSelection {
  labels: readonly string[];
  boundActions: readonly {
    invoke(effect: object, api: ToolExecutionApi, ctx: Context): Promise<{ outcome: string }>;
  }[];
}
interface EngineFixture {
  work: object;
  hooks: ReturnType<typeof vaultTaskHooks<TaskSelection>>;
  claims: object[];
}
async function fixture(detailAt?: number, issuerExpiry = 700_000, engine?: EngineFixture) {
  const { mountPersonalVault } = await import("../vault/personal-kernel.js");
  const { endpoint, adminToken, openConnectorFixture, ownerA, fixtureJournalFiles } =
    await import("./fixtures/open-connector/dispatch.js");
  const stateDir = mkdtempSync(join(realpathSync(tmpdir()), "mikan-kernel-"));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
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
  let hold = false;
  let present = true;
  let request = 0;
  let now = 100_000;
  let seq = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const data = (body: object) => Response.json({ success: true, data: body });
    const expiresAt = new Date(issuerExpiry).toISOString();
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
    if (path === `/v1/connections/by-id/${ownerA.id}`) {
      if (detailAt !== undefined) now = detailAt;
      return present
        ? data({
            id: ownerA.id,
            alias: ownerA.alias,
            service: "example",
            status: "active",
            authType: "oauth2",
          })
        : new Response(null, { status: 404 });
    }
    const reply = await oc.fetch(input, init);
    if (hold && path === "/mcp" && oc.dispatches.length) {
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
  };
  const closing: (() => Promise<void>)[] = [];
  const person = { platform: "slack", installation: "acme", user: "one" };
  const actual = {};
  const other = {};
  const work = engine?.work ?? {};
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
      ? {
          notify: async () => {},
          person,
          office,
          peer,
          kind,
          origin,
          occurrence: String(seq),
          family: "example",
          command,
        }
      : undefined;
  interface Result {
    labels: readonly string[];
    boundActions: readonly { invoke(effect: object): Promise<{ outcome: string }> }[];
  }
  let receive!: (handle: object) => Promise<string | undefined>;
  let atTask!: (actual: object) => Promise<Result>;
  const k = await mountPersonalVault({
    ...config,
    pageOrigin: "https://mikan.example.com",
    onWorkClose: (_work, cleanup) => {
      closing.push(cleanup);
    },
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
    ...engine?.hooks,
    claimEffect: (e: object, w: object, action: string) => {
      if (engine) {
        engine.claims.push(e);
        return undefined;
      }
      return e === effect && w === work && action === "example.read"
        ? { input: { projectId: "project-within-this-account" } }
        : undefined;
    },
  });
  onTestFinished(() => k.close());
  return {
    oc,
    holdReply: () => {
      hold = true;
      return { submitted: submitted.promise, release: () => release.resolve() };
    },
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
      if (link)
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
    closeWork: async () => {
      live = false;
      await Promise.all(closing.map((cleanup) => cleanup()));
    },
    missing: () => {
      present = false;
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

test("a retained action checks the executing task before claiming even an inert effect", async () => {
  const work = {};
  const claims: object[] = [];
  const own = { source: "owner tool" },
    foreign = { source: "other tool" };
  type Hook = Parameters<Parameters<typeof vaultTaskHooks<TaskSelection>>[0]["install"]>[0];
  let select!: Hook;
  let ownerConversation: ToolExecutionApi["conversationId"] | undefined;
  const hooks = vaultTaskHooks<TaskSelection>({
    install(handler) {
      select = handler;
    },
    registered(conversation, request) {
      return conversation === ownerConversation && request === "registered-a" ? work : undefined;
    },
  });
  const f = await fixture(undefined, undefined, { work, claims, hooks });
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
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "probe",
      tools: [
        defineTool({
          name: "probe",
          description: "Observe task attribution without dispatch",
          parameters: Type.Object({}),
          async execute(_args, api, ctx) {
            ids.push(api.taskId);
            if (api.conversationId === ownerConversation) {
              const selection = await select(api, ctx);
              retained = selection.boundActions[0];
              ready();
              await release;
              await retained?.invoke(own, api, ctx);
            } else {
              await retained?.invoke(foreign, api, ctx);
            }
            return { output: [] };
          },
        }),
      ],
    }),
  );
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const call = () => fauxAssistantMessage([fauxToolCall("probe", {})], { stopReason: "toolUse" });
  const done = () => fauxAssistantMessage([fauxText("done")]);
  faux.setResponses([call(), call(), done(), done()]);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  const agent = { model: { provider: "faux", modelId: "faux-1" } };
  try {
    const a = await harness.root(context, { agent });
    ownerConversation = a.id;
    const b = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent },
      context,
    );
    const first = await a.submit(
      { type: "input", requestId: "registered-a", content: "probe" },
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
    await harness.close(context);
  }
});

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
test("forget during an already dispatched action withholds the result and blocks the next call", async () => {
  const f = await fixture();
  await f.enroll();
  const action = (await f.select()).boundActions[0]!;
  const wait = f.holdReply();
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
