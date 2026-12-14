import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, onTestFinished, test } from "vitest";
import { randomBytes } from "node:crypto";
import { mountPersonalVault } from "../vault/personal-kernel.js";
import { issueTestLink } from "./fixtures/host-links.js";
import { privateReceiptFixture } from "./fixtures/vault-private-receipt.js";
import { enrollmentNoticeDelivery } from "../runtime/reply-outbox.js";
import { connectOwnerMcp } from "../harness/mcp.js";
import { runTestTool } from "./tool-api.js";
import { bindOwnerMcp, prepareOpenConnector } from "../vault/connector-binding/transport.js";
import { fixtureJournalFiles } from "./fixtures/open-connector/dispatch.js";
import { officialIssuer } from "./fixtures/open-connector/official.js";
import { upstreamWitness } from "./fixtures/open-connector/upstream-witness.js";
const binary = process.env.MIKAN_TEST_OC_1_11_BINARY;
const ip = process.env.MIKAN_TEST_OC_PRIVATE_ADDRESS;
const protectedPaths = [
  "/mcp",
  "/v1/actions",
  "/v1/git/github/readiness/acme/demo.git/info/refs?service=git-upload-pack",
];
test.skipIf(!binary).each(["runtime_token", "oauth", "mixed"] as const)(
  "official standalone %s zero-token and scoped-token authentication",
  async (mode) => {
    const oc = await officialIssuer(binary!, undefined, mode);
    try {
      const paths = new Set<string>();
      const config = {
        ...oc,
        journalFiles: fixtureJournalFiles(),
        fetch: async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
          const req = new Request(input, init);
          if (!req.headers.has("authorization")) paths.add(new URL(req.url).pathname);
          return fetch(req);
        },
      };
      const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
      for (const path of protectedPaths) {
        const reply = await fetch(oc.origin + path, {
          method: path === "/mcp" ? "POST" : "GET",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: path === "/mcp" ? JSON.stringify(list) : undefined,
          redirect: "error",
        });
        if (mode === "runtime_token") {
          if (path === "/mcp") expect(reply.status).not.toBe(401);
        } else expect(reply.status).toBe(401);
        await reply.body?.cancel();
      }
      if (mode === "runtime_token") await expect(prepareOpenConnector(config)).rejects.toThrow();
      else {
        const deployment = await prepareOpenConnector(config);
        await expect(deployment.enrollment("github")).resolves.toContain("oauth2");
        expect([...paths]).toEqual(["/mcp"]);
      }
      const create = await oc.request("/api/runtime-tokens", "POST", {
        name: "fixture-mode-control",
        scope: "p2:" + randomBytes(32).toString("hex"),
        allowConnect: false,
        allowedConnections: ["fixture"],
        allowedActions: ["sentry.list_organization_integrations"],
        allowedProxies: [],
        allowedTriggers: [],
      });
      expect(create.ok).toBe(true);
      const { token, record } = (await create.json()) as { token: string; record: { id: string } };
      const check = await oc.request("/mcp", "POST", list, token);
      expect(check.status).toBe(mode === "oauth" ? 401 : 200);
      await check.body?.cancel();
      expect((await oc.request("/api/runtime-tokens/" + record.id, "DELETE")).ok).toBe(true);
    } finally {
      await oc.close();
    }
  },
);
test.skipIf(!binary)(
  "official mixed issuer registers first DM login and serves the issued page",
  async () => {
    const oc = await officialIssuer(binary!);
    try {
      const stateDir = mkdtempSync(join(realpathSync(tmpdir()), "mikan-login-"));
      onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
      const receipt = await privateReceiptFixture(stateDir);
      const calls: string[] = [];
      const vault = await mountPersonalVault({
        ...oc,
        ...receipt.enrollment,
        fetch: async (input, init) => {
          const req = new Request(input, init);
          expect(new URL(req.url).origin === oc.origin && req.redirect === "error").toBe(true);
          const path = new URL(req.url).pathname;
          const operator = req.headers.get("authorization") === `Bearer ${oc.adminToken}`;
          if (path === "/mcp" || path === "/v1/apps") expect(operator).toBe(false);
          calls.push(`${req.method} ${path} ${operator ? "operator" : "other"}`);
          return fetch(req);
        },
        stateDir,
        journalFiles: fixtureJournalFiles(stateDir),
        pageOrigin: "https://mikan.example.com",
        clock: Date.now,
        signingKey: randomBytes(32),
        issueLinkToken: issueTestLink,
        connectNotices: enrollmentNoticeDelivery([]),
      });
      try {
        calls.length = 0;
        const empty = await receipt.loginSlash("one", "");
        expect(empty).toContain("No local OAuth services are configured");
        expect(empty).toContain("/pi-login forget <service>");
        const configured = await oc.request("/api/oauth/configs/github", "PUT", {
          clientId: "fixture",
          clientSecret: randomBytes(32).toString("hex"),
          redirectUri: oc.origin + "/oauth/callback",
          requestedScopes: ["read:user"],
        });
        expect(configured.ok).toBe(true);
        const usage = await receipt.loginSlash("one", "");
        expect(usage?.split("\n")[0]).toBe("Configured local OAuth services: github");
        expect(usage).not.toMatch(/https?:|fixture/);
        expect(calls).toEqual(Array(2).fill("GET /api/oauth/configs operator"));
        calls.length = 0;
        const link = await receipt.loginSlash("one", "github");
        expect(link?.startsWith("https://mikan.example.com/enroll/")).toBe(true);
        expect(receipt.messages.at(-1)?.channel).toBe("DM-one");
        const page = await vault.handlePage(new Request(link!));
        expect(page.status).toBe(200);
        expect(await page.text()).toContain("Connect my account");
        expect(calls).toEqual([
          "GET /v1/providers/github/setup operator",
          "POST /v1/connections/github/connect operator",
        ]);
      } finally {
        await vault.close();
      }
    } finally {
      await oc.close();
    }
  },
);
test.skipIf(!binary || !ip)(
  "official issuer denies cross-owner, same-owner wrong account/action and unscoped selectors without an upstream call",
  async () => {
    const witness = await upstreamWitness(ip!);
    try {
      const oc = await officialIssuer(binary!, witness.ca);
      try {
        const service = "acme_fixture",
          read = service + ".read",
          other = service + ".other";
        const installed = await oc.request("/api/custom-mcp", "POST", {
          service,
          displayName: "Fixture",
          endpoint: witness.url,
          auth: { type: "headers", headers: [{ name: "X-Fixture" }] },
        });
        expect(installed.status).toBe(201);
        const scopeA = "p2:" + randomBytes(32).toString("hex"),
          scopeB = "p2:" + randomBytes(32).toString("hex");
        async function connect(owner: string, scope?: string) {
          const r = await oc.request(
            `/v1/connections/${service}/connect/custom-credential`,
            "POST",
            { scope, values: { "X-Fixture": witness.credential(owner) } },
          );
          expect(r.status).toBe(200);
          const { data } = (await r.json()) as {
            data: { scope?: string; id: string; alias: string; providerAccountId: string };
          };
          expect(data.scope).toBe(scope);
          return data;
        }
        const a = await connect("A", scopeA),
          a2 = await connect("A2", scopeA),
          b = await connect("B", scopeB);
        const unlinked = await connect("unlinked", scopeA);
        let runtimeToken = "";
        const config = {
          ...oc,
          fetch: async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
            const path = new URL(String(input)).pathname;
            if (path === "/v1/apps" || path === "/mcp")
              expect(
                new Headers(init?.headers).get("authorization") === `Bearer ${oc.adminToken}`,
              ).toBe(false);
            const reply = await fetch(input, init);
            if (path === "/api/runtime-tokens" && init?.method === "POST")
              runtimeToken = ((await reply.clone().json()) as { token: string }).token;
            return reply;
          },
          journalFiles: fixtureJournalFiles(),
        };
        const deployment = await prepareOpenConnector(config);
        for (const [scope, accounts, foreign] of [
          [scopeA, [a, a2], b],
          [scopeB, [b], a],
        ] as const) {
          const lease = await bindOwnerMcp(
            deployment,
            scope,
            () => true,
            new AbortController().signal,
            (apps) => {
              const ids = apps.map((app) => app.id);
              expect(ids).not.toContain(foreign.id);
              return ids.filter((id) => accounts.some((account) => id === account.id));
            },
          );
          const client = await connectOwnerMcp(lease!);
          try {
            const discovery = client.tools.find((t) => t.name === "mcp__owner__search_actions")!;
            const found = await runTestTool(discovery, {
              label: "Find custom tools",
              service,
              query: other,
            });
            expect(JSON.stringify(found.content).includes(other)).toBe(true);
            const tool = client.tools.find((t) => t.name === "mcp__owner__execute_action")!;
            const invoke = (actionId: string, connectionName: string) =>
              runTestTool(tool, { label: "Invoke", actionId, connectionName, input: {} });
            await Promise.all(accounts.map((c) => invoke(other, c.alias)));
            const proxy = await oc.request(
              "/v1/proxy/github",
              "POST",
              { endpoint: "/user", method: "GET" },
              runtimeToken,
            );
            expect(proxy.status).toBe(403);
            expect(await proxy.json()).toMatchObject({ errorCode: "proxy_not_allowed" });
            expect(
              (await oc.request("/api/runtime-tokens", "GET", undefined, runtimeToken)).status,
            ).toBe(401);
            const setup = await oc.request(
              "/v1/providers/github/setup",
              "GET",
              undefined,
              runtimeToken,
            );
            expect(setup.status).toBe(401);
            await setup.body?.cancel();
            const enrollment = await oc.request(
              `/v1/connections/${service}/connect/custom-credential`,
              "POST",
              { values: { "X-Fixture": witness.credential("unused") } },
              runtimeToken,
            );
            expect(enrollment.status).toBe(401);
            const trigger = await oc.request(
              "/v1/providers/github/triggers/github.on_repo_event/execute",
              "POST",
              { operation: "read", config: {}, checkpoint: null },
              runtimeToken,
            );
            expect(trigger.status).toBe(403);
            await runTestTool(tool, {
              label: "Foreign scope is not authority",
              actionId: other,
              connectionName: foreign.alias,
              scope: foreign.scope,
              input: { scope: foreign.scope },
            });
            await invoke(other, foreign.id);
            await invoke(other, unlinked.id);
            await invoke(other, unlinked.alias);
            expect(witness.calls.splice(0).toSorted()).toEqual(
              scope === scopeA ? ["A2:other", "A:other"] : ["B:other"],
            );
          } finally {
            await client.close();
          }
          expect(
            (
              await oc.request(
                "/mcp",
                "POST",
                { jsonrpc: "2.0", id: 10, method: "tools/list" },
                runtimeToken,
              )
            ).status,
          ).toBe(401);
        }
        const legacy = await connect("legacy");
        await expect(
          prepareOpenConnector({ ...oc, journalFiles: fixtureJournalFiles() }),
        ).resolves.toBeDefined();
        async function mint(scope: string | undefined, ids: string[]) {
          const r = await oc.request("/api/runtime-tokens", "POST", {
            name: "fixture-token",
            scope,
            allowConnect: false,
            allowedActions: [read],
            allowedConnections: ids,
            allowedProxies: [],
            allowedTriggers: [],
          });
          expect(r.ok).toBe(true);
          const { token } = (await r.json()) as { token: string };
          return token;
        }
        const ta = await mint(scopeA, [a.id]),
          tu = await mint(undefined, []),
          empty = await mint(scopeA, []);
        async function call(token: string, actionId: string, name: string) {
          const r = await oc.request(
            "/mcp",
            "POST",
            {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name: "execute_action",
                arguments: { actionId, connectionName: name, input: {} },
              },
            },
            token,
          );
          const text = await r.text();
          const reply = JSON.parse(text.match(/^data: (.+)$/m)?.[1] ?? text);
          return reply.result?.structuredContent?.ok;
        }
        expect(await call(ta, read, a.alias)).toBe(true);
        expect(witness.calls).toEqual(["A:read"]);
        for (const [t, action, selector] of [
          [tu, read, a.alias],
          [tu, read, a.id],
          [ta, read, b.alias],
          [ta, read, b.id],
          [ta, read, legacy.alias],
          [ta, read, a2.alias],
          [ta, other, a.alias],
          [empty, read, b.alias],
        ] as const) {
          expect(await call(t!, action!, selector!)).toBe(false);
          expect(witness.calls).toEqual(["A:read"]);
        }
      } finally {
        await oc.close();
      }
    } finally {
      await witness.close();
    }
  },
  60000,
);
test.skipIf(!binary)(
  "official issuer: virtual defaults pass; unrelated runtime tokens remain live",
  async () => {
    const oc = await officialIssuer(binary!);
    const config = { ...oc, journalFiles: fixtureJournalFiles() };
    try {
      const virtual = (await (await oc.request("/api/connections")).json()) as {
        service: string;
        virtual: boolean;
        authType: string;
      }[];
      expect(virtual.length).toBeGreaterThan(0);
      expect(virtual.every((x) => x.virtual && x.authType === "no_auth")).toBe(true);
      await prepareOpenConnector(config);
      const policy = {
        name: "synthetic",
        scope: "p2:" + randomBytes(32).toString("hex"),
        allowConnect: false,
        allowedActions: ["sentry.list_organization_integrations"],
        allowedConnections: ["fixture"],
        allowedProxies: [],
        allowedTriggers: [],
      };
      const created = await oc.request("/api/runtime-tokens", "POST", policy);
      expect(created.status).toBe(200);
      const { record, token } = (await created.json()) as { record: { id: string }; token: string };
      await expect(prepareOpenConnector(config)).resolves.toBeDefined();
      expect((await oc.request("/api/runtime-tokens", "GET", undefined, token)).status).toBe(401);
      expect((await oc.request("/api/runtime-tokens/" + record.id, "DELETE")).ok).toBe(true);
      await prepareOpenConnector(config);
      const connection = await oc.request("/api/connections/" + virtual[0]!.service, "PUT", {
        authType: "no_auth",
        connectionName: "stored-fixture",
      });
      expect(connection.ok).toBe(true);
      expect(
        ((await (await oc.request("/v1/connections")).json()) as { data: unknown[] }).data,
      ).toEqual([]);
      await prepareOpenConnector(config);
    } finally {
      await oc.close();
    }
  },
  30000,
);
