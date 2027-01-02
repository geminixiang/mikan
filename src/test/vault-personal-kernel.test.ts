import { createHmac } from "node:crypto";
import type { GarDownload, GarGrant } from "../vault/types.js";
import { isRecord } from "../unknown-values.js";
import { connectOwnerMcp } from "../harness/mcp.js";
import { runTestTool } from "./tool-api.js";
import { admittedWorkTools, admittedOwnerWork, cloudContext } from "../runtime/live-receipts.js";
import { issueTestLink } from "./fixtures/host-links.js";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, onTestFinished, vi } from "vitest";

import { openInstallationSigningKey } from "../vault/signing-key.js";
import { privateReceiptFixture } from "./fixtures/vault-private-receipt.js";

import { enrollmentNoticeDelivery } from "../runtime/reply-outbox.js";
import {
  githubComputerBindings,
  type ComputerAdmission,
} from "../vault/github-computer-bindings.js";

type ComputerGrant = NonNullable<
  Awaited<
    ReturnType<
      NonNullable<ReturnType<ReturnType<typeof githubComputerBindings>["ownerFor"]>>["grant"]
    >
  >
>;
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

const repository = "projects/acme-project/locations/us-central1/repositories/packages";
const npmRoot = "https://us-npm.pkg.dev/acme-project/npm";
const pyRoot = "https://us-python.pkg.dev/acme-project/py";
const cloudSpec = {
  "/v1/read/{service}/{connection}/{path}": {
    get: {
      responses: { 200: { content: { "application/json": { schema: { type: "object" } } } } },
    },
  },
  "/v1/download/{service}/{connection}/{path}": {
    get: {
      parameters: [{ in: "header", name: "X-OO-Connector-Expected-Account" }],
      responses: {
        200: { content: { "application/octet-stream": { schema: { format: "binary" } } } },
      },
    },
  },
};

function cloudReply() {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(1));
      controller.enqueue(Uint8Array.of(2));
      controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "application/octet-stream" } });
}

function parkComputer(grant: ComputerGrant) {
  const sent = barrier();
  const finish = barrier();
  const result = grant
    .api({
      method: "GET",
      path: "/user",
      body: Buffer.alloc(0),
      signal: new AbortController().signal,
      beforeSend: async () => {
        sent.resolve();
        await finish.promise;
        return false;
      },
    })
    .catch(() => undefined);
  return { dispatched: sent.promise, release: finish.resolve, result };
}

