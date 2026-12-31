import { randomUUID, randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, onTestFinished, test } from "vitest";
import { connectOwnerMcp } from "../src/harness/mcp.js";
import { admittedOwnerWork } from "../src/runtime/live-receipts.js";
import { enrollmentNoticeDelivery } from "../src/runtime/reply-outbox.js";
import { issueTestLink } from "../src/test/fixtures/host-links.js";
import { fixtureJournalFiles } from "../src/test/fixtures/open-connector/dispatch.js";
import { privateReceiptFixture } from "../src/test/fixtures/vault-private-receipt.js";
import { runTestTool } from "../src/test/tool-api.js";
import { isRecord } from "../src/unknown-values.js";
import { mountPersonalVault } from "../src/vault/personal-kernel.js";

const origin = "https://oc.example.com";
const pageOrigin = "https://mikan.example.com";
const tokenPath = "/api/runtime-tokens";
const first = "alice@example.com";
const second = "bob@example.com";

async function issuer(root: string, service: string, actionId: string) {
  const source = process.env.MIKAN_TEST_OWNER_OC_CHECKOUT;
  if (!source)
    throw Error("Set MIKAN_TEST_OWNER_OC_CHECKOUT to a local OC checkout with expectedAccounts");
  const checkout = realpathSync(source);
  const load = createRequire(join(checkout, "package.json"));
  const { createConnectApp } = load("./src/server/connect-app.ts");
  const { loadCatalog } = load("./src/catalog-store.ts");
  const { ProviderLoader } = load("./src/providers/provider-loader.ts");
  const { createSecretCodec } = load("./src/server/secrets/secret-codec.ts");
  const { TransitFileService } = load("./src/server/files/transit-files.ts");
  const { SqliteRuntimeDatabase } = load("./src/server/storage/sqlite/runtime-store.ts");
  const catalog = join(root, "catalog");
  mkdirSync(catalog);
  const services = [service, "metabase", "dealnews"];
  for (const name of services)
    copyFileSync(join(checkout, "catalog/apps", `${name}.json`), join(catalog, `${name}.json`));
  const database = new SqliteRuntimeDatabase(":memory:");
  onTestFinished(() => database.close());
  const dispatch: string[] = [];
  let calls = 0;
  const siblings: string[] = [];
  const siblingExecutor = (name: string) => async () => {
    siblings.push(name);
    return { ok: true, output: {} };
  };
  async function execute(
    _input: unknown,
    context: { getCredential(service: string): Promise<unknown> },
  ) {
    calls++;
    const credential = await context.getCredential(service);
    if (
      !isRecord(credential) ||
      !isRecord(credential.profile) ||
      typeof credential.profile.accountId !== "string"
    )
      throw Error("Missing synthetic account");
    const emailAddress = credential.profile.accountId;
    dispatch.push(emailAddress);
    return {
      ok: true,
      output:
        service === "gmail"
          ? { emailAddress, messagesTotal: 0, threadsTotal: 0, historyId: "1" }
          : { integrations: [] },
    };
  }
  const adminToken = randomUUID();
  const { app } = await createConnectApp({
    publicOrigin: origin,
    adminToken,
    runtimeToken: randomUUID(),
    runtimeDatabase: database,
    catalog: await loadCatalog(catalog, { executableServices: services }),
    secretCodec: createSecretCodec(),
    transitFiles: new TransitFileService({ rootDir: join(root, "files"), publicOrigin: origin }),
    providerLoader: new ProviderLoader({
      [service]: async () => ({ executors: { [actionId]: execute } }),
      metabase: async () => ({
        executors: { "metabase.get_current_user": siblingExecutor("explicit") },
      }),
      dealnews: async () => ({
        executors: { "dealnews.list_blog_posts": siblingExecutor("virtual") },
      }),
    }),
  });
  const alias = randomUUID();
  async function set(scope: string, accountId: string): Promise<string> {
    const row = await database.connectionStore.set(
      service,
      accountId === second ? "sibling" : alias,
      {
        authType: "oauth2",
        accessToken: randomUUID(),
        tokenType: "Bearer",
        profile: { accountId, displayName: "Fixture", grantedScopes: [] },
        metadata: { providerAccountVerified: true },
      },
      scope,
    );
    if (typeof row.id !== "string") throw Error("Missing synthetic connection");
    return row.id;
  }
  const login = new Map<string, { scope: string; id: string; accountId: string }>();
  const echoes: string[] = [];
  let swap = false;
  let denied = 0;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const request = new Request(url, init);
    const path = new URL(request.url).pathname;
    const data = (value: object) => Response.json({ success: true, data: value });
    if (path === `/v1/connections/${service}/connect`) {
      const { scope } = JSON.parse(String(init?.body));
      if (typeof scope !== "string" || !scope) throw Error("No owner scope");
      const accountId = login.size ? second : first;
      if (accountId === first) {
        const apiKey = randomUUID();
        await database.connectionStore.set(
          "metabase",
          "default",
          {
            authType: "api_key",
            apiKey,
            values: { apiKey },
            metadata: {},
            profile: { accountId: "reports", displayName: "Fixture", grantedScopes: [] },
          },
          scope,
        );
      }
      const connectionRequestId = randomUUID();
      login.set(connectionRequestId, { scope, accountId, id: await set(scope, accountId) });
      return data({
        connectionRequestId,
        status: "initiated",
        authorizationUrl: "https://example.com/authorize",
        expiresAt: new Date(Date.now() + 600000).toISOString(),
      });
    }
    if (path.startsWith("/v1/connection-requests/")) {
      const connectionRequestId = path.split("/").at(-1) ?? "";
      return data({
        connectionRequestId,
        service,
        status: "connected",
        appId: login.get(connectionRequestId)?.id,
      });
    }
    const change =
      swap && path === "/mcp" && JSON.parse(String(init?.body)).params?.name === "execute_action";
    if (change) {
      swap = false;
      const target = [...login.values()].find((entry) => entry.accountId === first);
      if (!target || (await set(target.scope, "replacement@example.com")) !== target.id)
        throw Error("Did not reconnect under the same ID");
    }
    const reply: Response = await app.fetch(request);
    if (path === tokenPath && request.method === "POST") {
      const sent = JSON.parse(String(init?.body));
      if (sent.expectedAccounts) {
        const body: unknown = await reply.clone().json();
        const entry = [...login.values()].find((row) => row.scope === sent.scope);
        const expected = entry && [{ connectionId: entry.id, accountId: entry.accountId }];
        if (
          !entry ||
          !isRecord(body) ||
          !isRecord(body.record) ||
          !isDeepStrictEqual(sent.expectedAccounts, expected) ||
          !isDeepStrictEqual(body.record.expectedAccounts, expected)
        )
          throw Error("Missing subject echo");
        echoes.push(entry.accountId);
      }
    }
    if (change) {
      const text = await reply.clone().text();
      if (text.includes('"code":"connection_not_allowed"')) denied++;
    }
    return reply;
  };
  return {
    adminToken,
    fetch,
    dispatch,
    siblings,
    echoes,
    arm: () => {
      swap = true;
    },
    denied: () => denied,
    calls: () => calls,
    count: async () => (await database.runtimeTokenStore.list()).length,
  };
}

