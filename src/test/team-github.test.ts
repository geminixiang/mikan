import type { TeamGitHubRead } from "../vault/connector-binding/types.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  fauxProvider,
  fauxToolCall,
  fauxAssistantMessage,
  contentText,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { MikanModels } from "../harness/models.js";
import { personalToolInvocations } from "../sessions/session-store.js";
import { slackGitHubBinding } from "../settings/index.js";
import { liveTeamTools } from "../runtime/team-guard.js";
import { teamGitHubTool } from "../runtime/team-github.js";
import { teamAction } from "../vault/connector-binding/team-github.js";
import { prepareOpenConnector } from "../vault/connector-binding/transport.js";
import {
  openConnectorFixture,
  fixtureJournalFiles,
  adminToken,
  endpoint,
} from "./fixtures/open-connector/dispatch.js";
import { admittedConversationRuntime } from "./fixtures/admitted-conversation.js";
import { runtimeServices } from "./runtime-services.js";
import { localRunnerFactory } from "./local-execution.js";
import { createWorkspace, settingsStore } from "./workspace-fixture.js";
import { runTestTool } from "./tool-api.js";

const app = {
  id: "app123",
  scope: "team:slack:T1",
  providerAccountId: "acme",
  authType: "custom_credential",
  status: "active",
  service: "github",
  alias: "team",
  scopes: ["metadata:read", "contents:read", "pull_requests:read", "issues:read"],
};
const request: TeamGitHubRead = {
  installation: "T1",
  connection: app.id,
  repository: "acme/demo",
  view: "readme",
  signal: new AbortController().signal,
  current: () => true,
};
const binding = { team: "T1", channel: "C1", connection: app.id, repos: ["acme/demo"] };
const readme = {
  ok: true,
  connection: { ...app, connectionName: app.alias },
  data: {
    html_url: "https://github.com/acme/demo/blob/main/README.md",
    decoded_content: "expected text",
    download_url: "not-for-the-model",
  },
};
function rootDir() {
  const root = mkdtempSync(join(tmpdir(), "team-github-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
test.each([
  { authType: "oauth2" },
  { authType: "api_key" },
  { scope: undefined },
  { scope: "team:slack:T2" },
  { service: "other" },
  { status: "disconnected" },
  { id: "other" },
  { scopes: ["contents:read", "issues:write"] },
  { scopes: ["metadata:read"] },
  { providerAccountId: "another" },
])("refuses wrong account or grant %j", (change) => {
  expect(() => teamAction(request, { ...app, ...change })).toThrow();
});
test("rejects redirected README and mismatched response identity; strips download URLs", () => {
  const plan = teamAction(request, app);
  expect(plan.read(readme)).toContain("expected text");
  expect(plan.read(readme)).not.toContain("not-for-the-model");
  expect(() =>
    plan.read({
      ...readme,
      data: { ...readme.data, html_url: "https://github.com/acme/another/blob/main/README.md" },
    }),
  ).toThrow();
  expect(() =>
    plan.read({ ...readme, connection: { ...readme.connection, id: "foreign" } }),
  ).toThrow();
});
test.each([
  "success",
  "failed revoke",
  "replaced connection",
  "wrong channel after read",
  "unconfirmed response",
])("one scoped token per request: %s", async (mode) => {
  const oc = openConnectorFixture();
  let policy,
    call: unknown,
    retired = false;
  const files = fixtureJournalFiles();
  const deploy = await prepareOpenConnector({
    endpoint,
    issuerIdentity: "test",
    adminToken,
    journalFiles: files,
    publicJournalFiles: files,
    fetch: async (u, i) => {
      const path = new URL(String(u)).pathname;
      if (path === "/v1/connections/by-id/app123")
        return Response.json({
          success: true,
          data: call && mode === "replaced connection" ? { ...app, authType: "oauth2" } : app,
        });
      if (path === "/api/runtime-tokens" && i?.method === "POST")
        policy = JSON.parse(String(i.body));
      if (path === "/mcp" && i?.body) {
        const rpc = JSON.parse(String(i.body));
        if (rpc.method === "tools/call") {
          call = rpc.params;
          if (mode === "wrong channel after read") retired = true;
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: {
              structuredContent: mode === "unconfirmed response" ? { ok: false } : readme,
            },
          });
        }
      }
      if (i?.method === "DELETE" && mode === "failed revoke")
        return new Response(null, { status: 503 });
      return oc.fetch(u, i);
    },
  });
  const result = deploy.readTeamGitHub({ ...request, current: () => !retired });
  if (mode === "success") expect(await result).toContain("expected text");
  else await expect(result).rejects.toThrow();
  expect(policy).toMatchObject({
    name: expect.stringMatching(/^mikan-public:/),
    scope: app.scope,
    allowedActions: ["github.get_repository_readme"],
    allowedConnections: [app.id],
    allowedProxies: [],
    allowedTriggers: [],
    allowConnect: false,
  });
  expect(call).toEqual({
    name: "execute_action",
    arguments: {
      actionId: "github.get_repository_readme",
      connectionName: "team",
      input: { owner: "acme", repo: "demo" },
    },
  });
  const intents = JSON.parse(
    Buffer.from(files.read("public-mint-intents.json")!).toString(),
  ).intents;
  expect(Object.keys(intents)).toHaveLength(mode === "failed revoke" ? 1 : 0);
});

test("real Pi tool invocation is bound to an admitted Slack channel, not the viewer or a sibling", async () => {
  const root = rootDir(),
    stateDir = join(root, "state"),
    workspace = createWorkspace({ root: join(root, "workspace"), stateDir });
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({
      llm: { provider: "faux", model: "faux-1", thinkingLevel: "off" },
      slack: { githubApp: [{ ...binding, repos: ["Acme/Demo"] }] },
    }),
  );
  const store = settingsStore(stateDir);
  const models = MikanModels.create({ modelsJsonPath: join(stateDir, "models.json") }),
    faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  const read = vi.fn(async () => "verified team result"),
    verify = vi.fn(async () => true);
  const post = vi.fn(async () => "123");
  const delivered = vi.fn();
  const { channelCommit, runtime } = await admittedConversationRuntime(
    {
      workspace,
      models,
      ...runtimeServices(stateDir),
      runnerFactory: localRunnerFactory(workspace, models),
      teamTools: liveTeamTools(
        teamGitHubTool({
          engine: personalToolInvocations(),
          policy: (team, ch) => slackGitHubBinding(store, team, ch),
          verify,
          read,
        }),
      ),
    },
    {
      start: async () => {},
      stop: async () => {},
      postMessage: post,
      updateMessage: async () => {},
      conversationKindOf: () => "shared",
      getMessagingInfo: () => ({ name: "slack", formattingGuide: "", users: [], channels: [] }),
    },
    {
      respond: vi.fn(),
      replaceResponse: delivered,
      setWorking: vi.fn(),
      setTyping: vi.fn(),
      respondDiagnostic: vi.fn(),
      uploadFile: vi.fn(),
      deleteResponse: vi.fn(),
    },
    "T1",
  );
  try {
    for (const [channel, type] of [
      ["C1", "message"],
      ["C2", "message"],
      ["C1", "session_view"],
    ] as const) {
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("team_github_read", {
            label: "Read",
            repository: "acme/demo",
            view: "readme",
          }),
          { stopReason: "toolUse" },
        ),
        (ctx) => {
          const result = ctx.messages.findLast((m) => m.role === "toolResult");
          return fauxAssistantMessage(
            result?.role === "toolResult" ? contentText(result.content, "\n") : "missing",
          );
        },
      ]);
      await channelCommit(channel, undefined, "Read the README", type)();
      expect(read).toHaveBeenCalledOnce();
      expect(
        JSON.stringify([post.mock.calls, delivered.mock.calls]).includes("verified team result"),
      ).toBe(channel === "C1" && type === "message");
      post.mockClear();
      delivered.mockClear();
    }
    expect(verify).toHaveBeenCalledTimes(2);
  } finally {
    await runtime.shutdown();
  }
});