interface FixtureAccount {
  id: string;
  alias: string;
  scope: string;
  verifiedEmail?: string;
  providerAccountId: string;
  service: string;
  status: string;
  authType: string;
}
async function fixture(
  detailAt?: number,
  issuerExpiry = 700_000,
  at?: { stateDir: string; signingKey: Uint8Array; accounts?: Map<string, FixtureAccount> },
  family = "sentry",
  question?: string,
  mode?: "interactive" | "telegram",
  schemas: object | null = {
    RuntimeTokenCreateRequest: { properties: { expectedAccounts: { type: "array" } } },
    RuntimeTokenSummary: { properties: { expectedAccounts: { type: "array" } } },
  },
) {
  const { mountPersonalVault } = await import("../vault/personal-kernel.js");
  const {
    endpoint,
    adminToken,
    openConnectorFixture,
    githubGitSpec,
    ownerA,
    ownerB,
    fixtureJournalFiles,
  } = await import("./fixtures/open-connector/dispatch.js");
  const stateDir = at?.stateDir ?? mkdtempSync(join(realpathSync(tmpdir()), "mikan-kernel-"));
  if (!at) onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const oc = openConnectorFixture();
  const download = vi.fn(cloudReply);
  const gar = { roots: `${npmRoot}\r\n ${pyRoot} \n${npmRoot}`, sent: [] as string[] };
  const reads: (string | null)[] = [];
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
  const actionFailure = vi.fn<() => string | undefined>();
  const mintAccounts: unknown[] = [];
  const changeEcho = vi.fn<(echo: unknown, record: Record<string, unknown>) => unknown>();
  let mcpSinceMint = 0;
  let loseAck = false;
  let present = true;
  let disabled: "provider" | "client" | undefined;
  let request = 0,
    failTokenDelete = false,
    loseMintReply = false;
  const accounts = at?.accounts ?? new Map<string, FixtureAccount>();
  oc.settings.apps = (scope) => [...accounts.values()].filter((a) => a.scope === scope);
  let lostDelete: "before" | "after" | undefined;
  let appId = ownerA.id;
  const initialFamily = family;
  const configured = new Set([family]);
  const configReads: string[] = [];
  let now = 100_000;
  let connectionStatus = "connected";
  let verified = true;
  let seq = at ? 1000 : 0;
  const tokenDeletes: string[] = [];
  let issuerRequests = 0;
  let heldIssuer:
    | { path: string; entered: ReturnType<typeof barrier>; release: ReturnType<typeof barrier> }
    | undefined;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    issuerRequests++;
    const url = new URL(String(input));
    const path = url.pathname;
    if (init?.method === "DELETE" && path.startsWith("/api/runtime-tokens/"))
      tokenDeletes.push(path.slice("/api/runtime-tokens/".length));
    if (path === heldIssuer?.path) {
      heldIssuer.entered.resolve();
      await heldIssuer.release.promise;
    }
    if (disabled === "provider" && path === "/v1/providers/github/setup")
      return new Response(null, { status: 404 });
    if (path === "/api/oauth/configs") {
      configReads.push(url.search);
      const statusOnly = url.searchParams.get("view") === "status";
      return Response.json(
        [...configured]
          .filter((id) => !statusOnly || id === url.searchParams.get("service"))
          .map((service) => ({
            service,
            configured: disabled !== "client",
            missingFields: [],
            extra: statusOnly
              ? undefined
              : { garRepositories: gar.roots, garReadRepositories: npmRoot + "-read" },
            oauthSource: { mode: "local" },
          })),
      );
    }
    if (path === "/openapi.json" && schemas === null) return new Response(null, { status: 404 });
    if (path === "/openapi.json")
      return Response.json({ paths: { ...githubGitSpec, ...cloudSpec }, components: { schemas } });
    if (path.startsWith("/v1/read/google_cloud/") && init?.method === "GET") {
      const expected = new Headers(init.headers).get("X-OO-Connector-Expected-Account");
      reads.push(expected);
      const account = accounts.get(path.split("/")[4] ?? "");
      if (!account || expected !== account.providerAccountId)
        return new Response(null, { status: 403 });
      return Response.json({
        name: repository,
        format: account.id === ownerA.id ? "NPM" : "PYTHON",
      });
    }
    if (path.startsWith(`/v1/download/google_cloud/${ownerA.id}/`)) {
      const expected = new Headers(init?.headers).get("X-OO-Connector-Expected-Account");
      gar.sent.push(`${init?.method} ${path}`);
      if (expected !== accounts.get(ownerA.id)?.providerAccountId)
        return new Response(null, { status: 403 });
      return download();
    }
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
          verifiedEmail:
            (family === "google_cloud" || family === "google_cloud_mcp") && verified
              ? target.principal + "@example.com"
              : undefined,
          providerAccountId:
            family === "github" || family === "google_cloud" || family === "google_cloud_mcp"
              ? target.principal
              : target.principal + "@example.com",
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
        status: connectionStatus,
        appId,
        service: family,
        expiresAt,
      });
    if (path.startsWith("/v1/connections/by-id/")) {
      if (detailAt !== undefined) now = detailAt;
      const r = accounts.get(path.split("/").at(-1)!);
      return r ? data(r) : new Response(null, { status: 404 });
    }
    if (path === "/mcp" && init?.body) {
      mcpSinceMint++;
      const rpc = JSON.parse(String(init.body));
      const code = rpc.method === "tools/call" && actionFailure();
      if (code)
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            isError: true,
            content: [{ type: "text", text: "private provider detail" }],
            structuredContent: { ok: false, error: { code, message: "private provider detail" } },
          },
        });
    }
    const before = oc.dispatches.length;
    let reply = await oc.fetch(input, init);
    if (path === "/api/runtime-tokens" && init?.method === "POST") {
      const policy = JSON.parse(String(init.body));
      mcpSinceMint = 0;
      mintAccounts.push(policy.expectedAccounts);
      if (policy.expectedAccounts && changeEcho.getMockImplementation()) {
        const issued = await reply.json();
        if (!isRecord(issued) || !isRecord(issued.record)) throw Error("Missing mint record");
        issued.record.expectedAccounts = changeEcho(issued.record.expectedAccounts, issued.record);
        reply = Response.json(issued, { status: reply.status });
      }
    }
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
    mode === "interactive" ? { office: "DM-one" } : undefined,
  );
  const platform = mode === "telegram" ? "telegram" : "slack";
  const person = { platform, installation: "acme", user: "one" };
  const actual = {};
  const work = receipt.actual;
  let office = mode === "interactive" ? "DM-one" : "dm-one";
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
  let receive!: (handle: object) => Promise<string | undefined>;
  let ownerAdmission = (candidate: object) => admittedOwnerWork(receipt.journal, candidate);
  const projections = new WeakMap<object, ComputerAdmission>();
  const k = await mountPersonalVault({
    ownerAdmission(candidate) {
      const admission = ownerAdmission(candidate);
      return mode === "telegram" && admission ? { ...admission, person } : admission;
    },
    readLoginDecision: receipt.github.read,
    issuerIdentity: "fixture-issuer",
    computerAdmission: (projection) =>
      projection === actual
        ? { person: { ...person }, office, verify: async () => matched }
        : projections.get(projection),
    issueLinkToken: issueTestLink,
    ...config,
    connectNotices: enrollmentNoticeDelivery(
      mode === "interactive"
        ? [receipt.github.recovery]
        : [
            {
              platform,
              installation: "acme",
              locate: async (dm) => ({
                peer: dm.slice(3),
                reply: async (text) => {
                  notices.push(text);
                  confirmation = text.match(/confirm [a-zA-Z0-9_-]+ ([0-9a-f-]{36})/)?.[1];
                },
              }),
            },
          ],
    ),
    pageOrigin: "https://mikan.example.com",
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
  });
  receipt.github.connect(k);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await k.close();
  };
  onTestFinished(close);
  const requestEnrollment = () => {
    seq++;
    command = "enroll";
    return receive(actual);
  };
  return {
    close,
    cloudAccount: () => k.cloudAccount(person, office),
    github: receipt.github,
    vault: k,
    currentPrompt: async () => (await cloudContext(work, receipt.journal, [], k))?.personalContext,
    pendingGitHub: k.pendingGitHub,
    openMcp: (candidate: object = work) => k.openOwnerMcp(candidate),
    anotherOwner: () => receipt.another("two"),
    async registeredJob() {
      const job = await receipt.registered("job");
      ownerAdmission = (candidate) => admittedOwnerWork(job.journal, candidate);
      return job.actual;
    },
    async registeredPeriodic() {
      const schedule = await receipt.registered("periodic");
      ownerAdmission = (candidate) => admittedOwnerWork(schedule.journal, candidate);
      return schedule.actual;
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
    gar,
    garOwner(verify?: ComputerAdmission["verify"]) {
      if (!verify) return k.garOwnerFor(actual);
      const projection = {};
      projections.set(projection, { person: { ...person }, office, verify });
      return k.garOwnerFor(projection);
    },
    dueFires: receipt.journal.acceptDueFires,
    postedButtons: receipt.postedButtons,
    prompts: receipt.prompts,
    disable: (setting: "provider" | "client") => {
      disabled = setting;
    },
    configured,
    configReads,
    requestLogin: (candidate: object = work) => k.requestLogin(candidate, "github"),
    loginTool: (name = "request_github_login") => {
      const occurrence = {};
      if (!work.attachEngine("engine", 1)) throw Error("unadmitted");
      const tools = admittedWorkTools(
        receipt.journal,
        {
          currentTask: () => 1,
          currentOccurrence: () => occurrence,
          proof: async () => ({
            occurrence,
            workId: work.workId,
            instance: "engine",
            conversation: 1,
          }),
          onInvocationEnd() {},
          wrap: (t) => t,
        },
        undefined,
        k.requestLogin,
      )(work);
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw Error(`no ${name} tool`);
      return tool;
    },
    page: k.handlePage,
    poll: k.poll,
    messages: receipt.messages,
    loseAck: () => {
      loseAck = true;
    },
    writes,
    actionFailure,
    mintAccounts,
    changeEcho,
    mcpSinceMint: () => mcpSinceMint,
    oc,
    download,
    reads,
    retirements,
    nonTokenDeletes,
    tokenDeletes,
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
    setReceipt: (changes: { office?: string; origin?: string; kind?: string; peer?: string }) => {
      office = changes.office ?? office;
      origin = changes.origin ?? origin;
      kind = changes.kind ?? kind;
      peer = changes.peer ?? peer;
    },
    requestEnrollment,
    omitVerifiedEmail: () => {
      verified = false;
    },
    denyLogin: () => {
      connectionStatus = "failed";
    },
    holdIssuer: (path: string) => {
      const entered = barrier(),
        resume = barrier();
      heldIssuer = { path, entered, release: resume };
      return { entered: entered.promise, release: resume.resolve };
    },
    enroll: async (confirm = true) => {
      const link = await requestEnrollment();
      const url = link?.match(/https:\/\/mikan\.example\.com\/enroll\/\w+/)?.[0];
      if (url)
        await k.handlePage(
          new Request(url, {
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
    usage: (user = "one") => receipt.loginSlash(user, ""),
    nativeForget: () => receipt.loginSlash(person.user, `forget ${family}`),
    forget: async () => {
      seq++;
      command = "forget";
      return receive(actual);
    },
    work,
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
    expect(await f.openMcp()).toBeUndefined();
  },
);

async function cloudFixture() {
  const f = await fixture(undefined, undefined, undefined, "google_cloud");
  const bytes: number[] = [];
  const open = async () => {
    const grant = await f.garOwner()?.open(new AbortController().signal);
    if (!grant) throw Error("No confirmed GAR grant");
    return grant;
  };
  const read = async (
    grant?: GarGrant,
    afterWrite?: () => Promise<void>,
    signal = new AbortController().signal,
  ) =>
    (grant ?? (await open())).download({
      ...garRequest(npmRoot + "/pkg/-/pkg-1.tgz"),
      signal,
      async write(chunk) {
        bytes.push(...chunk);
        await afterWrite?.();
      },
    });
  function account() {
    const active = f.accounts.get("account-a");
    if (!active) throw Error("missing Cloud account");
    return active;
  }
  async function parkWriter() {
    const first = barrier(),
      resume = barrier();
    const done = expect(
      read(undefined, () => {
        first.resolve();
        return resume.promise;
      }),
    ).rejects.toThrow();
    await first.promise;
    return { done, release: resume.resolve };
  }
  return { ...f, bytes, open, read, account, parkWriter };
}

function garRequest(resource: string) {
  return {
    segments: resource.slice("https://".length).split("/"),
    signal: new AbortController().signal,
    method: "GET",
    beforeSend: vi.fn(async () => true),
    start: vi.fn<GarDownload["start"]>(),
    write: vi.fn<GarDownload["write"]>(async () => {}),
  } satisfies GarDownload;
}
function garReply(type?: string, length = 2, head = false) {
  const headers = new Headers({
    "content-type": "application/octet-stream",
    "content-length": String(length),
  });
  if (type) headers.set("X-OO-Connector-Content-Type", type);
  return new Response(head ? null : Uint8Array.of(1, 2), { headers });
}
async function restorePriorConsent(
  stateDir: string,
  phase: "confirmed" | "confirmation",
  override?: string,
  service = "google_cloud",
) {
  const { endpoint } = await import("./fixtures/open-connector/dispatch.js");
  const db = new DatabaseSync(join(stateDir, "personal-vault.sqlite"));
  try {
    const row = db
      .prepare(
        "SELECT scope,version,body FROM generations JOIN families USING(version) WHERE family=? AND phase=?",
      )
      .get(service, phase)!;
    const data = JSON.parse(String(row.body));
    if (phase === "confirmation") {
      delete data.garComputer;
      delete data.cloudMcp;
    }
    const body =
      override ??
      JSON.stringify(
        phase === "confirmed" ? data.slice(0, service === "google_cloud" ? 5 : 4) : data,
      );
    const payload = [
      "v2",
      "fixture-issuer",
      endpoint,
      row.scope,
      service,
      row.version,
      phase,
      body,
    ];
    const marker =
      "v2." +
      createHmac("sha256", Buffer.alloc(32, 7)).update(JSON.stringify(payload)).digest("base64url");
    db.prepare("UPDATE families SET body=?,marker=? WHERE version=?").run(
      body,
      marker,
      String(row.version),
    );
  } finally {
    db.close();
  }
}
const mcpService = "google_cloud_mcp";
const cloudRisk = /cloud-platform.*read.*writ.*IAM.*cost/i;

test("Cloud MCP checks only its local OAuth config on each side of an owner call", async () => {
  const f = await fixture(undefined, undefined, undefined, mcpService);
  f.configured.add("google_cloud");
  const query = `?service=${mcpService}&view=status`;
  await f.enroll();
  expect(f.configReads.splice(0)).toEqual([query, query]);
  expect(await f.currentPrompt()).toContain("Google Cloud MCP: linked");
  expect(f.configReads.splice(0)).toEqual([query]);
  const lease = await f.openMcp();
  if (!lease) throw Error("Missing Cloud MCP lease");
  expect(f.configReads.splice(0)).toEqual([query]);
  const hold = f.holdReply();
  const pending = lease.post(actionBody(undefined, mcpService + ".list_servers"));
  await hold.submitted;
  f.configured.delete(mcpService);
  hold.release();
  await expect(pending).rejects.toThrow("no longer verified");
  expect(f.configReads).toEqual([query, query]);
  expect(f.oc.dispatches).toEqual(["alice"]);
});

test("Cloud MCP requires fresh explicit Slack consent and pins the verified subject, alias and email", async () => {
  const f = await fixture(undefined, undefined, undefined, mcpService);
  const link = await f.enroll(false);
  expect(link).toMatch(cloudRisk);
  expect(f.notices.at(-1)).toMatch(cloudRisk);
  expect(f.notices.at(-1)).toContain("alice@example.com");
  expect(await f.openMcp()).toBeUndefined();
  const account = f.accounts.get("account-a")!;
  account.providerAccountId = "wrong";
  expect(await f.confirm()).toContain("No matching");
  account.providerAccountId = "alice";
  await f.confirm();
  expect(f.vault.loginState(f.work, mcpService)).toBe("linked");
  expect(f.cloudAccount()).toBeUndefined();
  const lease = await f.openMcp();
  if (!lease) throw Error("Missing Cloud MCP lease");
  expect(f.mintAccounts.at(-1)).toEqual([{ connectionId: "account-a", accountId: "alice" }]);
  const body = actionBody(undefined, mcpService + ".list_servers");
  await lease.post(body);
  expect(f.oc.dispatches).toEqual(["alice"]);
  account.verifiedEmail = "other@example.com";
  await expect(lease.post(body)).rejects.toThrow("retired");
  expect(f.oc.dispatches).toEqual(["alice"]);
  expect(await f.openMcp()).toBeUndefined();
});

test("Cloud MCP warns on Slack and in the browser, and discards a reply after a subject switch", async () => {
  const { f, url, submit } = await loginPrompt(mcpService);
  expect(f.messages[0]?.text).toMatch(cloudRisk);
  expect(await (await f.page(new Request(url))).text()).toMatch(cloudRisk);
  expect((await submit()).status).toBe(303);
  f.advance(2000);
  await f.poll();
  const { click } = approvalCard(f, mcpService, 1, "alice@example.com");
  for (const prompt of f.prompts)
    expect(prompt).toMatchObject({
      blocks: [{ text: { text: expect.stringMatching(cloudRisk) } }, expect.anything()],
    });
  await click();
  const lease = await f.openMcp();
  if (!lease) throw Error("Missing Cloud MCP lease");
  const hold = f.holdReply();
  const pending = lease.post(actionBody(undefined, mcpService + ".list_servers"));
  await hold.submitted;
  const config = f.holdIssuer("/api/oauth/configs");
  hold.release();
  await config.entered;
  f.accounts.get("account-a")!.providerAccountId = "changed";
  config.release();
  await expect(pending).rejects.toThrow("no longer verified");
  expect(f.oc.dispatches).toEqual(["alice"]);
});

test.each(["confirmation", "confirmed"] as const)(
  "Cloud MCP rejects legacy %s even if signed",
  async (phase) => {
    const f = await fixture(undefined, undefined, undefined, mcpService);
    await f.enroll(phase === "confirmed");
    await restorePriorConsent(f.stateDir, phase, undefined, mcpService);
    if (phase === "confirmation") expect(await f.confirm()).toContain("/pi-login google_cloud_mcp");
    expect(f.vault.loginState(f.work, mcpService)).not.toBe("linked");
    expect(await f.openMcp()).toBeUndefined();
    expect(await f.vault.requestLogin(f.work, mcpService)).toContain("button sent");
  },
);

test("Cloud MCP requires verified email and rejects non-Slack or unconfigured enrollment", async () => {
  const other = await fixture(undefined, undefined, undefined, mcpService, undefined, "telegram");
  expect(await other.requestEnrollment()).toContain("Slack");
  expect(other.starts()).toBe(0);
  const f = await fixture(undefined, undefined, undefined, mcpService);
  f.omitVerifiedEmail();
  await f.enroll();
  expect(f.notices.at(-1)).toContain("Nothing was activated");
  expect(await f.openMcp()).toBeUndefined();
  f.disable("client");
  expect(await f.requestEnrollment()).not.toContain("/enroll/");
});

test("Cloud MCP rejects an email used in place of a provider subject", async () => {
  const { f, submit } = await loginPrompt(mcpService);
  expect((await submit()).status).toBe(303);
  f.accounts.get("account-a")!.providerAccountId = "alice@example.com";
  f.advance(2000);
  await f.poll();
  expect(f.messages.at(-1)?.text).toContain("Nothing was activated");
  expect(await f.openMcp()).toBeUndefined();
});

test("Cloud MCP requires operator opt-in for prompts, activation and continued access", async () => {
  const f = await fixture(undefined, undefined, undefined, mcpService);
  f.configured.clear();
  f.configured.add("google_cloud");
  expect(await f.currentPrompt()).toContain("Google Cloud MCP: unavailable");
  expect(await f.currentPrompt()).not.toContain("For capability questions");
  expect(await f.vault.requestLogin(f.work, mcpService)).toContain(
    "Google Cloud MCP is not configured",
  );
  expect(f.prompts).toHaveLength(0);
  f.configured.add(mcpService);
  await f.enroll(false);
  f.configured.delete(mcpService);
  expect(await f.confirm()).toContain("Google Cloud MCP is not configured");
  expect(await f.currentPrompt()).toContain("Google Cloud MCP: unavailable");
  expect(await f.currentPrompt()).not.toContain("For capability questions");
  expect(await f.openMcp()).toBeUndefined();
  f.configured.add(mcpService);
  await f.confirm();
  const lease = await f.openMcp();
  if (!lease) throw Error("Missing Cloud MCP lease");
  expect(await f.currentPrompt()).toContain("Google Cloud MCP: linked");
  f.configured.delete(mcpService);
  expect(await f.vault.requestLogin(f.work, mcpService)).toContain(
    "Google Cloud MCP is not configured",
  );
  expect(await f.currentPrompt()).toContain("Google Cloud MCP: unavailable");
  expect(await f.currentPrompt()).not.toContain("For capability questions");
  f.configured.add(mcpService);
  expect(await f.currentPrompt()).toContain("Google Cloud MCP: linked");
  f.configured.delete(mcpService);
  await expect(lease.post(actionBody(undefined, mcpService + ".list_servers"))).rejects.toThrow(
    "retired",
  );
  expect(f.oc.dispatches).toEqual([]);
});

test("Cloud MCP never includes an operator-linked account in an owner grant", async () => {
  const f = await fixture();
  await f.enroll();
  f.oc.accounts.push({ id: "external", alias: "external", principal: "owner" });
  f.accounts.set("external", {
    ...f.accounts.get("account-a")!,
    id: "external",
    service: mcpService,
    alias: "external",
    verifiedEmail: "owner@example.com",
  });
  const lease = await f.openMcp();
  expect(lease).toBeDefined();
  const response = await lease!.post(actionBody("external", mcpService + ".list_servers"));
  expect(await response.json()).toMatchObject({
    result: { structuredContent: { ok: false, error: { code: "connection_not_allowed" } } },
  });
});

test.each(["job", "schedule", "other office"])(
  "Cloud MCP excludes %s without retiring Sentry",
  async (mode) => {
    const f = await fixture();
    await f.enroll();
    f.useFamily(mcpService);
    f.configured.add(mcpService);
    if (mode === "other office") f.setReceipt({ office: "DM-one" });
    await f.enroll();
    expect(f.notices.at(-1)).toContain("Connected to google_cloud_mcp");
    const run =
      mode === "job"
        ? await f.registeredJob()
        : mode === "schedule"
          ? await f.registeredPeriodic()
          : f.work;
    expect(await f.openMcp(run)).toBeDefined();
    expect(f.mintAccounts.at(-1)).toEqual([
      { connectionId: "account-a", accountId: "alice@example.com" },
    ]);
  },
);

test("a signed pre-computer Cloud link keeps metadata access but requires fresh DM consent for downloads", async () => {
  const f = await cloudFixture();
  await f.enroll();
  await restorePriorConsent(f.stateDir, "confirmed");
  expect(f.garOwner()).toBeUndefined();
  expect(f.cloudAccount()).toMatchObject({ account: "account-a", computerReads: false });
  expect(
    await f.vault.readCloudRepository(f.work, repository, new AbortController().signal, () => true),
  ).toEqual({ name: repository, format: "NPM" });
  expect(f.vault.loginState(f.work, "google_cloud")).not.toBe("linked");
  expect(await f.vault.requestLogin(f.work, "google_cloud")).toContain("button sent");
  expect(f.garOwner()).toBeUndefined();
  expect((await loginPage(f).submit()).status).toBe(303);
  f.advance(2000);
  await f.poll();
  await f.confirm();
  expect(f.cloudAccount()?.computerReads).toBe(true);
  await f.read();
  expect(f.bytes).toEqual([1, 2]);
});
test("a signed pre-computer Slack Cloud confirmation cannot grant access, and a new login need not wait for expiry", async () => {
  const f = await cloudFixture();
  await f.enroll(false);
  await restorePriorConsent(f.stateDir, "confirmation");
  expect(await f.confirm()).toContain("/pi-login google_cloud");
  expect(f.cloudAccount()).toBeUndefined();
  expect(f.garOwner()).toBeUndefined();
  expect(await f.vault.requestLogin(f.work, "google_cloud")).toContain("button sent");
});

test("a Telegram Cloud login remains linked without Slack computer consent or a new login offer", async () => {
  const f = await fixture(undefined, undefined, undefined, "google_cloud", undefined, "telegram");
  await f.enroll(false);
  expect(f.notices.at(-1)).not.toContain("DM computer");
  expect(f.vault.loginState(f.work, "google_cloud")).toBe("waiting for account confirmation");
  await f.confirm();
  expect(f.vault.loginState(f.work, "google_cloud")).toBe("linked");
  expect(f.cloudAccount()).toMatchObject({ account: "account-a", computerReads: false });
  expect(f.garOwner()).toBeUndefined();
  await expect(f.vault.requestLogin(f.work, "google_cloud")).rejects.toThrow(
    "No verified Slack login request",
  );
  expect(f.prompts).toHaveLength(0);
});

test("only the verified Slack computer can open a confirmed GAR generation with the local download roots", async () => {
  const f = await cloudFixture();
  await f.enroll(false);
  expect(f.garOwner()).toBeUndefined();
  expect(f.notices.at(-1)).toContain("every process on this DM computer");
  expect(f.notices.at(-1)).toContain("Cached packages may remain after you unlink");
  await f.confirm();
  expect(f.vault.garOwnerFor(f.work)).toBeUndefined();
  f.configured.add(mcpService);
  const owner = f.garOwner()!;
  const signal = new AbortController().signal;
  const grant = (await owner.open(signal))!;
  expect(grant.roots).toEqual([npmRoot, pyRoot]);
  expect(f.configReads).toEqual(["?service=google_cloud"]);
  for (const path of [
    npmRoot + "-read/pkg",
    npmRoot + "/../pkg",
    npmRoot + "/@bound%252fname",
    pyRoot + "/simple/pkg?x/",
  ])
    await expect(grant.download(garRequest(path))).rejects.toThrow();
  expect(f.mintAccounts).toEqual([]);
  for (const roots of [
    "",
    npmRoot + "/",
    npmRoot + "\nhttps://example.com/acme-project/repo",
    npmRoot + "?q=x",
  ]) {
    f.gar.roots = roots;
    expect(await owner.open(signal)).toBeUndefined();
  }
  f.gar.roots = npmRoot;
  f.sibling();
  expect(await owner.open(signal)).toBeUndefined();
  await expect(grant.download(garRequest(npmRoot + "/pkg"))).rejects.toThrow();
  expect(f.gar.sent).toEqual([]);
});
test("a denied GAR projection cannot borrow a later peer check before its first open", async () => {
  const f = await cloudFixture();
  await f.enroll();
  const denied = vi.fn(async () => false);
  const valid = vi.fn(async () => true);
  const first = f.garOwner(denied)!;
  const second = f.garOwner(valid)!;
  const signal = new AbortController().signal;
  expect(await first.open(signal)).toBeUndefined();
  expect(denied).toHaveBeenCalledOnce();
  expect(valid).not.toHaveBeenCalled();
  expect(await second.open(signal)).toBeDefined();
  expect(f.mintAccounts).toEqual([]);
});

test("GAR projections share a generation lifetime, never each other’s admission", async () => {
  const f = await cloudFixture();
  await f.enroll();
  const first = vi.fn(async () => true);
  const second = vi.fn(async () => true);
  const owner = f.garOwner(first)!;
  const req = garRequest(pyRoot + "/files/pkg.whl");
  const opening = owner.open(req.signal);
  const other = f.garOwner(second)!;
  expect(other).not.toBe(owner);
  const old = (await opening)!;
  const fresh = (await other.open(req.signal))!;
  expect(old.signal).toBe(fresh.signal);
  first.mockResolvedValue(false);
  await expect(old.download(req)).rejects.toThrow();
  expect(f.mintAccounts).toEqual([]);
  expect(req.beforeSend).not.toHaveBeenCalled();
  await fresh.download(req);
  expect(first).toHaveBeenCalledTimes(2);
  expect(second).toHaveBeenCalledTimes(3);
  expect(f.gar.sent).toHaveLength(1);
  await f.forget();
  expect(old.signal.aborted).toBe(true);
  expect(fresh.current()).toBe(false);
});

test("only overlapping peer lookups share a flight; engine stamps and later lookups stay independent", async () => {
  const f = await cloudFixture();
  await f.enroll();
  const verify = vi.fn(async () => true);
  const grant = (await f.garOwner(verify)!.open(new AbortController().signal))!;
  const stale = garRequest(pyRoot + "/files/old.whl");
  const active = garRequest(pyRoot + "/files/pkg.whl");
  stale.beforeSend.mockResolvedValue(false);
  verify.mockClear().mockImplementation(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    return true;
  });
  await Promise.all([expect(grant.download(stale)).rejects.toThrow(), grant.download(active)]);
  expect(verify).toHaveBeenCalledTimes(2);
  expect(stale.beforeSend).toHaveBeenCalledTimes(1);
  expect(active.beforeSend).toHaveBeenCalledTimes(2);
  expect(f.mintAccounts).toHaveLength(1);
  verify.mockRejectedValueOnce(Error("peer unavailable")).mockResolvedValueOnce(false);
  await expect(grant.download(active)).rejects.toThrow("peer unavailable");
  await expect(grant.download(active)).rejects.toThrow();
  expect(verify).toHaveBeenCalledTimes(4);
  expect(f.gar.sent).toHaveLength(1);
});

test("GAR preserves raw paths, content type, HEAD and errors but not upstream error bodies", async () => {
  const f = await cloudFixture();
  await f.enroll();
  const grant = (await f.garOwner()!.open(new AbortController().signal))!;
  for (const [path, type] of [
    [npmRoot + "/@bound%2fname", "application/json"],
    [npmRoot + "/@bound%2Fname", "application/vnd.npm.install-v1+json"],
    [pyRoot + "/simple/my-lib/", "text/html"],
    [pyRoot + "/simple/my-lib/", "application/vnd.pypi.simple.v1+json"],
    [pyRoot + "/files/pkg.whl", undefined],
    [npmRoot + "/pkg/-/pkg-1.tgz", undefined],
  ] as const) {
    const req = garRequest(path);
    f.download.mockReturnValueOnce(garReply(type));
    await grant.download(req);
    expect(req.start).toHaveBeenCalledWith(type ?? "application/octet-stream", 2);
    expect(req.write).toHaveBeenCalledTimes(1);
    expect(req.beforeSend).toHaveBeenCalledTimes(2);
    expect(f.gar.sent.at(-1)).toBe(
      "GET /v1/download/google_cloud/account-a/" + req.segments.join("/"),
    );
  }
  const req = garRequest(pyRoot + "/files/pkg.whl");
  f.download.mockReturnValueOnce(garReply(undefined, 42, true));
  await grant.download({ ...req, method: "HEAD" });
  expect(req.start).toHaveBeenCalledWith("application/octet-stream", 42);
  expect(f.gar.sent.at(-1)).toMatch(/^HEAD /);
  f.download.mockReturnValueOnce(new Response("upstream failure", { status: 404 }));
  expect(await grant.download(req)).toBe(404);
  expect(req.start).toHaveBeenCalledTimes(1);
  expect(req.write).not.toHaveBeenCalled();
  expect(await f.tokenIds()).toEqual([]);
});
test("GAR checks cancellation and pins the provider even after final verification", async () => {
  const f = await cloudFixture();
  await f.enroll();
  const owner = f.garOwner()!;
  const req = garRequest(pyRoot + "/files/pkg.whl");
  expect(await owner.open(AbortSignal.abort())).toBeUndefined();
  const grant = (await owner.open(req.signal))!;
  await expect(grant.download({ ...req, signal: AbortSignal.abort() })).rejects.toThrow();
  expect(f.mintAccounts).toEqual([]);
  req.beforeSend.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
    f.account().providerAccountId = "bob";
    return true;
  });
  expect(await grant.download(req)).toBe(403);
  expect(req.start).not.toHaveBeenCalled();
  expect(req.write).not.toHaveBeenCalled();
  expect(await owner.open(req.signal)).toBeUndefined();
  expect(await f.tokenIds()).toEqual([]);
  await f.close();
  expect(grant.signal.aborted).toBe(true);
});
test("GAR metadata needs the OC-validated MIME and bounded length before sending headers", async () => {
  const f = await cloudFixture();
  await f.enroll();
  const grant = (await f.garOwner()!.open(new AbortController().signal))!;
  const req = garRequest(pyRoot + "/simple/name/");
  for (const response of [
    garReply(),
    garReply("application/json"),
    garReply("text/html", 8 * 1024 * 1024 + 1),
  ]) {
    f.download.mockReturnValueOnce(response);
    await expect(grant.download(req)).rejects.toThrow();
  }
  expect(req.start).not.toHaveBeenCalled();
  expect(await f.tokenIds()).toEqual([]);
});
test("GAR refuses stale peer, provider and generation, and aborts a blocked writer on unlink", async () => {
  const f = await cloudFixture();
  await f.enroll();
  const owner = f.garOwner()!;
  const grant = (await owner.open(new AbortController().signal))!;
  const req = garRequest(pyRoot + "/files/pkg.whl");
  req.beforeSend.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(grant.download(req)).rejects.toThrow();
  const account = f.account();
  account.verifiedEmail = "changed@example.com";
  await expect(grant.download(req)).rejects.toThrow();
  expect(f.gar.sent).toEqual([]);
  await f.enroll();
  expect(grant.signal.aborted).toBe(true);
  expect(grant.current()).toBe(false);
  expect(await owner.open(req.signal)).toBeUndefined();
  const fresh = (await f.garOwner()!.open(req.signal))!;
  const first = barrier();
  const resume = barrier();
  req.write.mockImplementationOnce(async () => {
    first.resolve();
    await resume.promise;
  });
  const done = expect(fresh.download(req)).rejects.toThrow();
  await first.promise;
  await f.forget();
  await done;
  resume.resolve();
  expect(fresh.signal.aborted).toBe(true);
  await expect(fresh.download(req)).rejects.toThrow();
  expect(f.gar.sent).toHaveLength(1);
  expect(await f.tokenIds()).toEqual([]);
});

test("forget during Cloud resolution retires only that DM, even after same-account reconnection", async () => {
  const f = await fixture(undefined, undefined, undefined, "google_cloud");
  f.overlapAliases();
  await f.enroll();
  f.asOwner("two");
  await f.enroll();
  const second = await f.anotherOwner();
  const read = (work: object) =>
    f.vault.readCloudRepository(work, repository, new AbortController().signal, () => true);
  f.asOwner("one");
  const hold = f.holdIssuer("/v1/connections/by-id/account-a");
  const retired = expect(read(f.work)).rejects.toThrow();
  try {
    await hold.entered;
    await f.forget();
    expect(await read(second)).toEqual({ name: repository, format: "PYTHON" });
  } finally {
    hold.release();
    await retired;
  }
  expect(f.reads).toEqual(["bob"]);
  await f.enroll();
  const active = f.accounts.get("account-a")!;
  f.accounts.set(active.id, { ...active, status: "reauth_required" });
  await expect(read(f.work)).rejects.toThrow();
  f.accounts.set(active.id, { ...active, providerAccountId: "bob" });
  await expect(read(f.work)).rejects.toThrow();
  await f.enroll();
  expect(await read(f.work)).toEqual({ name: repository, format: "NPM" });
  expect(f.reads).toEqual(["bob", "alice"]);
  expect(f.mintAccounts).toEqual([undefined, undefined]);
  expect(await f.tokenIds()).toEqual([]);
});

test("GAR rejects unrelated work, owner and office even after DM confirmation", async () => {
  const f = await cloudFixture();
  await f.enroll();
  expect(f.vault.garOwnerFor(await f.anotherOwner())).toBeUndefined();
  f.setReceipt({ office: "dm-two" });
  expect(f.garOwner()).toBeUndefined();
  f.asOwner("two");
  f.setReceipt({ office: "dm-one" });
  expect(f.garOwner()).toBeUndefined();
  expect(f.download).not.toHaveBeenCalled();
  expect(f.tokenDeletes).toHaveLength(0);
});

test("a login awaiting its provider pauses GAR reads before mint and between chunks", async () => {
  const f = await cloudFixture();
  await f.enroll();
  const approved = await f.open();
  const parked = await f.parkWriter();
  f.useFamily("sentry");
  const link = await f.requestEnrollment();
  if (!link) throw Error("No login link");
  await f.page(
    new Request(link, {
      method: "POST",
      headers: {
        origin: "https://mikan.example.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "",
    }),
  );
  parked.release();
  await parked.done;
  expect(f.bytes).toEqual([1]);
  expect(await f.tokenIds()).toEqual([]);
  const revoked = f.tokenDeletes.length;
  await expect(f.read(approved)).rejects.toThrow("Unapproved download");
  expect(f.cloudAccount()).toBeUndefined();
  expect(f.download).toHaveBeenCalledTimes(1);
  expect(f.tokenDeletes).toHaveLength(revoked);
});

test("cancelling a GAR request retires its stream before the next chunk", async () => {
  const f = await cloudFixture();
  await f.enroll();
  const grant = await f.open();
  const controller = new AbortController();
  const first = barrier(),
    resume = barrier();
  const done = expect(
    f.read(
      grant,
      () => {
        first.resolve();
        return resume.promise;
      },
      controller.signal,
    ),
  ).rejects.toThrow();
  await first.promise;
  controller.abort();
  await done;
  expect(grant.current()).toBe(true);
  expect(await f.tokenIds()).toEqual([]);
  resume.resolve();
  expect(f.bytes).toEqual([1]);
});

test("Cloud download rejects a registered job even after the owner confirms", async () => {
  const f = await cloudFixture();
  await f.enroll();
  expect(f.vault.garOwnerFor(await f.registeredJob())).toBeUndefined();
  expect(f.download).not.toHaveBeenCalled();
  expect(f.tokenDeletes).toHaveLength(0);
});

test.each([
  { verifiedEmail: "renamed@example.com" },
  { verifiedEmail: undefined },
  { verifiedEmail: "bad address" },
  { alias: "other" },
  { providerAccountId: "another-subject" },
  { status: "reauth_required" },
  { scope: "p2:" + "0".repeat(64) },
])("Cloud download rejects stale or missing evidence #%# before mint", async (change) => {
  const f = await cloudFixture();
  await f.enroll();
  const grant = await f.open();
  Object.assign(f.account(), change);
  await expect(f.read(grant)).rejects.toThrow();
  expect(f.download).not.toHaveBeenCalled();
  expect(f.tokenDeletes).toHaveLength(0);
  expect(await f.tokenIds()).toEqual([]);
});

test.each(["forget", "principal change", "verified email change"])(
  "Cloud %s during mint prevents dispatch",
  async (change) => {
    const f = await cloudFixture();
    await f.enroll();
    const hold = f.holdMint(false);
    const done = expect(f.read()).rejects.toThrow();
    await hold.entered;
    let forget: ReturnType<typeof f.forget> | undefined;
    try {
      expect(await f.tokenIds()).toHaveLength(1);
      if (change === "forget") forget = f.forget();
      else if (change === "principal change") f.account().providerAccountId = "replacement";
      else f.account().verifiedEmail = "renamed@example.com";
    } finally {
      hold.release();
    }
    await done;
    if (forget) expect(await forget).toContain("can no longer use");
    expect(f.download).not.toHaveBeenCalled();
    expect(f.bytes).toEqual([]);
    expect(f.tokenDeletes).toHaveLength(1);
    expect(await f.tokenIds()).toEqual([]);
  },
);

test.each(["forget", "relogin"])(
  "Cloud %s retires a stream before the next chunk",
  async (change) => {
    const f = await cloudFixture();
    await f.enroll();
    const parked = await f.parkWriter();
    try {
      if (change === "forget") expect(await f.forget()).toContain("can no longer use");
      else await f.enroll();
      expect(await f.tokenIds()).toEqual([]);
    } finally {
      parked.release();
      await parked.done;
    }
    expect(f.bytes).toEqual([1]);
    if (change === "forget") await expect(f.read()).rejects.toThrow();
    else {
      await f.read();
      expect(f.bytes).toEqual([1, 1, 2]);
    }
    expect(await f.tokenIds()).toEqual([]);
  },
);

test("vault close reports a failed Cloud revoke even while a GitHub revoke is pending", async () => {
  const f = await cloudFixture();
  await f.enroll();
  f.useFamily("github");
  await f.enroll();
  const grant = await f.computer()?.grant();
  if (!grant) throw Error("missing GitHub grant");
  const github = parkComputer(grant);
  await github.dispatched;
  const [id] = await f.tokenIds();
  const deletion = f.holdIssuer(`/api/runtime-tokens/${id}`);
  const cloud = await f.parkWriter();
  f.rejectRevoke();
  const closing = f.close().catch((error: unknown) => error);
  try {
    await deletion.entered;
    await cloud.done;
  } finally {
    deletion.release();
    cloud.release();
    github.release();
    await github.result;
  }
  const failure = await closing;
  expect(f.bytes).toEqual([1]);
  const remaining = await f.tokenIds();
  expect(remaining).toHaveLength(1);
  expect(remaining).not.toContain(id);
  await f.reopenIssuer();
  expect(await f.tokenIds()).toEqual([]);
  expect(failure).toBeInstanceOf(AggregateError);
  if (failure instanceof AggregateError)
    expect(failure.errors).toContainEqual(Error("Personal vault download lease revocation failed"));
});

test("Google Cloud stays out of owner MCP before and after DM confirmation", async () => {
  const f = await fixture(undefined, undefined, undefined, "google_cloud");
  f.oc.settings.apps = (scope) => [
    {
      id: "account-a",
      service: "google_cloud",
      alias: "alice",
      providerAccountId: "alice@example.com",
      scope,
      status: "active",
      authType: "oauth2",
    },
  ];
  expect(await f.openMcp()).toBeUndefined();
  await f.enroll();
  expect(await f.openMcp()).toBeUndefined();
  expect(await f.tokenIds()).toEqual([]);
});

test("owner discovery cannot silently replace the verified connection alias", async () => {
  const f = await fixture();
  await f.enroll();
  const active = f.accounts.get("account-a")!;
  f.oc.settings.apps = () => [{ ...active, alias: "other" }];
  expect(await f.openMcp()).toBeUndefined();
  expect(await f.tokenIds()).toEqual([]);
});

test.each(["unopened", "confirmation", "denied", "unverified"])(
  "Cloud login (%s) cannot disable a confirmed Sentry connection indefinitely",
  async (stage) => {
    const f = await fixture(undefined, 2_000_000);
    await f.enroll();
    const first = await f.openMcp();
    expect(first).toBeDefined();
    await first!.revoke();
    f.useFamily("google_cloud");
    if (stage === "unopened") await f.requestEnrollment();
    else {
      if (stage === "denied") f.denyLogin();
      if (stage === "unverified") f.omitVerifiedEmail();
      await f.enroll(false);
    }
    if (stage === "confirmation" || stage === "unopened") expect(await f.openMcp()).toBeUndefined();
    f.advance(86400000);
    await f.poll();
    const resumed = await f.openMcp();
    expect(resumed).toBeDefined();
    await resumed!.revoke();
    expect(f.cloudAccount()).toBeUndefined();
    await f.close();
    const next = await fixture(undefined, 2_000_000, {
      stateDir: f.stateDir,
      signingKey: Buffer.alloc(32, 7),
      accounts: f.accounts,
    });
    next.advance(86400000);
    const afterRestart = await next.openMcp();
    expect(afterRestart).toBeDefined();
    await afterRestart!.revoke();
    expect(next.cloudAccount()).toBeUndefined();
  },
);

test.each(["null", "{", '{"until":0}'])(
  "a signed but invalid confirmation (%s) never counts as expired",
  async (body) => {
    const f = await fixture();
    await f.enroll();
    f.useFamily("google_cloud");
    await f.enroll(false);
    await restorePriorConsent(f.stateDir, "confirmation", body);
    f.advance(86400000);
    expect(await f.openMcp()).toBeUndefined();
    expect(f.cloudAccount()).toBeUndefined();
  },
);

test("an expired Sentry confirmation never falls back to another DM's binding", async () => {
  const f = await fixture();
  await f.enroll();
  f.useFamily("gmail");
  await f.enroll();
  f.setReceipt({ office: "other-dm" });
  f.useFamily("sentry");
  await f.enroll(false);
  expect(await f.openMcp()).toBeUndefined();
  f.advance(86400000);
  await f.poll();
  const client = await f.openMcp();
  expect(client).toBeDefined();
  await client!.revoke();
  expect(f.mintAccounts.at(-1)).toEqual([
    expect.objectContaining({ connectionId: "gmail-account-a" }),
  ]);
});

test("Cloud consent pauses owner MCP; stale confirmed Cloud access does not block Sentry", async () => {
  const f = await fixture(undefined, undefined, undefined, "google_cloud");
  await f.enroll();
  f.useFamily("sentry");
  await f.enroll();
  f.useFamily("google_cloud");
  const client = await f.openMcp();
  if (!client) throw Error("missing Sentry client");
  const action = (actionId: string, connectionName: string) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "execute_action", arguments: { actionId, connectionName, input: {} } },
    });
  for (const connection of ["account-a", "sentry-account-a"]) {
    const reply = await client.post(action("google_cloud.future_write", connection));
    expect(await reply.json()).toMatchObject({
      result: { structuredContent: { ok: false, error: { code: "action_blocked" } } },
    });
  }
  await client.post(action("example.write", "account-a"));
  expect(f.oc.dispatches).toEqual([]);
  const cloud = f.accounts.get("account-a")!;
  f.accounts.set(cloud.id, { ...cloud, status: "reauth_required" });
  const read = action("sentry.list_organization_integrations", "sentry-account-a");
  await client.post(read);
  await f.enroll(false);
  expect(await f.openMcp()).toBeUndefined();
  await expect(client.post(read)).rejects.toThrow();
  await f.forget();
  const reopened = await f.openMcp();
  if (!reopened) throw Error("missing Sentry client after Cloud disconnect");
  await reopened.post(read);
  expect(f.oc.dispatches).toEqual(["alice", "alice"]);
  await reopened.revoke();
  expect(await f.tokenIds()).toEqual([]);
});

