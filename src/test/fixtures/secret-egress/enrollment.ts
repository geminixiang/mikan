import { issueTestLink } from "../host-links.js";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { connectOwnerMcp } from "../../../harness/mcp.js";
import { MikanAgentSession } from "../../../harness/session.js";
import { MikanModels } from "../../../harness/models.js";
import {
  type Api,
  type Model,
  type MutableModels,
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { startWebServer } from "../../../adapters/web/server.js";
import { mountPersonalVault } from "../../../vault/personal-kernel.js";
import { openInstallationSigningKey } from "../../../vault/signing-key.js";
import { personalReceiptRouter } from "../../../runtime/personal-receipt-router.js";
import { createIdentity } from "../../../identity/index.js";
import { connectNativeReceipts } from "../../../adapters/native-receipts.js";
import { SessionStore } from "../../../sessions/session-store.js";
import { admittedOwnerWork } from "../../../runtime/live-receipts.js";
import { enrollmentNoticeDelivery } from "../../../runtime/reply-outbox.js";
import { createWorkspace } from "../../workspace-fixture.js";
import { privateReceiptFixture } from "../vault-private-receipt.js";
import {
  fixtureJournalFiles,
  openConnectorFixture,
  endpoint,
  ownerA,
} from "../open-connector/dispatch.js";
import { assertClean, requireWitness, seed, type Seed } from "./oracle.js";
export async function enrollmentFlow(root: string, seeds: Seed[]) {
  const stateDir = mkdtempSync(join(root, "vault-"));
  const key = randomBytes(32);
  seeds.push(seed("signing-key", key));
  writeFileSync(join(stateDir, "installation-signing.key"), key, { mode: 0o600 });
  const signing = openInstallationSigningKey(stateDir);
  requireWitness(Buffer.from(signing.key).equals(key), "signing-key opened");
  const secret = (name: string, prefix: string) => {
    const value = prefix + randomUUID();
    seeds.push(seed(name, value));
    return value;
  };
  const admin = secret("oc-admin", "admin_"),
    apiKey = secret("provider-api-key", "sk-"),
    request = secret("oauth-request", "req-"),
    state = secret("oauth-state", "state-");
  const authorization = `https://issuer.example.com/authorize?state=${state}`;
  seeds.push(seed("authorization-url", authorization));
  let bearer = "",
    matchedBearer = false,
    removed = false,
    malformed = false,
    receivedKey = false,
    authorized = false,
    now = Date.now();
  const oc = openConnectorFixture(true, {
    admin,
    nextBearer: () => (bearer = secret("oc-runtime", "oct_")),
  });
  let ownerScope: string | undefined;
  const issuer: typeof fetch = async (input, init) => {
    const req = new Request(input, init),
      path = new URL(req.url).pathname;
    if (req.method === "POST" && path.startsWith("/v1/connections/"))
      ownerScope = JSON.parse(await req.clone().text()).scope;
    if (req.method === "GET" && /^\/v1\/providers\/[^/]+\/setup$/.test(path)) {
      requireWitness(req.headers.get("authorization") === `Bearer ${admin}`, "host provider setup");
      return oc.fetch(req);
    }
    if (path === "/openapi.json") {
      requireWitness(req.headers.get("authorization") === `Bearer ${admin}`, "issuer schema");
      const schema = { properties: { expectedAccounts: { type: "array" } } };
      return Response.json({
        components: {
          schemas: { RuntimeTokenCreateRequest: schema, RuntimeTokenSummary: schema },
        },
      });
    }
    if (path === "/v1/apps") {
      requireWitness(
        !!bearer && req.headers.get("authorization") === `Bearer ${bearer}`,
        "scoped issuer discovery",
      );
      return oc.fetch(req);
    }
    if (path === "/v1/actions" || path.startsWith("/v1/git/")) {
      requireWitness(
        !req.headers.has("authorization") ||
          req.headers.get("authorization")!.startsWith("Bearer oct_invalid-"),
        "anonymous readiness probe",
      );
      return oc.fetch(req);
    }
    if (path === "/v1/actions/sentry.list_organization_integrations") {
      requireWitness(
        !!bearer && req.headers.get("authorization") === `Bearer ${bearer}`,
        "scoped read metadata",
      );
      return oc.fetch(req);
    }
    if (path.startsWith("/v1/") || path.startsWith("/api/"))
      requireWitness(req.headers.get("authorization") === `Bearer ${admin}`, "issuer-admin");
    if (req.url === authorization && req.method === "GET") {
      authorized = true;
      return new Response(null, { status: 204 });
    }
    const data = (d: object) => Response.json({ success: true, data: d });
    if (
      ["sentry", "github", "gmail", "googledrive"].some(
        (s) => path === `/v1/connections/${s}/connect`,
      )
    )
      return data(
        malformed
          ? { status: state }
          : {
              connectionRequestId: path.includes("/sentry/") ? request : randomUUID(),
              status: "initiated",
              authorizationUrl: authorization,
              expiresAt: new Date(now + 600000).toISOString(),
            },
      );
    if (authorized && path === `/v1/connection-requests/${request}`)
      return data({
        connectionRequestId: request,
        status: "connected",
        appId: ownerA.id,
        service: "sentry",
      });
    const detail = (service: string) => ({
      id: ownerA.id,
      alias: ownerA.alias,
      service,
      status: "active",
      authType: service === "sentry" ? "oauth2" : "api_key",
      providerAccountId: "owner@example.com",
      scope: ownerScope,
    });
    if (path === "/v1/connections" && authorized) return data([detail("sentry")]);
    if (path === `/v1/connections/by-id/${ownerA.id}`) return data(detail("sentry"));
    if (path === "/v1/connections/openai/connect/api-key") {
      const body: unknown = await req.json();
      receivedKey =
        !!body && typeof body === "object" && "apiKey" in body && body.apiKey === apiKey;
      throw Error(`unexpected key creation ${apiKey}`, { cause: Error(admin) });
    }
    if (path === "/mcp" && bearer && req.headers.get("authorization") === `Bearer ${bearer}`)
      matchedBearer = true;
    const response = await oc.fetch(input, init);
    if (req.method === "DELETE" && response.ok) removed = true;
    return response;
  };
  oc.settings.apps = (scope) =>
    authorized && scope === ownerScope
      ? [{ id: ownerA.id, service: "sentry", scope, status: "active", authType: "oauth2" }]
      : [];
  const receipt = await privateReceiptFixture(mkdtempSync(join(root, "receipt-")));
  let kernel!: Awaited<ReturnType<typeof mountPersonalVault>>;
  const server = startWebServer({
    host: "127.0.0.1",
    port: 0,
    enrollmentPage: (req) => kernel.handlePage(req),
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const notices: string[] = [];
  try {
    const submit = await connectNativeReceipts(
      async (source) => {
        const identity = createIdentity({
          evidence: source.evidence,
          hostRecords: receipt.journal.facts,
          clock: () => now,
        });
        const router = personalReceiptRouter({
          ...identity,
          source,
          journal: receipt.journal,
          queue: () => {
            throw Error("unexpected queue");
          },
          consume: async () => undefined,
        });
        kernel = await mountPersonalVault({
          issuerIdentity: "fixture-issuer",
          issueLinkToken: issueTestLink,
          ownerAdmission: (candidate) => admittedOwnerWork(receipt.journal, candidate),
          ...router,
          stateDir,
          signingKey: signing.key,
          adminToken: admin,
          endpoint,
          fetch: issuer,
          journalFiles: fixtureJournalFiles(stateDir),
          clock: () => now,
          pageOrigin: origin,
          connectNotices: enrollmentNoticeDelivery([
            {
              platform: "slack",
              installation: "acme",
              locate: async () => ({
                peer: "one",
                reply: async (text) => {
                  notices.push(text);
                },
              }),
            },
          ]),
        });
        await router.start();
      },
      { platform: "slack", installation: "acme", locate: async () => undefined },
    );
    let seq = 0;
    async function link(family: string, expectDenial = false) {
      let reply = "";
      await submit(
        {
          installation: "acme",
          user: "one",
          office: { platform: "slack", conversationId: "dm-one" },
          kind: "direct",
          origin: "own_message",
          peer: "one",
          occurrence: `enroll-${++seq}`,
        },
        {
          text: `/login ${family}`,
          thread: null,
          materialize: async () => [],
          reply: async (text) => {
            reply = text;
          },
        },
      );
      if (family.startsWith("confirm ") || family === "openai") return reply;
      if (expectDenial) {
        requireWitness(
          reply ===
            `Couldn't start ${family} login on this installation. Ask the operator to check its setup.`,
          "malformed OAuth produces only a safe private refusal",
        );
        return reply;
      }
      requireWitness(
        reply.startsWith(origin + "/enroll/"),
        `enroll-private-reply-${family}-${seq}`,
      );
      seeds.push(seed("enroll-link", new URL(reply).pathname.slice(8)));
      return reply;
    }
    const post = (url: string, body = "", caller = origin) =>
      fetch(url, {
        method: "POST",
        redirect: "manual",
        headers: { origin: caller, "content-type": "application/x-www-form-urlencoded" },
        body,
      });
    const oauth = await link("sentry");
    requireWitness(
      (await (await fetch(oauth)).text()).includes("Connect your account"),
      "oauth-form",
    );
    requireWitness((await post(oauth, "", "https://wrong.example")).status === 403, "wrong-origin");
    const redirect = await post(oauth);
    requireWitness(redirect.headers.get("location") === authorization, "oauth-redirect");
    const providerRequest = new Request(redirect.headers.get("location")!);
    requireWitness((await issuer(providerRequest)).status === 204 && authorized, "issuer-state");
    now += 2100;
    await kernel.poll();
    requireWitness(
      notices.some((t) => t.includes("owner@example.com")),
      "oauth-linked-identity",
    );
    const approval = notices.at(-1)?.match(/confirm sentry [0-9a-f-]{36}/)?.[0];
    requireWitness(approval, "owner confirmation prompt");
    await link(approval);
    requireWitness(notices.at(-1)?.startsWith("Connected to"), "owner-confirmed notice");
    requireWitness((await post(oauth)).status === 404, "replayed-page");
    const work = receipt.actual;
    const office = createWorkspace({
      root: join(root, "oc-workspace"),
      stateDir: join(root, "oc-office"),
    }).office({ platform: "slack", conversationId: "dm-one" });
    const models = MikanModels.create({ modelsJsonPath: join(root, "models.json") });
    const faux = fauxProvider();
    (models.models as MutableModels).setProvider(faux.provider);
    const probe = await SessionStore.open(office, "dm-one");
    const { conversation } = await probe.bindHarness({ models: models.models });
    await probe.close();
    const store = await SessionStore.open(office, "dm-one");
    try {
      const instance = store.getSessionId();
      requireWitness(work.attachEngine(instance, conversation.id), "Pi invocation");
      const session = new MikanAgentSession({
        sessionStore: store,
        models,
        model: faux.getModel() as Model<Api>,
        thinkingLevel: "off",
        tools: [],
      });
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("codemode", {
            label: "Call company tool",
            code: `text(await tools.mcp__owner__execute_action({label:'Submit',actionId:'example.write',connectionName:'alice',input:{}}));`,
          }),
          { stopReason: "toolUse" },
        ),
        (ctx) => {
          assertClean(seeds, [{ sink: "owner-mcp-model", value: ctx }]);
          return fauxAssistantMessage("done");
        },
      ]);
      await session.prompt("run", {
        requestId: work.workId,
        taskFence: {
          ...work,
          instance,
          conversation: conversation.id,
          resume: false,
          openOwnerMcp: async () => {
            const lease = await kernel.openOwnerMcp(work);
            return lease && connectOwnerMcp(lease);
          },
        },
      });
      assertClean(seeds, [{ sink: "owner-mcp-transcript", value: await store.getEntries() }]);
      requireWitness(
        matchedBearer && oc.dispatches.includes(ownerA.principal),
        "OC bearer dispatch",
      );
    } finally {
      await store.close();
    }
    requireWitness(
      (await link("openai")).includes("API-key enrollment is disabled"),
      "no key page",
    );
    const rejected = await link("github");
    requireWitness(
      (await post(rejected, new URLSearchParams({ apiKey }).toString())).status === 400 &&
        !receivedKey,
      "unsolicited key refused locally",
    );
    const expired = await link("gmail");
    now += 600001;
    requireWitness((await fetch(expired)).status === 410, "expired page");
    malformed = true;
    await link("googledrive", true);
  } finally {
    await kernel?.close();
    await receipt.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  requireWitness(removed, "OC bearer revoked");
}