test.each(["sentry", "gmail"])(
  "real OC denies a same-ID %s subject switch at dispatch, retaining the sibling DM",
  async (service) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "owner-accounts-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const actionId =
      service === "gmail" ? "gmail.get_profile" : "sentry.list_organization_integrations";
    const oc = await issuer(root, service, actionId);
    const dm = await privateReceiptFixture(root);
    const other = await dm.another("two");
    let now = Date.now();
    const vault = await mountPersonalVault({
      stateDir: root,
      endpoint: origin + "/mcp",
      adminToken: oc.adminToken,
      fetch: oc.fetch,
      issuerIdentity: "fixture-issuer",
      pageOrigin,
      clock: () => now,
      signingKey: randomBytes(32),
      journalFiles: fixtureJournalFiles(root),
      publicJournalFiles: fixtureJournalFiles(root),
      issueLinkToken: issueTestLink,
      ownerAdmission: (work) => admittedOwnerWork(dm.journal, work),
      ...dm.enrollment,
      connectNotices: enrollmentNoticeDelivery([dm.github.recovery]),
    });
    onTestFinished(() => vault.close());
    for (const user of ["one", "two"]) {
      const link = await dm.loginSlash(user, service);
      if (!link?.startsWith(pageOrigin)) throw Error("No login page");
      const page = await vault.handlePage(
        new Request(link, {
          method: "POST",
          headers: { origin: pageOrigin, "content-type": "application/x-www-form-urlencoded" },
          body: "",
        }),
      );
      expect(page.status).toBe(303);
      now += 3000;
      await vault.poll();
      const command = dm.messages.at(-1)?.text?.match(/confirm \w+ [0-9a-f-]{36}/)?.[0];
      if (!command) throw Error("No confirmation");
      await dm.loginSlash(user, command);
    }
    async function open(work: object) {
      const lease = await vault.openOwnerMcp(work);
      if (!lease) throw Error("No owner lease");
      const client = await connectOwnerMcp(lease);
      onTestFinished(client.close);
      const action = client.tools.find((t) => t.name === "mcp__owner__execute_action");
      const guide = client.tools.find((t) => t.name === "mcp__owner__get_action_guide");
      if (!action || !guide) throw Error("No OC action or guide");
      const input = service === "gmail" ? {} : { organizationIdOrSlug: "acme" };
      return {
        guide: () => runTestTool(guide, { label: "Guide", actionId }),
        call: (connectionName?: string) =>
          runTestTool(action, { label: "Read", actionId, input, connectionName }),
        sibling: (id: string, connectionName?: string) =>
          runTestTool(action, { label: "Read", actionId: id, input: {}, connectionName }),
        close: client.close,
      };
    }
    const a = await open(dm.actual);
    const b = await open(other);
    expect(oc.echoes).toEqual([first, second]);
    expect(await oc.count()).toBe(2);
    expect((await a.guide()).structuredOutput).toMatchObject({ structuredContent: { ok: true } });
    expect((await a.call("default")).structuredOutput).toMatchObject({
      structuredContent: { ok: false },
    });
    expect(oc.calls()).toBe(0);
    expect((await a.call()).structuredOutput).toMatchObject({ structuredContent: { ok: true } });
    expect(oc.calls()).toBe(1);
    expect(oc.dispatch).toEqual([first]);
    const omitted = await a.sibling("metabase.get_current_user");
    expect(omitted.structuredOutput).toMatchObject({
      structuredContent: { ok: false, error: { code: "connection_required" } },
    });
    expect(oc.siblings).toEqual([]);
    const explicit = await a.sibling("metabase.get_current_user", "default");
    expect(explicit.structuredOutput).toMatchObject({ structuredContent: { ok: true } });
    const virtual = await a.sibling("dealnews.list_blog_posts", "default");
    expect(virtual.structuredOutput).toMatchObject({
      structuredContent: { ok: false, error: { code: "connection_not_allowed" } },
    });
    expect(oc.siblings).toEqual(["explicit"]);
    oc.arm();
    await expect(a.call()).rejects.toThrow(/no longer verified/);
    expect(oc.denied()).toBe(1);
    expect(oc.calls()).toBe(1);
    expect(oc.dispatch).toEqual([first]);
    expect(await oc.count()).toBe(1);
    expect((await b.call()).structuredOutput).toMatchObject({ structuredContent: { ok: true } });
    expect(oc.calls()).toBe(2);
    expect(oc.dispatch).toEqual([first, second]);
    await dm.loginSlash("two", `forget ${service}`);
    await expect(b.call()).rejects.toThrow();
    expect(oc.calls()).toBe(2);
    await b.close();
    expect(await oc.count()).toBe(0);
  },
);