test.each([
  "sentry",
  "gmail",
  "googledrive",
  "googlecalendar",
  "googlechat",
  "googledocs",
  "googleforms",
  "googlemeet",
  "googlesheets",
  "googleslides",
  "googletasks",
])("%s needs a confirmed DM login even if OC already has an active account", async (service) => {
  const f = await fixture();
  f.oc.settings.apps = (scope) => [
    {
      id: "account-a",
      scope,
      alias: "alice",
      providerAccountId: "alice@example.com",
      service,
      status: "active",
      authType: "oauth2",
    },
  ];
  expect(await f.openMcp()).toBeUndefined();
  expect(await f.tokenIds()).toEqual([]);
});

test.each([
  { authType: "custom_credential" },
  { providerAccountId: "other@example.com" },
  { alias: "different" },
  { service: "sentry" },
])("confirmed Workspace access rejects a changed OC binding %j", async (change) => {
  const f = await fixture(undefined, undefined, undefined, "gmail");
  await f.enroll();
  const account = f.accounts.get("account-a")!;
  f.accounts.set(account.id, { ...account, ...change });
  expect(await f.openMcp()).toBeUndefined();
});

test.each([
  null,
  {},
  { RuntimeTokenSummary: { properties: { expectedAccounts: { type: "array" } } } },
])(
  "without a complete account contract no owner execution mint is attempted (%#)",
  async (schemas) => {
    const f = await fixture(
      undefined,
      undefined,
      undefined,
      "gmail",
      undefined,
      undefined,
      schemas,
    );
    await f.enroll();
    await expect(f.openMcp()).rejects.toThrow(/expectedAccounts/);
    expect(f.mintAccounts).toEqual([undefined]);
    expect(await f.tokenIds()).toEqual([]);
    await f.closeWork();
  },
);