test("a changed binding, unverified channel or retired request cannot release results", async () => {
  const occurrence = {};
  let live = true,
    allowed = true,
    member = true;
  const read = vi.fn(async () => {
    member = false;
    return "secret fixture";
  });
  const tool = teamGitHubTool({
    engine: {
      wrap: (t) => t,
      proof: async () => ({ workId: "w", occurrence, instance: "s", conversation: 1 }),
      currentOccurrence: () => occurrence,
      currentTask: () => 1,
      onInvocationEnd() {},
    },
    policy: () => (allowed ? binding : undefined),
    verify: async () => member,
    read,
  })({
    installation: "T1",
    channel: "C1",
    actor: "U1",
    requestId: "w",
    current: () => live,
    session: async () => ({ instance: "s", conversation: 1 }),
  })!;
  const args = { repository: "acme/demo", view: "readme", label: "Read" };
  for (const bad of [
    { repository: "acme/other" },
    { repository: "acme/.." },
    { view: "create_issue" },
    { connectionName: "wrong" },
  ])
    await expect(runTestTool(tool, { ...args, ...bad })).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
  await expect(runTestTool(tool, args)).rejects.toThrow("unavailable");
  await expect(runTestTool(tool, args)).rejects.toThrow();
  allowed = false;
  member = true;
  await expect(runTestTool(tool, args)).rejects.toThrow();
  allowed = true;
  live = false;
  await expect(runTestTool(tool, args)).rejects.toThrow();
  expect(read).toHaveBeenCalledOnce();
});
