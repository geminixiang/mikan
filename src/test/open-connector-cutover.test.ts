import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createOfficeAddress } from "../office/index.js";
import { pinWorkspaceMounts } from "../office/mount-plan.js";
import { resolveConversationSettings, conversationSettingsPath } from "../settings/index.js";
import { loadMcpTools } from "../harness/mcp.js";
import { prepareOpenConnector } from "../vault/connector-binding/transport.js";
import {
  endpoint,
  adminToken,
  ownerB,
  rawAction,
  openConnectorFixture,
  fixtureJournalFiles,
} from "./fixtures/open-connector/dispatch.js";
import { createWorkspace } from "./workspace-fixture.js";

function contains(path: string, value: string): boolean {
  return statSync(path).isDirectory()
    ? readdirSync(path).some((entry) => contains(join(path, entry), value))
    : readFileSync(path).includes(value);
}

test("manual 1.8 cutover keeps broad credentials out of host MCP and guest mounts without retiring a sibling", async () => {
  const root = mkdtempSync(join(tmpdir(), "mikan-cutover-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const issuer = openConnectorFixture();
  const name = "mikan:github:GH_acme_demo_1";
  const installations = ["first", "sibling"].map((id) => {
    const stateDir = join(root, id, "state");
    const workspace = createWorkspace({ root: join(root, id, "workspace"), stateDir });
    const address = createOfficeAddress("slack", "dm-example");
    const office = workspace.office(address);
    office.ensure();
    const { token } = issuer.mint({ name });
    const servers = { renamed: { url: endpoint, headers: { Authorization: `Bearer ${token}` } } };
    writeFileSync(conversationSettingsPath(office), JSON.stringify({ mcpServers: servers }));
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "example", model: "example", thinkingLevel: "off" },
        mcpServers: servers,
      }),
    );
    return { office, workspace, address, token };
  });
  const [first, sibling] = installations;
  const { office, workspace, address, token } = first!;
  const oldGuest = join(office.dir, ".legacy-env");
  writeFileSync(oldGuest, token);
  // Operator quarantines guest-readable copies outside all live mount roots.
  renameSync(oldGuest, join(root, "offline-backup"));
  const requests: Request[] = [];
  await prepareOpenConnector({
    endpoint,
    adminToken,
    issuerIdentity: "fixture",
    journalFiles: fixtureJournalFiles(),
    fetch: (url, init) => {
      const req = new Request(url, init);
      requests.push(req);
      return issuer.fetch(req);
    },
  });
  expect(
    requests.some(
      (req) => req.method === "DELETE" || req.headers.get("authorization")?.includes(token),
    ),
  ).toBe(false);
  const host = await loadMcpTools(resolveConversationSettings(office).mcpServers ?? {});
  try {
    expect(host.tools).toHaveLength(0);
    expect(host.errors.map((error) => error.server)).toEqual(["renamed"]);
  } finally {
    await host.dispose();
  }
  const plan = pinWorkspaceMounts(workspace, { address, kind: "direct" });
  try {
    expect(plan.materialize().mounts.some((mount) => contains(mount.source, token))).toBe(false);
  } finally {
    plan.close();
  }
  const siblingSettings = JSON.parse(
    readFileSync(conversationSettingsPath(sibling!.office), "utf8"),
  );
  await expect(
    rawAction(issuer.fetch, siblingSettings.mcpServers.renamed.headers.Authorization.slice(7), {
      actionId: "example.read",
      connectionName: ownerB.alias,
    }),
  ).resolves.toMatchObject({ data: { principal: "bob" } });
});