test("an issuer advertising only ID grants warns at login and does not mint a pinned execution grant", async () => {
  const legacy = { properties: { allowedConnections: { type: "array" } } };
  const f = await fixture(undefined, undefined, undefined, "sentry", undefined, undefined, {
    RuntimeTokenCreateRequest: legacy,
    RuntimeTokenSummary: legacy,
  });
  await f.enroll();
  await expect(f.openMcp()).rejects.toThrow(/expectedAccounts/);
  expect(f.mintAccounts).toEqual([undefined]);
  expect(await f.tokenIds()).toEqual([]);
  expect(await f.usage()).toContain("OpenConnector upgrade");
  await f.forget();
  f.useFamily("github");
  await f.enroll();
  expect(await f.openMcp()).toBeDefined();
});

test("a mixed owner mint pins only signed Workspace and Sentry subjects, not app listing identities", async () => {
  const f = await fixture();
  await f.enroll();
  for (const service of ["gmail", "github", "google_cloud", "custom_oauth"]) {
    f.useFamily(service);
    await f.enroll();
  }
  const first = f.accounts.get("account-a")!;
  f.accounts.set("external", {
    ...first,
    id: "external",
    service: "metabase",
    authType: "api_key",
  });
  f.oc.settings.apps = (scope) =>
    [...f.accounts.values()]
      .filter((a) => a.scope === scope)
      .map(({ id, alias, service, status, authType }) => ({
        id,
        alias,
        scope,
        service,
        status,
        authType,
        providerAccountId: "listing-only",
      }));
  const lease = await f.openMcp();
  if (!lease) throw Error("Missing mixed owner grant");
  expect(f.mintAccounts).toEqual([
    undefined,
    [
      { connectionId: "account-a", accountId: "alice@example.com" },
      { connectionId: "gmail-account-a", accountId: "alice@example.com" },
    ],
  ]);
  for (const id of ["github-account-a", "custom_oauth-account-a"]) {
    const result = await lease.post(actionBody(id, "example.read"));
    expect(await result.json()).toMatchObject({ result: { structuredContent: { ok: true } } });
  }
  await lease.revoke();
});

test.each([
  ["omitted", undefined],
  ["empty", []],
  ["null", null],
  [
    "duplicate",
    Array.from({ length: 2 }, () => ({
      connectionId: "account-a",
      accountId: "alice@example.com",
    })),
  ],
  ["wrong subject", [{ connectionId: "account-a", accountId: "other@example.com" }]],
  ["wrong connection", [{ connectionId: "account-b", accountId: "alice@example.com" }]],
  ["extra fields", [{ connectionId: "account-a", accountId: "alice@example.com", extra: true }]],
] as const)(
  "expectedAccounts echo %s revokes before any MCP post and never retries",
  async (_case, echo) => {
    const f = await fixture();
    await f.enroll();
    f.changeEcho.mockReturnValue(echo);
    await expect(f.openMcp()).rejects.toThrow(/expectedAccounts/);
    expect(f.changeEcho).toHaveBeenCalledOnce();
    expect(f.mintAccounts).toHaveLength(2);
    expect(f.mcpSinceMint()).toBe(0);
    expect(f.tokenDeletes).toHaveLength(2);
    expect(await f.tokenIds()).toEqual([]);
    expect(f.oc.dispatches).toEqual([]);
  },
);

test.each([" leading space", "界".repeat(90)])(
  "invalid pin #%# cannot create an uncertain owner mint",
  async (principal) => {
    const f = await fixture();
    f.oc.accounts[0] = { ...f.oc.accounts[0]!, principal };
    await f.enroll();
    await expect(f.openMcp()).rejects.toThrow(/expectedAccounts/);
    expect(f.mintAccounts).toEqual([undefined]);
    expect(await f.tokenIds()).toEqual([]);
  },
);

test("a missing pin echo cannot mask an issuer scope mismatch", async () => {
  const f = await fixture();
  await f.enroll();
  f.changeEcho.mockImplementation((_echo, record) => {
    record.scope = "other";
    return undefined;
  });
  await expect(f.openMcp()).rejects.toThrow("did not issue the requested scoped token");
  expect(f.mcpSinceMint()).toBe(0);
  expect(await f.tokenIds()).toEqual([]);
  await expect(f.closeWork()).rejects.toThrow("did not issue the requested scoped token");
});

test("failed cleanup of a refused account pin stays uncertain until reconciliation", async () => {
  const f = await fixture();
  await f.enroll();
  f.changeEcho.mockImplementation(() => {
    f.rejectRevoke();
    return undefined;
  });
  await expect(f.openMcp()).rejects.toThrow(/revocation is unconfirmed/);
  expect(f.mcpSinceMint()).toBe(0);
  expect(f.mintAccounts).toHaveLength(2);
  expect(await f.tokenIds()).toHaveLength(1);
  await expect(f.closeWork()).rejects.toThrow(/revocation is unconfirmed/);
  await f.reopenIssuer();
  expect(await f.tokenIds()).toEqual([]);
});

