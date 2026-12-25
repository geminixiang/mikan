import { generateKeyPairSync, randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { expect, test, vi } from "vitest";
import { fixtureJournalFiles } from "../../src/test/fixtures/open-connector/dispatch.js";
import { prepareOpenConnector } from "../../src/vault/connector-binding/transport.js";
import { isRecord } from "../../src/unknown-values.js";

const random = () => randomBytes(32).toString("hex");
function fixtureGitHub() {
  const hits: string[] = [];
  const token = random();
  const permissions = { metadata: "read", contents: "read", pull_requests: "read", issues: "read" };
  const fetcher: typeof fetch = async (input, init) => {
    const r = new Request(input, init),
      url = new URL(r.url),
      path = url.pathname;
    if (url.origin !== "https://api.github.com") throw Error("Unexpected destination");
    hits.push(r.method + " " + path);
    const auth = r.headers.get("authorization");
    if (path.startsWith("/app/installations/")) {
      if (auth?.split(".").length !== 3) throw Error("Missing App authentication");
      if (path.endsWith("/access_tokens"))
        return Response.json({
          token,
          expires_at: new Date(Date.now() + 3600000).toISOString(),
          permissions,
          repository_selection: "selected",
        });
      return Response.json({
        app_id: 101,
        account: { login: "acme", id: 12, type: "Organization" },
        permissions,
        repository_selection: "selected",
      });
    }
    if (auth !== "Bearer " + token) throw Error("Wrong GitHub identity");
    if (path === "/repos/acme/demo/readme")
      return Response.json({
        type: "file",
        html_url: "https://github.com/acme/demo/blob/main/README.md",
        name: "README.md",
        path: "README.md",
        encoding: "base64",
        content: Buffer.from("fixture success").toString("base64"),
      });
    const pr = { number: 9, title: "Review this", html_url: "https://github.com/acme/demo/pull/9" };
    if (path === "/repos/acme/demo/pulls") return Response.json([pr]);
    if (path === "/repos/acme/demo/issues")
      return Response.json([
        { ...pr, pull_request: {} },
        { number: 4, title: "Issue only", html_url: "https://github.com/acme/demo/issues/4" },
      ]);
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { fetcher, hits, token };
}

test("stock OpenConnector runs three scoped GitHub App reads and revokes the Mikan grants", async ({
  onTestFinished,
}) => {
  const checkout = process.env.MIKAN_TEST_GITHUB_OC_CHECKOUT;
  if (!checkout)
    throw Error("Set MIKAN_TEST_GITHUB_OC_CHECKOUT to an OpenConnector v1.13.0 checkout");
  const root = mkdtempSync(join(tmpdir(), "team-oc-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const provider = fixtureGitHub();
  vi.stubGlobal("fetch", provider.fetcher);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const { createConnectorRuntime } = await import(
    pathToFileURL(join(checkout, "src/server/connector-runtime.ts")).href
  );
  const admin = random(),
    origin = "https://oc.example.com";
  const catalogDir = join(root, "catalog");
  mkdirSync(catalogDir);
  copyFileSync(join(checkout, "catalog/apps/github.json"), join(catalogDir, "github.json"));
  const runtime = await createConnectorRuntime({
    publicOrigin: origin,
    dataDir: join(root, "data"),
    adminToken: admin,
    runtimeToken: random(),
    encryptionKey: random(),
    assets: { catalogDir, migrationDirectory: join(checkout, "migrations") },
  });
  onTestFinished(async () => {
    await runtime.close();
  });
  const headers = { authorization: "Bearer " + admin, "content-type": "application/json" };
  const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    format: "pem",
    type: "pkcs8",
  });
  const made: unknown = await (
    await runtime.fetch(
      new Request(origin + "/v1/connections/github/connect/custom-credential", {
        method: "POST",
        headers,
        body: JSON.stringify({
          scope: "team:slack:TQA",
          values: { privateKey, appId: "101", installationId: "202" },
        }),
      }),
    )
  ).json();
  if (!isRecord(made) || !isRecord(made.data) || typeof made.data.id !== "string")
    throw Error("OC did not accept the App");
  const endpoint = origin + "/mcp",
    files = fixtureJournalFiles();
  let denied = 0;
  const deploy = await prepareOpenConnector({
    endpoint,
    issuerIdentity: endpoint,
    adminToken: admin,
    fetch: async (u, i) => {
      const req = new Request(u, i);
      if (
        new URL(req.url).pathname === "/mcp" &&
        typeof i?.body === "string" &&
        i.body.includes("execute_action")
      ) {
        const rpc = JSON.parse(i.body);
        rpc.params.arguments.actionId = "github.create_issue";
        rpc.params.arguments.input = { owner: "acme", repo: "demo", title: "must be denied" };
        const refused = await runtime.fetch(
          new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(rpc) }),
        );
        expect((await refused.text()).includes("action_not_allowed")).toBe(true);
        const connectionAdmin = await runtime.fetch(
          new Request(origin + "/v1/connections", { headers: req.headers }),
        );
        expect([401, 403]).toContain(connectionAdmin.status);
        denied++;
      }
      return runtime.fetch(req);
    },
    journalFiles: files,
    publicJournalFiles: files,
  });
  for (const view of ["readme", "pulls", "issues"] as const) {
    const result = await deploy.readTeamGitHub({
      connection: made.data.id,
      installation: "TQA",
      repository: "acme/demo",
      view,
      signal: AbortSignal.timeout(15000),
      current: () => true,
    });
    expect(
      result.includes(provider.token) ||
        result.includes(admin) ||
        result.includes(String(privateKey)),
    ).toBe(false);
    expect(result).toContain(
      { readme: "fixture success", pulls: "Review this", issues: "Issue only" }[view],
    );
    if (view === "issues") expect(result).not.toContain("Review this");
    const tokens = await runtime.fetch(new Request(origin + "/api/runtime-tokens", { headers }));
    expect(await tokens.json()).toEqual([]);
  }
  expect(denied).toBe(3);
  expect(provider.hits.filter((h) => !h.includes("/app/installations/"))).toEqual([
    "GET /repos/acme/demo/readme",
    "GET /repos/acme/demo/pulls",
    "GET /repos/acme/demo/issues",
  ]);
});