test.each(["gmail", "sentry", "google_cloud"])(
  "a stale app listing cannot turn a confirmed %s ID into an unmanaged grant",
  async (service) => {
    const f = await fixture(undefined, undefined, undefined, service);
    await f.enroll();
    const active = f.accounts.get("account-a")!;
    f.oc.settings.apps = () => [{ ...active, service: "company_fixture" }];
    f.accounts.set(active.id, { ...active, providerAccountId: "other" });
    expect(await f.openMcp()).toBeUndefined();
    expect(await f.tokenIds()).toEqual([]);
  },
);

test.each(["first", "last"])(
  "a matching and conflicting app with the same ID cannot be granted together (conflict %s)",
  async (order) => {
    const f = await fixture();
    await f.enroll();
    const active = f.accounts.get("account-a")!;
    const conflict = { ...active, service: "company_fixture" };
    f.oc.settings.apps = () => (order === "first" ? [conflict, active] : [active, conflict]);
    expect(await f.openMcp()).toBeUndefined();
    expect(await f.tokenIds()).toEqual([]);
  },
);

test.each(["sentry", "gmail", "googledrive", "googlecalendar", "googledocs", "googlesheets"])(
  "%s owner MCP isolates identical aliases and retires forgotten access",
  async (service) => {
    const f = await fixture(undefined, undefined, undefined, service);
    expect(await f.openMcp()).toBeUndefined();
    f.overlapAliases();
    await f.enroll(false);
    expect(await f.openMcp()).toBeUndefined();
    await f.confirm();
    expect(await f.openMcp(await f.anotherOwner())).toBeUndefined();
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
            arguments: {
              actionId: "example.write",
              connectionName: alias,
              scope,
              input: { scope },
            },
          },
        }),
      );
    const foreign = f.accounts.get("account-b")!.scope;
    await call(a, "shared", foreign);
    await call(b, "shared");
    await call(a, "account-b", foreign);
    await call(b, "account-a");
    expect(f.oc.dispatches).toEqual(["alice", "bob"]);
    expect(await f.nativeForget()).toBe(
      `Mikan can no longer use ${service} for you. The account connection still exists in your team’s OpenConnector. Ask the operator if you want it removed.`,
    );
    expect(f.accounts.size).toBe(2);
    await expect(call(b, "shared")).rejects.toThrow();
    expect(f.nonTokenDeletes).toEqual([]);
    await call(a, "shared");
    expect(f.oc.dispatches).toEqual(["alice", "bob", "alice"]);
    await f.close();
    const next = await fixture(
      undefined,
      undefined,
      {
        stateDir: f.stateDir,
        signingKey: Buffer.alloc(32, 7),
        accounts: f.accounts,
      },
      service,
    );
    next.overlapAliases();
    const reopened = await next.openMcp();
    expect(reopened).toBeDefined();
    await call(reopened!, "shared");
    expect(next.oc.dispatches).toEqual(["alice"]);
    expect(await next.openMcp(await next.anotherOwner())).toBeUndefined();
    expect(next.retirements).toEqual([]);
  },
);

async function ownerAction(service: string) {
  const f = await fixture(undefined, undefined, undefined, service);
  await f.enroll();
  const lease = await f.openMcp();
  if (!lease) throw Error("Missing owner client");
  const client = await connectOwnerMcp(lease);
  onTestFinished(client.close);
  const action = client.tools.find((t) => t.name === "mcp__owner__execute_action");
  if (!action) throw Error("Missing owner action");
  const active = f.accounts.get("account-a")!;
  const call = (actionId: string) =>
    runTestTool(action, { actionId, connectionName: active.alias, input: {}, label: "Call" });
  return { f, active, call };
}

test("an uncertain Sentry write retires the client without replay on reconnect", async () => {
  const { f, call } = await ownerAction("sentry");
  f.loseAck();
  await expect(call("example.write")).rejects.toThrow();
  expect(await f.tokenIds()).toEqual([]);
  await f.enroll();
  expect(await f.openMcp()).toBeDefined();
  expect(f.writes).toHaveLength(1);
  expect(f.oc.dispatches).toEqual(["alice"]);
});

test.each(["gmail", "sentry"])(
  "%s reports only confirmed reauth, then reconnects without repeating the failed action",
  async (service) => {
    const { f, active, call } = await ownerAction(service);
    f.actionFailure.mockReturnValueOnce("oauth_token_refresh_failed").mockImplementationOnce(() => {
      f.accounts.set(active.id, { ...active, status: "reauth_required" });
      return "oauth_reauth_required";
    });
    const transient = await call(`${service}.read`);
    expect(transient.isError).toBe(true);
    expect(JSON.stringify(transient)).not.toContain("private provider detail");
    expect(f.messages).toEqual([]);
    const result = await call(`${service}.read`);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("private provider detail");
    expect(f.messages).toEqual([
      { channel: "dm-one", text: expect.stringContaining(`/pi-login ${service}`) },
    ]);
    expect(await f.openMcp()).toBeUndefined();
    await f.enroll();
    expect(await f.openMcp()).toBeDefined();
    expect(f.actionFailure).toHaveBeenCalledTimes(2);
    expect(f.oc.dispatches).toEqual([]);
  },
);

function actionBody(connectionName: unknown, actionId = "sentry.list_organization_integrations") {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "execute_action", arguments: { actionId, connectionName, input: {} } },
  });
}

test.each([null, 123, {}, "", " "])(
  "an invalid alias %j cannot dispatch or excuse reauthentication",
  async (alias) => {
    const f = await fixture();
    await f.enroll();
    const lease = await f.openMcp();
    if (!lease) throw Error("Missing owner client");
    const reply = await lease.post(actionBody(alias));
    expect(await reply.json()).toMatchObject({
      result: { structuredContent: { ok: false, error: { code: "connection_required" } } },
    });
    expect(f.actionFailure).not.toHaveBeenCalled();
    expect(f.oc.dispatches).toEqual([]);
    const active = f.accounts.get("account-a")!;
    f.accounts.set(active.id, { ...active, status: "reauth_required" });
    await expect(lease.post(actionBody(alias))).rejects.toThrow("retired");
    expect(f.actionFailure).not.toHaveBeenCalled();
    expect(await f.tokenIds()).toEqual([]);
  },
);

test.each(["gmail only", "with issuer-managed sibling"])(
  "an action cannot report an ungranted Sentry account: %s",
  async (grant) => {
    const f = await fixture(undefined, undefined, undefined, "gmail");
    await f.enroll();
    const gmail = f.accounts.get("account-a")!;
    const sibling = { ...gmail, id: "external", service: "metabase", authType: "api_key" };
    if (grant !== "gmail only") f.accounts.set(sibling.id, sibling);
    const lease = await f.openMcp();
    if (!lease) throw Error("Missing owner client");
    const call = (service: string, authType: string, action: string) => {
      const connection = { id: sibling.id, service, authType, connectionName: sibling.alias };
      const result = { content: [], structuredContent: { ok: true, connection } };
      f.oc.replies.push(Response.json({ jsonrpc: "2.0", id: 1, result }));
      return lease.post(actionBody(sibling.alias, action));
    };
    if (grant !== "gmail only") {
      const reply = await call(sibling.service, sibling.authType, "metabase.read");
      expect(await reply.json()).toMatchObject({ result: { structuredContent: { ok: true } } });
    }
    await expect(
      call("sentry", "oauth2", "sentry.list_organization_integrations"),
    ).rejects.toThrow();
    expect(await f.tokenIds()).toEqual([]);
  },
);

test.each(["success", "reauth"])(
  "a %s reply reporting another subject cannot pass a matching by-ID check",
  async (kind) => {
    const f = await fixture();
    await f.enroll();
    const lease = await f.openMcp();
    if (!lease) throw Error("Missing owner client");
    const active = f.accounts.get("account-a")!;
    const connection = {
      id: active.id,
      service: active.service,
      connectionName: active.alias,
      authType: active.authType,
      profile: { accountId: "other@example.com" },
    };
    const isError = kind === "reauth";
    const structuredContent = isError
      ? { ok: false, connection, error: { code: "oauth_reauth_required" } }
      : { ok: true, connection };
    if (isError)
      f.actionFailure.mockImplementationOnce(() => {
        f.accounts.set(active.id, { ...active, status: "reauth_required" });
        return undefined;
      });
    const rpc = { jsonrpc: "2.0", id: 1 };
    const result = { isError, content: [], structuredContent };
    f.oc.replies.push(
      new Response(`data: ${JSON.stringify({ ...rpc, result })}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      }),
    );
    await expect(lease.post(actionBody(active.alias))).rejects.toThrow();
    expect(await f.tokenIds()).toEqual([]);
    expect(f.messages).toEqual([]);
  },
);

test.each(["gmail", "sentry", "both", "wrong alias", "success"])(
  "a two-service grant checks the exact binding on a Sentry reply: %s",
  async (change) => {
    const f = await fixture();
    await f.enroll();
    f.useFamily("gmail");
    await f.enroll();
    const lease = await f.openMcp();
    if (!lease) throw Error("Missing multi-service grant");
    const sentry = f.accounts.get("account-a")!;
    const gmail = f.accounts.get("gmail-account-a")!;
    const expired = (account: FixtureAccount) =>
      f.accounts.set(account.id, { ...account, status: "reauth_required" });
    f.actionFailure.mockImplementationOnce(() => {
      if (change === "gmail" || change === "both" || change === "success") expired(gmail);
      if (change === "sentry" || change === "both" || change === "wrong alias") expired(sentry);
      return change === "success" ? undefined : "oauth_reauth_required";
    });
    const pending = lease.post(actionBody(change === "wrong alias" ? gmail.alias : sentry.alias));
    if (change === "sentry") {
      const response = await pending;
      expect(await response.json()).toMatchObject({
        result: {
          isError: true,
          structuredContent: { ok: false, error: { code: "oauth_reauth_required" } },
        },
      });
      await lease.revoke();
    } else {
      await expect(pending).rejects.toThrow();
    }
    expect(await f.tokenIds()).toEqual([]);
    expect(f.actionFailure).toHaveBeenCalledOnce();
    expect(f.oc.dispatches).toEqual(change === "success" ? ["alice"] : []);
    if (change === "both") expect(await f.openMcp()).toBeUndefined();
    else expect(await f.openMcp()).toBeDefined();
  },
);

test.each([
  ["gmail", "forget during resolution"],
  ["sentry", "forget during resolution"],
  ["gmail", "subject switch at dispatch"],
  ["sentry", "subject switch at dispatch"],
] as const)(
  "%s: %s retires only the affected DM client without replaying the action",
  async (service, change) => {
    const f = await fixture(undefined, undefined, undefined, service);
    f.overlapAliases();
    await f.enroll();
    f.asOwner("two");
    await f.enroll();
    const second = await f.anotherOwner();
    const [a, b] = await Promise.all([f.openMcp(), f.openMcp(second)]);
    if (!a || !b) throw Error("Missing owner client");
    expect(f.mintAccounts.filter(Boolean)).toEqual(
      expect.arrayContaining([
        [{ connectionId: "account-a", accountId: "alice@example.com" }],
        [{ connectionId: "account-b", accountId: "bob@example.com" }],
      ]),
    );
    const body = actionBody("shared", "example.write");
    f.asOwner("one");
    const forget = change === "forget during resolution";
    const hold = f.holdIssuer(forget ? "/v1/connections/by-id/account-a" : "/mcp");
    const pending = expect(a.post(body)).rejects.toThrow();
    await hold.entered;
    const original = f.oc.accounts[0]!;
    if (forget) await f.forget();
    else {
      const account = f.accounts.get(original.id)!;
      f.accounts.set(account.id, { ...account, providerAccountId: "other@example.com" });
      f.oc.accounts[0] = { ...original, principal: "other" };
    }
    const control = b.post(body);
    hold.release();
    await pending;
    expect(await (await control).json()).toMatchObject({
      result: { structuredContent: { data: { principal: "bob" } } },
    });
    expect(await f.tokenIds()).toHaveLength(1);
    f.oc.accounts[0] = original;
    await f.enroll();
    await expect(a.post(body)).rejects.toThrow();
    expect(f.oc.dispatches.toSorted()).toEqual(forget ? ["bob"] : ["bob", "other"]);
    const fresh = await f.openMcp();
    if (!fresh) throw Error("Missing reconnected owner");
    await fresh.post(body);
    expect(f.oc.dispatches.at(-1)).toBe("alice");
  },
);

test.each([
  ["custom_oauth", { status: "reauth_required" }],
  ["sentry", { providerAccountId: "other@example.com" }],
  ["github", { status: "reauth_required" }],
] as const)(
  "a stale active listing cannot grant or retain %s access after a status or account change",
  async (service, change) => {
    const f = await fixture(undefined, undefined, undefined, service);
    await f.enroll();
    const active = f.accounts.get("account-a")!;
    f.oc.settings.apps = (scope) => (active.scope === scope ? [active] : []);
    const client = await f.openMcp();
    if (!client) throw Error("Missing confirmed client");
    f.accounts.set(active.id, { ...active, ...change });
    expect(await f.openMcp()).toBeUndefined();
    await expect(
      client.post(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "execute_action",
            arguments: { actionId: "example.write", connectionName: active.alias, input: {} },
          },
        }),
      ),
    ).rejects.toThrow();
    expect(f.oc.dispatches).toEqual([]);
    expect(await f.tokenIds()).toEqual([]);
  },
);

test("Slack login shows a reconnect command only for the confirmed owner and exact expired account", async () => {
  const f = await fixture(undefined, undefined, undefined, "github");
  f.setReceipt({ office: "DM-one" });
  await f.enroll();
  const active = f.accounts.get("account-a")!;
  const expired = { ...active, status: "reauth_required" };
  const command = "`/pi-login github`";
  expect(await f.usage()).not.toContain(command);
  f.accounts.set(active.id, expired);
  const notice = await f.usage();
  expect(notice).toContain(command);
  expect(notice).toContain("Reconnect");
  expect(notice).not.toMatch(/alice|account-a|p2:|https:/);
  expect(await f.usage("two")).not.toContain(command);
  expect(await f.openMcp()).toBeUndefined();
  expect(f.starts()).toBe(1);
  expect(f.oc.dispatches).toEqual([]);
  for (const mismatch of [
    { alias: "different" },
    { providerAccountId: "another" },
    { scope: "other" },
    { authType: "api_key" },
    { service: "other" },
    { status: "disconnected" },
    { status: "oauth_token_refresh_failed" },
  ]) {
    f.accounts.set(active.id, { ...expired, ...mismatch });
    expect(await f.usage()).not.toContain(command);
  }
  f.accounts.delete(active.id);
  expect(await f.usage()).not.toContain(command);
  f.accounts.set(active.id, expired);
  await f.nativeForget();
  expect(await f.usage()).not.toContain(command);
});

test("forgetting a binding while Slack checks its status suppresses the stale reconnect hint", async () => {
  const f = await fixture(undefined, undefined, undefined, "github");
  f.setReceipt({ office: "DM-one" });
  await f.enroll();
  const active = f.accounts.get("account-a")!;
  f.accounts.set(active.id, { ...active, status: "reauth_required" });
  const hold = f.holdIssuer(`/v1/connections/by-id/${active.id}`);
  const pending = f.usage();
  await hold.entered;
  try {
    await f.forget();
  } finally {
    hold.release();
  }
  expect(await pending).not.toContain("`/pi-login github`");
});

test("an owner action can request one private reconnect hint only after a matching status change", async () => {
  const f = await fixture(undefined, undefined, undefined, "github");
  await f.enroll();
  const lease = await f.openMcp();
  if (!lease) throw Error("missing owner lease");
  const active = f.accounts.get("account-a")!;
  const hint = (alias = active.alias) => lease.reauth?.("github", alias);
  const hints = () => f.messages.filter((m) => m.text?.includes("/pi-login github"));
  await hint();
  const expired = { ...active, status: "reauth_required" };
  f.accounts.set(active.id, { ...expired, providerAccountId: "other" });
  await hint();
  f.accounts.set(active.id, expired);
  await hint("different");
  expect(hints()).toHaveLength(0);
  await Promise.all([hint(), hint()]);
  expect(hints()).toHaveLength(1);
  expect(hints()[0]?.channel).toBe("dm-one");
  expect(hints()[0]?.text).not.toMatch(/alice|account-a|p2:|https:/);
  expect(f.oc.dispatches).toEqual([]);
  expect(f.starts()).toBe(1);
});

test("an in-flight reconnect hint is dropped if the owner forgets the account", async () => {
  const f = await fixture(undefined, undefined, undefined, "github");
  await f.enroll();
  const lease = await f.openMcp();
  const active = f.accounts.get("account-a")!;
  f.accounts.set(active.id, { ...active, status: "reauth_required" });
  const hold = f.holdIssuer(`/v1/connections/by-id/${active.id}`);
  const pending = lease?.reauth?.("github");
  await hold.entered;
  try {
    await f.forget();
  } finally {
    hold.release();
  }
  await pending;
  expect(f.messages.some((m) => m.text?.includes("/pi-login github"))).toBe(false);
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
  expect(await f.forget()).toBe(
    `Mikan can no longer use ${other.service} for you. The account connection still exists in your team’s OpenConnector. Ask the operator if you want it removed.`,
  );
  expect(f.retirements).toEqual([]);
  expect(f.accounts.get(other.id)).toEqual(other);
});
test("a DM owner cannot link a Metabase API key, but one an operator placed in their scope reaches owner MCP unrestricted, also from personal periodic events", async () => {
  const f = await fixture(undefined, undefined, undefined, "metabase");
  f.setReceipt({ office: "DM-one" });
  expect(await f.enroll()).toContain("API-key enrollment is disabled in this DM");
  expect(await f.openMcp()).toBeUndefined();
  expect(await f.tokenIds()).toEqual([]);
  f.oc.settings.apps = (scope) => [
    {
      id: "account-a",
      scope,
      alias: "alice",
      providerAccountId: "metabase.example.com",
      service: "metabase",
      status: "active",
      authType: "api_key",
    },
  ];
  const grants = async () =>
    (
      await f.oc.fetch(new URL("/api/runtime-tokens", "http://127.0.0.1:3737"), {
        headers: { Authorization: "Bearer test-admin-canary" },
      })
    ).json();
  const unrestricted = [
    expect.objectContaining({
      allowedConnections: ["account-a"],
      allowedActions: [],
      blockedActions: ["google_cloud.*"],
    }),
  ];
  const live = await f.openMcp();
  expect(live).toBeDefined();
  expect(await grants()).toEqual(unrestricted);
  await live!.revoke();
  const scheduled = await f.openMcp(await f.registeredPeriodic());
  expect(scheduled).toBeDefined();
  expect(await grants()).toEqual(unrestricted);
  await scheduled!.revoke();
  expect(f.mintAccounts.every((pins) => pins === undefined)).toBe(true);
  expect(await f.tokenIds()).toEqual([]);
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
  const f = await fixture();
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
    const f = await fixture();
    f.setReceipt({ office: "DM-one" });
    await f.enroll();
    const live = await f.openMcp();
    expect(live).toBeDefined();
    const hold = phase === "inspection" ? f.holdSelection() : f.holdMint(false);
    const pending = f.openMcp();
    await hold.entered;
    const forget = f.nativeForget();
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
  const f = await fixture();
  f.setReceipt({ office: "DM-one" });
  await f.enroll();
  f.useFamily("github");
  await f.enroll();
  f.useFamily("sentry");
  const job = await f.registeredJob();
  const stale = await f.openMcp(job);
  expect(stale).toBeDefined();
  expect(stale?.reauth).toBeUndefined();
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
  const next = await fixture(undefined, undefined, {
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
  const f = await fixture();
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
    const f = await fixture();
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

test.each([
  { kind: "channel" },
  { origin: "history" },
  { peer: "other" },
  { office: "different-dm" },
])("nonmatching receipt %o cannot authorize this work", async (changes) => {
  const f = await fixture();
  f.setReceipt(changes);
  await f.enroll();
  expect(await f.openMcp()).toBeUndefined();
  expect(f.oc.dispatches).toEqual([]);
});
test.each(["forget", "enroll"] as const)(
  "%s is local to the owner even on restart",
  async (command) => {
    const f = await fixture();
    await f.enroll();
    f.asOwner("two");
    await f.enroll();
    f.asOwner("one");
    await f[command]();
    await f.close();
    const reopened = await fixture(undefined, undefined, {
      stateDir: f.stateDir,
      signingKey: Buffer.alloc(32, 7),
      accounts: f.accounts,
    });
    expect([...f.accounts.keys()].toSorted()).toEqual(["account-a", "account-b"]);
    expect([...f.nonTokenDeletes, ...reopened.nonTokenDeletes]).toEqual([]);
  },
);
test("an unconfirmed execution token revoke leaves another owner's login available", async () => {
  const f = await fixture();
  await f.enroll();
  expect(await f.openMcp()).toBeDefined();
  f.rejectRevoke();
  expect(await f.forget()).toMatch(/operator/i);
  const n = f.starts();
  f.asOwner("two");
  await f.enroll();
  expect(f.starts()).toBe(n + 1);
  expect(f.accounts.has("account-b")).toBe(true);
  await expect(f.closeWork()).rejects.toThrow(/revocation/);
  await f.reopenIssuer();
});
test("GitHub confirmation uses the verified connection without a profile read", async () => {
  const f = await fixture(undefined, undefined, undefined, "github");
  await f.enroll(false);
  await f.confirm();
  expect((await f.computer()!.grant())?.current()).toBe(true);
  expect(f.oc.dispatches).toEqual([]);
});
test.each(["scope", "expired", "forged", "other DM"])(
  "GitHub confirmation refuses %s",
  async (mode) => {
    const f = await fixture(undefined, undefined, undefined, "github");
    await f.enroll(false);
    if (mode === "scope") [...f.accounts.values()][0]!.scope = "p2:" + "a".repeat(64);
    if (mode === "expired") f.advance(600_001);
    if (mode === "other DM") f.asOwner("two");
    await f.confirm(mode === "forged" ? "not-the-generation" : undefined);
    expect(await f.computer()?.grant()).toBeUndefined();
  },
);
test("a computer grant requires the signed confirmed GitHub account, not a pending confirmation or forgotten binding", async () => {
  const f = await fixture(undefined, undefined, undefined, "github");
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
test("missing connector never substitutes a default", async () => {
  const f = await fixture();
  f.missing();
  await f.enroll();
  expect(await f.openMcp()).toBeUndefined();
});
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
  const next = await fixture(undefined, undefined, {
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
  const first = await fixture(undefined, undefined, {
    stateDir: root,
    signingKey: openInstallationSigningKey(root).key,
  });
  await first.enroll();
  expect(await first.openMcp()).toBeDefined();
  await first.close();

  rmSync(join(root, "installation-signing.key"));
  const reopened = openInstallationSigningKey(root);
  expect(reopened.quarantined).toBeDefined();
  expect(existsSync(join(root, "personal-vault.sqlite"))).toBe(false);

  const second = await fixture(undefined, undefined, {
    stateDir: root,
    signingKey: reopened.key,
  });
  expect(await second.openMcp()).toBeUndefined();
  await second.enroll();
  expect(await second.openMcp()).toBeDefined();
});

test("an OAuth setup reply during vault close does not record a new enrollment", async () => {
  const f = await fixture(undefined, undefined, undefined, "github");
  await f.enroll();
  const grant = (await f.computer()!.grant())!;
  const { dispatched, release, result } = parkComputer(grant);
  try {
    await dispatched;
    const [token] = await f.tokenIds();
    expect(token).toBeDefined();
    f.useFamily("sentry");
    const setup = f.holdIssuer("/v1/providers/sentry/setup");
    const enrollment = f.requestEnrollment();
    await setup.entered;
    const deletion = f.holdIssuer(`/api/runtime-tokens/${token}`);
    const closing = f.close();
    try {
      await deletion.entered;
      setup.release();
      const reply = await enrollment;
      const db = new DatabaseSync(join(f.stateDir, "personal-vault.sqlite"));
      try {
        expect(db.prepare("SELECT family FROM generations ORDER BY family").all()).toEqual([
          { family: "github" },
        ]);
      } finally {
        db.close();
      }
      expect(f.starts()).toBe(1);
      expect(reply).toBeUndefined();
    } finally {
      setup.release();
      deletion.release();
      await closing;
    }
  } finally {
    release();
    await result;
  }
});

test("vault shutdown refuses new computer grants from cached and fresh owners", async () => {
  const f = await fixture(undefined, undefined, undefined, "github");
  await f.enroll();
  const owner = f.computer()!;
  expect((await owner.grant())?.current()).toBe(true);
  await f.close();
  expect(owner.signal.aborted).toBe(true);
  expect(await owner.grant()).toBeUndefined();
  expect(f.computer()).toBeUndefined();
});

test("vault close still revokes owner MCP when computer token revocation fails", async () => {
  const f = await fixture(undefined, undefined, undefined, "github");
  await f.enroll();
  expect(await f.openMcp()).toBeDefined();
  const [mcp] = await f.tokenIds();
  expect(mcp).toBeDefined();
  const grant = (await f.computer()!.grant())!;
  const { dispatched, release, result } = parkComputer(grant);
  try {
    await dispatched;
    const computer = (await f.tokenIds()).filter((id) => id !== mcp);
    expect(computer).toHaveLength(1);
    f.rejectRevoke();
    await expect(f.close()).rejects.toThrow(/revocation|vault close failed/i);
    expect(await f.tokenIds()).toEqual(computer);
  } finally {
    release();
    await result;
  }
});

test("standalone computer bindings close waits for the issuer's token deletion", async () => {
  const f = await fixture();
  const bindings = githubComputerBindings({
    deployment: await f.reopenIssuer(),
    admission: () => ({
      person: { platform: "slack", installation: "acme", user: "one" },
      office: "dm-one",
      verify: async () => true,
    }),
    read: () => ({
      version: "fixture",
      scope: "fixture",
      connection: {
        id: "account-a",
        alias: "alice",
        scope: "p2:" + "a".repeat(64),
        principal: "alice",
        service: "github",
      },
    }),
    verifyConnection: async () => true,
    track: () => () => {},
  });
  const grant = (await bindings.ownerFor({})!.grant())!;
  const { dispatched, release, result } = parkComputer(grant);
  let closing: Promise<void> | undefined;
  try {
    await dispatched;
    const [token] = await f.tokenIds();
    expect(token).toBeDefined();
    const deletion = f.holdIssuer(`/api/runtime-tokens/${token}`);
    try {
      let closed = false;
      closing = bindings.close().then(() => {
        closed = true;
      });
      await deletion.entered;
      expect(grant.signal.aborted).toBe(true);
      expect(await f.tokenIds()).toEqual([token]);
      expect(closed).toBe(false);
    } finally {
      deletion.release();
    }
    await closing;
    expect(await f.tokenIds()).toEqual([]);
  } finally {
    release();
    await result;
  }
});

test("vault close revokes owner MCP while a displaced computer is still retiring", async () => {
  const f = await fixture(undefined, undefined, undefined, "github");
  await f.enroll();
  expect(await f.openMcp()).toBeDefined();
  const [mcp] = await f.tokenIds();
  expect(mcp).toBeDefined();
  const old = f.computer()!;
  const grant = (await old.grant())!;
  const parked = parkComputer(grant);
  const start = f.tokenDeletes.length;
  try {
    await parked.dispatched;
    const computers = (await f.tokenIds()).filter((id) => id !== mcp);
    expect(computers).toHaveLength(1);
    const deletion = f.holdIssuer(`/api/runtime-tokens/${computers[0]}`);
    let closed = false;
    let closing: Promise<void> | undefined;
    try {
      f.asOwner("two");
      f.setReceipt({ office: "dm-one" });
      expect(f.computer()).not.toBe(old);
      await deletion.entered;
      expect(grant.current()).toBe(false);
      closing = f.close().then(() => {
        closed = true;
      });
      await vi.waitFor(async () => expect(await f.tokenIds()).toEqual(computers));
      expect(closed).toBe(false);
    } finally {
      deletion.release();
      await closing;
    }
    expect(await f.tokenIds()).toEqual([]);
    parked.release();
    await parked.result;
    expect(f.tokenDeletes.slice(start).toSorted()).toEqual([mcp!, computers[0]!].toSorted());
  } finally {
    parked.release();
    await parked.result;
  }
});

async function githubPrompt(mode?: "interactive") {
  const f = await fixture(
    undefined,
    undefined,
    undefined,
    "github",
    "List my review requests",
    mode,
  );
  const tool = f.loginTool();
  await expect(runTestTool(tool, { url: "https://wrong.example" })).rejects.toThrow(
    "Invalid arguments",
  );
  const result = await runTestTool(tool, {});
  expect(JSON.stringify(result)).not.toContain("/enroll/");
  expect(f.starts()).toBe(0);
  expect(f.prompts).toMatchObject([
    {
      channel: mode ? "DM-one" : "dm-one",
      unfurl_links: false,
      unfurl_media: false,
      blocks: [
        { type: "section" },
        {
          type: "actions",
          elements: [
            {
              action_id: "mikan.github.signin",
              type: "button",
              url: expect.stringMatching(/^https:\/\/mikan\.example\.com\/enroll\//),
            },
          ],
        },
      ],
    },
  ]);
  return loginPage(f);
}

function loginPage(f: Awaited<ReturnType<typeof fixture>>, index = 0) {
  const url = JSON.stringify(f.prompts[index]).match(
    /https:\/\/mikan\.example\.com\/enroll\/\w+/,
  )?.[0];
  if (!url) throw Error("missing button");
  const submit = () =>
    f.page(
      new Request(url, {
        method: "POST",
        headers: {
          origin: "https://mikan.example.com",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "",
      }),
    );
  return { f, url, submit };
}
test("DM account status follows actual GitHub sign-in, not claims from chat", async () => {
  const { f, submit } = await githubPrompt("interactive");
  const state = () => f.vault.loginState(f.work, "github");
  expect(state()).toBe("sign-in button sent");
  expect(await f.currentPrompt()).toContain("GitHub: sign-in button sent");
  expect(f.vault.loginState({}, "github")).toBe("unavailable");
  expect(f.vault.loginState(f.work, "google_cloud")).toBe("not linked");
  expect((await submit()).status).toBe(303);
  expect(state()).toBe("waiting for browser authorization");
  f.advance(2000);
  await f.poll();
  expect(state()).toBe("waiting for account confirmation");
  await approvalCard(f, "github", 1).click();
  expect(state()).toBe("linked");
  expect(await f.currentPrompt()).toContain("GitHub: linked");
  await f.forget();
  expect(state()).toBe("not linked");
  await f.closeWork();
  expect(state()).toBe("unavailable");
});

test("a DM tool offers GitHub without exposing the link or starting OAuth until the owner uses the form", async () => {
  const { f, url, submit } = await githubPrompt();
  expect((await f.page(new Request(url))).status).toBe(200);
  expect(f.starts()).toBe(0);
  expect((await submit()).status).toBe(303);
  expect((await submit()).status).toBe(404);
  expect(f.starts()).toBe(1);
  f.advance(2000);
  await f.poll();
  expect(await f.computer()?.grant()).toBeUndefined();
  expect(await f.requestLogin()).toContain("in progress");
  await f.confirm();
  expect((await f.computer()?.grant())?.current()).toBe(true);
  expect(await f.requestLogin()).toContain("already connected");
  expect(f.prompts).toHaveLength(1);
});
test.each(["forget", "expire", "replace"])(
  "GitHub offer cannot override a newer decision: %s",
  async (mode) => {
    const { f, submit } = await githubPrompt();
    if (mode === "forget") await f.forget();
    if (mode === "expire") f.advance(600001);
    if (mode === "replace") await f.enroll();
    const prior = f.starts();
    expect([404, 410]).toContain((await submit()).status);
    expect(f.starts()).toBe(prior);
    expect(Boolean(await f.computer()?.grant())).toBe(mode === "replace");
  },
);
test("invented and retired Slack turns cannot prompt the owner for GitHub", async () => {
  const f = await fixture(undefined, undefined, undefined, "github");
  await expect(f.requestLogin({})).rejects.toThrow();
  await f.closeWork();
  await expect(f.requestLogin()).rejects.toThrow();
  expect(f.prompts).toHaveLength(0);
});

test("GitHub prompts coalesce before the first Slack acknowledgement and ignore cross-origin forms", async () => {
  const f = await fixture(undefined, undefined, undefined, "github");
  const results = await Promise.all([f.requestLogin(), f.requestLogin(), f.requestLogin()]);
  expect(f.prompts).toHaveLength(1);
  expect(results.filter((r) => r.includes("already"))).toHaveLength(2);
  const url = JSON.stringify(f.prompts).match(/https:\/\/mikan\.example\.com\/enroll\/\w+/)?.[0];
  if (!url) throw Error("missing button");
  const submit = (origin: string, body = "") =>
    f.page(
      new Request(url, {
        method: "POST",
        headers: { origin, "content-type": "application/x-www-form-urlencoded" },
        body,
      }),
    );
  expect((await submit("https://wrong.example")).status).toBe(403);
  expect((await submit("https://mikan.example.com", "x=1")).status).toBe(400);
  expect(f.starts()).toBe(0);
  const first = submit("https://mikan.example.com");
  expect(f.vault.loginState(f.work, "github")).toBe("sign-in in progress");
  expect((await submit("https://mikan.example.com")).status).toBe(410);
  expect((await first).status).toBe(303);
  expect(f.starts()).toBe(1);
});
test.each(["provider", "client"] as const)(
  "missing GitHub %s does not send an unusable prompt",
  async (mode) => {
    const f = await fixture(undefined, undefined, undefined, "github");
    f.disable(mode);
    expect(await f.requestLogin()).toContain("setup could not be verified");
    expect(f.prompts).toHaveLength(0);
    expect(f.starts()).toBe(0);
  },
);
test("disconnect while checking GitHub OAuth settings suppresses the stale invitation", async () => {
  const f = await fixture(undefined, undefined, undefined, "github");
  const hold = f.holdIssuer("/api/oauth/configs");
  const pending = f.requestLogin();
  await hold.entered;
  try {
    await f.forget();
  } finally {
    hold.release();
  }
  await expect(pending).rejects.toThrow("no longer current");
  expect(f.prompts).toHaveLength(0);
  expect(f.starts()).toBe(0);
});

test("an oversized GitHub offer form does not start login or consume the owner's invitation", async () => {
  const { f, url, submit } = await githubPrompt();
  const result = await f.page(
    new Request(url, {
      method: "POST",
      headers: {
        origin: "https://mikan.example.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "x".repeat(16385),
    }),
  );
  expect(result.status).toBe(400);
  expect(f.starts()).toBe(0);
  expect((await submit()).status).toBe(303);
});
test.each(["provider", "client"] as const)(
  "disabling the %s after GitHub prompt delivery stops OAuth before creating a request",
  async (mode) => {
    const { f, submit } = await githubPrompt();
    f.disable(mode);
    expect((await submit()).status).toBe(503);
    expect(f.starts()).toBe(0);
  },
);

async function loginPrompt(service: string) {
  const f = await fixture(
    undefined,
    2_000_000,
    undefined,
    service,
    "Connect my account",
    "interactive",
  );
  const result = await runTestTool(f.loginTool("request_login"), { service });
  expect(JSON.stringify(result)).not.toMatch(/https:|\/pi-login/);
  expect(f.starts()).toBe(0);
  expect(f.prompts).toHaveLength(1);
  return loginPage(f);
}

async function approvalFixture(
  service = "github",
  principal?: string,
  expected = principal ? "didn't identify" : "alice",
) {
  const legacy = service === "github";
  const { f, submit } = legacy ? await githubPrompt("interactive") : await loginPrompt(service);
  expect((await submit()).status).toBe(303);
  if (principal) f.accounts.get("account-a")!.providerAccountId = principal;
  f.advance(2000);
  await f.poll();
  expect(f.prompts).toHaveLength(2);
  return approvalCard(f, service, 1, expected);
}

function approvalCard(
  f: Awaited<ReturnType<typeof fixture>>,
  service: string,
  index: number,
  expected = "alice",
) {
  const confirm = f.messages[index]?.text?.match(
    new RegExp(`confirm ${service} ([0-9a-f-]{36})`),
  )?.[1];
  const action = service === "github" ? "github" : "login";
  if (!confirm) throw Error("missing confirmation");
  expect(f.prompts[index]).toMatchObject({
    channel: "DM-one",
    blocks: [
      { text: { text: expect.stringContaining(expected) } },
      {
        elements: [
          { action_id: `mikan.${action}.confirm`, value: confirm },
          { action_id: `mikan.${action}.cancel`, value: confirm },
        ],
      },
    ],
  });
  let sequence = index * 100;
  const click = (
    decision = "confirm",
    options: {
      action?: string;
      channel?: string;
      user?: string;
      message?: string;
      team?: string;
      thread?: string;
      value?: string;
    } = {},
    receiver = f.github,
  ) => {
    const channel = options.channel ?? "DM-one",
      ts = options.message ?? `500.${String(index + 1).padStart(6, "0")}`;
    return receiver.click({
      type: "block_actions",
      team: { id: options.team ?? "acme" },
      channel: { id: channel },
      user: { id: options.user ?? "one" },
      container: { channel_id: channel, message_ts: ts, thread_ts: options.thread },
      message: { ts, thread_ts: options.thread },
      actions: [
        {
          type: "button",
          action_id: `mikan.${options.action ?? action}.${decision}`,
          value: options.value ?? confirm,
          action_ts: `600.${++sequence}`,
        },
      ],
    });
  };
  return { f, click, version: confirm };
}
test("Sentry shows its numeric user ID before confirmation and keeps checking the principal", async () => {
  const { f, click } = await approvalFixture("sentry", "42", "Sentry user ID 42");
  expect(f.messages[1]?.text).toContain("Sentry user ID 42");
  const account = f.accounts.get("account-a")!;
  account.providerAccountId = "43";
  await click();
  expect(await f.openMcp()).toBeUndefined();
  account.providerAccountId = "42";
  await click();
  expect(f.messages.at(-1)?.text).toContain("Sentry user ID 42");
});

test("numeric GitHub identities require explicit confirmation without promising or staging a continuation", async () => {
  const { f, click } = await approvalFixture("github", "12345");
  expect(JSON.stringify(f.prompts[1])).not.toMatch(/12345|continue/i);
  expect(await f.computer()?.grant()).toBeUndefined();
  await click();
  expect(f.messages.at(-1)?.text).toBe("Connected to github.");
  expect(f.pendingGitHub("acme")).toEqual([]);
  await f.closeWork("waiting");
  f.github.tick();
  await f.github.drain();
  expect(f.github.resumed).toEqual([]);
});

test("a pre-computer Slack Cloud button prompts for fresh consent instead of linking", async () => {
  const { f, click } = await approvalFixture("google_cloud");
  await restorePriorConsent(f.stateDir, "confirmation");
  const loginDecision = vi.fn(f.vault.loginDecision);
  f.github.connect({ ...f.vault, loginDecision });
  await click();
  await expect(loginDecision.mock.results[0]?.value).resolves.toContain("/pi-login google_cloud");
  expect(f.cloudAccount()).toBeUndefined();
  expect(f.garOwner()).toBeUndefined();
});

test("a live DM tool connects verified Cloud only after the original owner's generic confirmation, without a resume", async () => {
  const { f, click } = await approvalFixture("google_cloud");
  expect(JSON.stringify(f.prompts[1])).toContain("alice@example.com");
  const account = () =>
    f.vault.cloudAccount({ platform: "slack", installation: "acme", user: "one" }, "DM-one");
  for (const wrong of [
    { user: "two" },
    { action: "github" },
    { message: "500.000001" },
    { thread: "100.123456" },
  ]) {
    await click("confirm", wrong);
    await click("cancel", wrong);
    expect(account()).toBeUndefined();
  }
  await f.closeWork("waiting");
  await Promise.all([click(), click()]);
  expect(account()?.account).toBe("account-a");
  expect(f.messages.at(-1)?.text).toContain("reply here to continue");
  expect(f.messages.at(-1)?.text).toContain("Artifact Registry only");
  expect(await f.openMcp()).toBeUndefined();
  expect(f.pendingGitHub("acme")).toEqual([]);
  f.github.tick();
  await f.github.drain();
  expect(f.github.resumed).toEqual([]);
});

test.each(["expire", "cancel"])(
  "generic confirmation does not activate Cloud after %s",
  async (mode) => {
    const { f, click } = await approvalFixture("google_cloud");
    if (mode === "expire") f.advance(600001);
    else await click("cancel");
    await click();
    expect(f.cloudAccount()).toBeUndefined();
    expect(f.pendingGitHub("acme")).toEqual([]);
  },
);

test("lost Cloud confirmation acknowledgement falls back privately, without repost or accepting an unacknowledged card", async () => {
  const { f, submit } = await loginPrompt("google_cloud");
  expect((await submit()).status).toBe(303);
  f.github.loseConfirmation();
  f.advance(2000);
  await f.poll();
  const { click, version } = approvalCard(f, "google_cloud", 1);
  await f.close();
  const next = await fixture(
    undefined,
    undefined,
    { stateDir: f.stateDir, signingKey: Buffer.alloc(32, 7), accounts: f.accounts },
    "google_cloud",
    undefined,
    "interactive",
  );
  expect(next.prompts).toEqual([]);
  expect(next.messages.at(-1)?.text).toContain(`confirm google_cloud ${version}`);
  await click("confirm", {}, next.github);
  expect(next.cloudAccount()).toBeUndefined();
  await next.confirm(version);
  expect(next.cloudAccount()!.generation).toBe(version);
  expect(next.pendingGitHub("acme")).toEqual([]);
});

test("an unverified Cloud account never gets a confirmation button", async () => {
  const { f, submit } = await loginPrompt("google_cloud");
  expect((await submit()).status).toBe(303);
  delete f.accounts.get("account-a")!.verifiedEmail;
  f.advance(2000);
  await f.poll();
  expect(f.prompts).toHaveLength(1);
  expect(f.messages.at(-1)?.text).toContain("Nothing was activated");
  expect(f.messages.at(-1)?.text).not.toContain("/login");
  expect(f.cloudAccount()).toBeUndefined();
});

test.each(["sentry", "custom_oauth"])(
  "%s accepts only the pinned provider account, even without display identity",
  async (service) => {
    const { f, click } = await approvalFixture(service, "opaque-42");
    expect(JSON.stringify(f.prompts)).not.toContain("opaque-42");
    const account = f.accounts.get("account-a")!;
    account.providerAccountId = "switched";
    await click();
    expect(await f.openMcp()).toBeUndefined();
    account.providerAccountId = "opaque-42";
    await click();
    expect(await f.openMcp()).toBeDefined();
    expect(f.pendingGitHub("acme")).toEqual([]);
  },
);

test("one live message can offer and redeem distinct services but coalesces duplicates", async () => {
  const f = await fixture(undefined, undefined, undefined, "sentry", undefined, "interactive");
  f.configured.add("google_cloud");
  const send = (service: string) => f.vault.requestLogin(f.work, service);
  const results = await Promise.all([send("sentry"), send("sentry"), send("google_cloud")]);
  expect(results.filter((r) => r.includes("already"))).toHaveLength(1);
  expect(f.prompts).toHaveLength(2);
  const cards = [];
  for (const [index, prompt] of f.prompts.slice().entries()) {
    const service = /sentry/i.test(JSON.stringify(prompt)) ? "sentry" : "google_cloud";
    f.useFamily(service);
    expect((await loginPage(f, index).submit()).status).toBe(303);
    f.advance(2000);
    await f.poll();
    cards.push(approvalCard(f, service, index + 2));
  }
  expect(f.starts()).toBe(2);
  expect(f.prompts).toHaveLength(4);
  await cards[0]!.click("cancel", { value: cards[1]!.version });
  await cards[1]!.click("cancel", { value: cards[0]!.version });
  for (const card of cards) await card.click();
  expect(f.cloudAccount()!.account).toBe("google_cloud-account-a");
  expect(await f.openMcp()).toBeDefined();
  expect(f.pendingGitHub("acme")).toEqual([]);
});

test("agent login refuses key-only and unconfigured services and reports configured alternatives", async () => {
  const f = await fixture();
  f.configured.add("openai");
  for (const service of ["openai", "missing"]) {
    const result = await f.vault.requestLogin(f.work, service);
    expect(result).toContain("sentry");
    expect(result).not.toContain("/pi-login");
  }
  expect(f.prompts).toEqual([]);
});

test("a provider expiration before the vault deadline permits a fresh prompt", async () => {
  const f = await fixture(undefined, 101_000);
  await f.enroll(false);
  expect(f.notices.at(-1)).toContain("expired");
  expect(await f.vault.requestLogin(f.work, "sentry")).toContain("button sent");
});

test.each([true, false])(
  "expired enrollment (confirmation: %s) permits a fresh gesture without a typed command",
  async (confirmation) => {
    const f = await fixture(undefined, 2_000_000);
    if (confirmation) await f.enroll(false);
    else await f.requestEnrollment();
    f.advance(600001);
    expect(await f.vault.requestLogin(f.work, "sentry")).toContain("button sent");
    expect((await loginPage(f).submit()).status).toBe(303);
    expect(await f.confirm()).toContain("No matching");
  },
);

test.each(["missing", "switched", "inactive", "email"])(
  "a %s Cloud binding cannot be treated as connected or replaced",
  async (mode) => {
    const f = await fixture(undefined, undefined, undefined, "google_cloud");
    await f.enroll();
    const account = f.accounts.get("account-a")!;
    account.status = "reauth_required";
    if (mode === "missing") f.missing();
    if (mode === "switched") account.providerAccountId = "other";
    if (mode === "inactive") account.status = "disconnected";
    if (mode === "email") account.verifiedEmail = "other@example.com";
    expect(await f.vault.requestLogin(f.work, "google_cloud")).toContain("could not be verified");
    expect(f.prompts).toHaveLength(0);
    expect(f.starts()).toBe(1);
  },
);

test("checking an existing Cloud login explains the actual scope without opening another login", async () => {
  const f = await fixture(undefined, undefined, undefined, "google_cloud");
  await f.enroll();
  const reply = await f.vault.requestLogin(f.work, "google_cloud");
  expect(reply).toContain("already connected");
  expect(reply).toContain("Artifact Registry only");
  expect(reply).toContain("Cloud Logging");
  expect(f.prompts).toHaveLength(0);
  expect(f.starts()).toBe(1);
});

test("an exact reauth-required Cloud binding changes only after a fresh owner gesture", async () => {
  const f = await fixture(undefined, undefined, undefined, "google_cloud");
  await f.enroll();
  const prior = f.cloudAccount()!;
  f.accounts.get("account-a")!.status = "reauth_required";
  expect(await f.vault.requestLogin(f.work, "google_cloud")).toContain("button sent");
  expect(f.cloudAccount()).toEqual(prior);
  expect((await loginPage(f).submit()).status).toBe(303);
  expect(f.cloudAccount()).toBeUndefined();
  f.advance(2000);
  await f.poll();
  await f.confirm();
  expect(f.cloudAccount()!.generation).not.toBe(prior.generation);
});

test.each(["recovered", "switched"])(
  "reauthentication requires an exact stale binding on redemption: %s",
  async (mode) => {
    const f = await fixture();
    await f.enroll();
    const account = f.accounts.get("account-a")!;
    account.status = "reauth_required";
    expect(await f.vault.requestLogin(f.work, "sentry")).toContain("button sent");
    if (mode === "recovered") account.status = "active";
    else account.providerAccountId = "changed";
    expect((await loginPage(f).submit()).status).toBe(410);
    expect(f.starts()).toBe(1);
    if (mode === "switched") expect(await f.openMcp()).toBeUndefined();
    else expect(await f.openMcp()).toBeDefined();
  },
);

test("GitHub approval waits for the original turn, then starts one child even with concurrent clicks and ticks", async () => {
  const { f, click } = await approvalFixture();
  await Promise.all([click(), click()]);
  expect(f.pendingGitHub("acme")).toHaveLength(1);
  f.github.tick();
  await f.github.drain();
  expect(f.github.resumed).toEqual([]);
  await f.closeWork("waiting for sign-in");
  f.github.tick();
  f.github.tick();
  await f.github.drain();
  expect(f.github.resumed).toEqual([expect.stringContaining("List my review requests")]);
  expect(f.pendingGitHub("acme")).toHaveLength(0);
  await click("cancel");
  expect((await f.computer()?.grant())?.current()).toBe(true);
});

test("GitHub approval rejects forwarded buttons before accepting the original owner", async () => {
  const { f, click } = await approvalFixture();
  for (const wrong of [
    { channel: "DM-two", user: "two" },
    { action: "login" },
    { user: "two" },
    { channel: "C1" },
    { thread: "100.123456" },
    { message: "500.000001" },
    { team: "other" },
    { value: "0".repeat(36) },
  ]) {
    await click("confirm", wrong);
    await click("cancel", wrong);
    expect(f.pendingGitHub("acme")).toHaveLength(0);
    expect(await f.computer()?.grant()).toBeUndefined();
  }
  await click();
  expect(f.pendingGitHub("acme")).toHaveLength(1);
});
test.each(["cancel", "expiry", "forget", "substitution", "replaced"])(
  "GitHub approval rejects %s without continuing",
  async (mode) => {
    const { f, click } = await approvalFixture();
    if (mode === "cancel") await click("cancel");
    if (mode === "expiry") f.advance(600001);
    if (mode === "forget") await f.forget();
    if (mode === "substitution") [...f.accounts.values()][0]!.providerAccountId = "somebody-else";
    if (mode === "replaced") await f.requestEnrollment();
    await f.closeWork("waiting");
    await click();
    expect(await f.computer()?.grant()).toBeUndefined();
    f.github.tick();
    await f.github.drain();
    expect(f.github.resumed).toHaveLength(0);
    expect(f.pendingGitHub("acme")).toHaveLength(0);
  },
);
test.each(["prior tool", "uncertain effect", "disconnected before dispatch"])(
  "GitHub approval will not replay work after %s",
  async (mode) => {
    const { f, click } = await approvalFixture();
    if (mode === "prior tool") f.work.otherTool!();
    if (mode === "uncertain effect") expect(f.work.claim(12, "uncertain")).toBe("claimed");
    await f.closeWork("waiting");
    await click();
    expect(f.pendingGitHub("acme")).toHaveLength(1);
    f.github.tick();
    if (mode === "disconnected before dispatch") await f.forget();
    await f.github.drain();
    expect(f.github.resumed).toEqual([]);
    if (mode !== "disconnected before dispatch")
      await vi.waitFor(() => expect(f.messages.at(-1)?.text).toContain("did not repeat"));
  },
);

async function reopenGithub(f: Awaited<ReturnType<typeof fixture>>) {
  await f.close();
  return fixture(
    undefined,
    undefined,
    { stateDir: f.stateDir, signingKey: Buffer.alloc(32, 7), accounts: f.accounts },
    "github",
    "other message",
    "interactive",
  );
}
test.each(["before click", "before handoff", "before dispatch", "after completion"])(
  "GitHub approval survives restart %s without duplicating work",
  async (stage) => {
    const { f, click } = await approvalFixture();
    await f.closeWork("Waiting for GitHub");
    if (stage !== "before click") await click();
    if (stage === "before dispatch" || stage === "after completion") f.github.tick();
    if (stage === "after completion") await f.github.drain();
    const next = await reopenGithub(f);
    await click("confirm", {}, next.github);
    const resumed = await f.github.reopen(next.vault);
    expect([...f.github.resumed, ...resumed]).toEqual([
      expect.stringContaining("List my review requests"),
    ]);
    expect(next.pendingGitHub("acme")).toHaveLength(0);
    expect(await f.github.reopen(next.vault)).toEqual([]);
  },
);
test("GitHub approval never reposts a card after a lost acknowledgement; typed fallback resumes once", async () => {
  const { f, submit } = await githubPrompt("interactive");
  await submit();
  f.github.loseConfirmation();
  f.advance(2000);
  await f.poll();
  expect(f.prompts).toHaveLength(2);
  await f.closeWork("waiting");
  const next = await reopenGithub(f);
  expect(next.prompts).toHaveLength(0);
  const version = next.messages.at(-1)?.text?.match(/confirm github ([0-9a-f-]{36})/)?.[1];
  expect(version).toBeDefined();
  await next.confirm(version);
  expect(await f.github.reopen(next.vault)).toEqual([
    expect.stringContaining("List my review requests"),
  ]);
});

test("GitHub approval does not resume an older request after the owner sent another message", async () => {
  const { f, click } = await approvalFixture();
  await f.closeWork("waiting");
  await f.github.another();
  await click();
  f.github.tick();
  await f.github.drain();
  expect(f.github.resumed).toEqual([]);
  await vi.waitFor(() =>
    expect(f.messages.some((m) => m.text?.includes("did not repeat"))).toBe(true),
  );
});

test("GitHub approval cannot race a cancellation during account revalidation", async () => {
  const { f, click } = await approvalFixture();
  const hold = f.holdIssuer(`/v1/connections/by-id/${[...f.accounts.keys()][0]}`);
  const pending = click();
  try {
    await hold.entered;
    await click("cancel");
  } finally {
    hold.release();
  }
  await pending;
  expect(f.accounts.size).toBe(1);
  expect(await f.openMcp()).toBeUndefined();
  expect(f.pendingGitHub("acme")).toEqual([]);
  expect(await f.computer()?.grant()).toBeUndefined();
});
test("GitHub approval refuses altered durable continuation destinations", async () => {
  const { f, click } = await approvalFixture();
  await f.closeWork("waiting");
  await click();
  const db = new DatabaseSync(join(f.stateDir, "personal-vault.sqlite"));
  try {
    expect(
      db.prepare("UPDATE github_resumes SET body=json_set(body,'$.office','DM-two')").run().changes,
    ).toBe(1);
  } finally {
    db.close();
  }
  expect(f.pendingGitHub("acme")).toEqual([]);
  f.github.tick();
  await f.github.drain();
  expect(f.github.resumed).toEqual([]);
});

test.each(["before attachment", "after attachment"] as const)(
  "GitHub approval interruption %s only re-submits input before Pi owns the work",
  async (stage) => {
    const { f, click } = await approvalFixture();
    await f.closeWork("waiting");
    await click();
    f.github.interrupt(stage);
    f.github.tick();
    await expect(f.github.drain()).rejects.toThrow();
    const next = await reopenGithub(f);
    const input = await f.github.reopen(next.vault);
    expect(input).toEqual([
      stage === "before attachment" ? expect.stringContaining("List my review requests") : "",
    ]);
    expect(await f.github.reopen(next.vault)).toEqual([]);
  },
);

test("owner GitHub calls select the only enrolled alias without overriding explicit choices or other services", async () => {
  const f = await fixture(undefined, undefined, undefined, "github");
  await f.enroll();
  const lease = await f.openMcp();
  if (!lease) throw Error("missing owner lease");
  const call = async (name: string, actionId: string, connectionName?: string) => {
    const r = await lease.post(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: { actionId, connectionName, input: {} } },
      }),
    );
    return r.json();
  };
  expect(await call("get_action_guide", "github.get_current_user")).toMatchObject({
    result: { structuredContent: { ok: true } },
  });
  expect(await call("get_action_guide", "github.get_current_user", "default")).toMatchObject({
    result: { structuredContent: { ok: false } },
  });
  expect(await call("get_action_guide", "example.read")).toMatchObject({
    result: { structuredContent: { ok: false } },
  });
  expect(f.oc.dispatches).toEqual([]);
  await call("execute_action", "github.get_current_user");
  expect(f.mintAccounts).toEqual([undefined, undefined]);
  expect(f.oc.dispatches).toEqual(["alice"]);
  await lease.revoke();
  expect(await f.tokenIds()).toEqual([]);
});
