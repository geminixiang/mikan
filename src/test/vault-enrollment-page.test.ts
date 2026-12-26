import { publicOccurrenceFixture } from "./fixtures/public-occurrence.js";
import { officeInstallations } from "../office/installations.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { materializeWorkspace } from "../office/projection.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { InMemoryDesktopTokenStore } from "../adapters/web/desktop/index.js";
import { createWorkspace } from "./workspace-fixture.js";
import { issueTestLink } from "./fixtures/host-links.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import * as outbox from "../runtime/reply-outbox.js";
import { mountPersonalVault } from "../vault/personal-kernel.js";
import {
  adminToken,
  endpoint,
  fixtureJournalFiles,
  openConnectorFixture,
} from "./fixtures/open-connector/dispatch.js";
const pageOrigin = "https://mikan.example.com";
test("Vault supplies a stable opaque issuer scope from the verified owner, not the enrollment or callback", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "mikan-scopes-"));
  const f = await setup("sentry", undefined, { dir });
  const start = async (port: typeof f) => {
    const n = port.calls.length;
    await port.commandReply("enroll");
    expect(port.calls.length).toBeGreaterThan(n);
    return JSON.parse(
      port.calls.slice(n).find((c) => c.path === "/v1/connections/sentry/connect")!.body,
    ).scope;
  };
  const a = await start(f);
  expect(a).toMatch(/^p2:[a-f0-9]{64}$/);
  await f.forget();
  expect(await start(f)).toBe(a);
  f.switchDM();
  const b = await start(f);
  expect(b).toMatch(/^p2:[a-f0-9]{64}$/);
  expect(b).not.toBe(a);
  const reopened = await setup("sentry", undefined, { dir });
  await reopened.forget();
  await reopened.forget();
  await reopened.forget();
  expect(await start(reopened)).toBe(a);
});
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
interface DeliveryFixture {
  startTime?: number;
  dir?: string;
  displayName?: string;
  verifiedEmail?: unknown;
  subject?: string;
  rejectScopedBearer?: boolean;
  selfReadUnavailable?: boolean;
  discovery?:
    | "empty tools"
    | "wrong action"
    | "unavailable"
    | "conflicting text"
    | "conflicting MCP status"
    | "result error"
    | "nested error"
    | "tagged compact"
    | "list RPC error";
  remote?: { scope?: string; completed: boolean; deletes: number };
  beforeSend?(): void;
  configs?: Response;
  initiationFailure?: Response;
  otherDM?: boolean;
  locatingOther?(): Promise<void>;
  inspect?(port: object): void;
}
test("usage exposes only complete local OAuth service IDs, never config or error details", async () => {
  const local = {
    configured: true,
    missingFields: [],
    oauthSource: { mode: "local" },
    clientId: "private-config",
  };
  const configs = Response.json([
    { ...local, service: "github" },
    { ...local, service: "invalid\nprivate-config" },
    { ...local, service: "cloud", oauthSource: { mode: "saas" } },
    { ...local, service: "pending", missingFields: ["clientSecret"] },
    { ...local, service: "disabled", configured: false },
  ]);
  const f = await setup("", undefined, { configs });
  const reply = await f.commandReply("usage");
  expect(reply?.split("\n")[0]).toBe("Configured local OAuth services: github");
  expect(reply).not.toContain("private-config");
  const down = await setup("", undefined, {
    configs: new Response("private-config", { status: 503 }),
  });
  const error = await down.commandReply("usage");
  expect(error).toContain("Could not check local OAuth services");
  expect(error).not.toContain("private-config");
});

async function setup(service: string, identity?: string, delivery: DeliveryFixture = {}) {
  const oc = openConnectorFixture();
  oc.accounts.push({
    id: "verified",
    alias: "verified-alias",
    principal: identity ?? "fixture-principal",
  });
  const stateDir = delivery.dir ?? mkdtempSync(join(realpathSync(tmpdir()), "mikan-page-"));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  let now = delivery.startTime ?? 1000;
  let active = "owner";
  let lost = false;
  let pollStatus = "connected",
    statusCode = 200;
  let ownerScope: string | undefined;
  let seq = 0;
  let holdPath: string | undefined;
  let heldSignal: AbortSignal | null | undefined;
  const entered = barrier(),
    resume = barrier();
  const notices: string[] = [];
  const calls: { path: string; body: string }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const remote = delivery.remote;
    if (delivery.selfReadUnavailable && path === "/v1/actions/github.get_current_user")
      return new Response(null, { status: 404 });
    if (
      delivery.discovery &&
      path === "/mcp" &&
      new Headers(init?.headers).get("authorization")?.startsWith("Bearer oct_runtime-")
    ) {
      const rpc = JSON.parse(String(init?.body));
      if (rpc.method === "tools/list" && (await oc.fetch(input, init)).ok)
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          ...(delivery.discovery === "list RPC error" ? { error: { code: -1 } } : {}),
          result: {
            tools:
              delivery.discovery === "empty tools"
                ? []
                : [{ name: "execute_action" }, { name: "search_actions" }],
          },
        });
      if (rpc.params?.name === "search_actions")
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            ...(delivery.discovery === "conflicting MCP status" ? { isError: true } : {}),
            ...(delivery.discovery === "result error" ? { error: { code: "action_blocked" } } : {}),
            content: [
              {
                type: "text",
                text:
                  delivery.discovery === "conflicting text"
                    ? '{"ok":false}'
                    : "The complete result is available in structuredContent.",
              },
            ],
            structuredContent: {
              ok: true,
              ...(delivery.discovery === "nested error"
                ? { error: { code: "action_blocked" } }
                : {}),
              data: [
                {
                  id:
                    delivery.discovery === "wrong action"
                      ? "sentry.other"
                      : "sentry.list_organization_integrations",
                  description: "List organization integrations",
                  available: delivery.discovery !== "unavailable",
                },
              ],
            },
          },
        });
    }
    if (
      delivery.rejectScopedBearer &&
      path === "/mcp" &&
      new Headers(init?.headers).get("authorization")?.startsWith("Bearer oct_runtime-")
    )
      return new Response(null, { status: 401 });
    if ((remote || service === "github") && path === "/v1/connections")
      return Response.json({
        success: true,
        data: (remote ? remote.completed : ownerScope && pollStatus === "connected")
          ? [
              {
                id: "verified",
                alias: "verified-alias",
                scope: remote?.scope ?? ownerScope,
                service,
                providerAccountId: identity ?? "fixture-principal",
              },
            ]
          : [],
      });
    if (path === "/api/oauth/configs" && delivery.configs) return delivery.configs;
    if (remote && path === "/api/connections/" + service && init?.method === "DELETE") {
      expect(JSON.parse(String(init.body)).connectionName).toBe("verified-alias");
      remote.deletes++;
      remote.completed = false;
      return Response.json({ configured: false });
    }
    if (
      path === "/v1/connections" ||
      path.startsWith("/v1/providers/") ||
      path === "/v1/actions" ||
      path.startsWith("/v1/actions/") ||
      path.startsWith("/v1/git/") ||
      !path.startsWith("/v1/")
    )
      return oc.fetch(input, init);
    calls.push({ path, body: String(init?.body ?? "") });
    if (path === holdPath) {
      heldSignal = init?.signal;
      entered.resolve();
      await resume.promise;
    }
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${adminToken}`);
    const data = (v: object) => Response.json({ success: true, data: v });
    if (init?.method === "POST") {
      ownerScope = JSON.parse(String(init.body)).scope;
      if (remote) remote.scope = ownerScope;
    }
    const detail = {
      scope: remote?.scope ?? ownerScope,
      id: "verified",
      alias: "verified-alias",
      authType: ["openai", "gemini", "vercel", "anthropic", "openrouter"].includes(service)
        ? "api_key"
        : "oauth2",
      service,
      status: "active",
      providerAccountId: delivery.subject ?? identity ?? "fixture-principal",
      verifiedEmail: delivery.verifiedEmail,
      displayName: delivery.displayName ?? identity ?? "OpenAI API Key",
    };
    if (path === `/v1/connections/${service}/connect/api-key`) {
      if (lost) throw new Error("uncertain");
      return data(detail);
    }
    if (path === `/v1/connections/${service}/connect`)
      return (
        delivery.initiationFailure ??
        data({
          authorizationUrl: "https://provider.example.com/oauth",
          status: "initiated",
          connectionRequestId: active === "other" ? "req-two" : "req-one",
          expiresAt: new Date(now + 599000).toISOString(),
        })
      );
    if (path.startsWith("/v1/connection-requests/") && statusCode !== 200)
      return new Response("private provider detail", { status: statusCode });
    if (path === "/v1/connection-requests/req-one" || path === "/v1/connection-requests/req-two")
      return data({
        status: remote ? (remote.completed ? "connected" : "initiated") : pollStatus,
        service,
        connectionRequestId: path.split("/").at(-1),
        appId: "verified",
      });
    if (path === "/v1/connections/by-id/verified") return data(detail);
    return new Response(null, { status: 404 });
  };
  let command!: (h: object) => Promise<string | undefined>;
  const receipt = {};
  let action = "enroll";
  let confirmation: string | undefined;
  const opts = {
    connectNotices(store: Parameters<ReturnType<typeof outbox.enrollmentNoticeDelivery>>[0]) {
      delivery.inspect?.(store);
      return outbox.enrollmentNoticeDelivery([
        {
          platform: "slack",
          installation: "acme",
          async locate(office, thread, occurrence) {
            if (delivery.otherDM && office === "dm-other") {
              await delivery.locatingOther?.();
              return {
                peer: "other",
                reply: async (text: string) => {
                  notices.push("other: " + text);
                },
              };
            }
            if (office !== "dm-owner" || thread !== "original-thread" || occurrence !== "1")
              return undefined;
            return {
              peer: "owner",
              reply: async (text: string) => {
                delivery.beforeSend?.();
                notices.push(`owner: ${text}`);
              },
            };
          },
        },
      ])(store);
    },
    issuerIdentity: "test-installation",
    pageOrigin,
    endpoint,
    adminToken,
    stateDir,
    fetch,
    journalFiles: fixtureJournalFiles(stateDir),
    signingKey: Buffer.alloc(32, 8),
    clock: () => now,
    installReceipt(handler: typeof command) {
      command = handler;
    },
    readReceipt(h: object) {
      if (h !== receipt) return undefined;
      const user = active;
      return {
        person: { platform: "slack", installation: "acme", user },
        office: `dm-${user}`,
        peer: user,
        kind: "direct",
        origin: "own_message",
        thread: "original-thread",
        occurrence: String(++seq),
        family: service,
        command: action,
        confirmation,
      };
    },
  };
  const kernel = await mountPersonalVault({ ...opts, issueLinkToken: issueTestLink });
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await kernel.close();
    }
  };
  onTestFinished(close);
  return {
    stateDir,
    close,
    confirm: async (user: string, code: string) => {
      active = user;
      action = "confirm";
      confirmation = code;
      try {
        return await command(receipt);
      } finally {
        confirmation = undefined;
        action = "enroll";
      }
    },
    commandReply: (operation = action) => {
      action = operation;
      return command(receipt);
    },
    link: async () => {
      action = "enroll";
      const url = await command(receipt);
      expect(new URL(url ?? "about:blank").origin).toBe(pageOrigin);
      return url!;
    },
    forget: async () => {
      action = "forget";
      await command(receipt);
    },
    page: (url: string, body?: string) =>
      kernel.handlePage(
        new Request(
          url,
          body === undefined
            ? {}
            : {
                method: "POST",
                headers: {
                  origin: pageOrigin,
                  "content-type": "application/x-www-form-urlencoded",
                },
                body,
              },
        ),
      ),
    calls,
    notices,
    hold(path: string) {
      holdPath = path;
      return {
        entered: entered.promise,
        resume: resume.resolve,
        aborted: () => heldSignal?.aborted,
      };
    },
    linked() {
      const db = new DatabaseSync(join(stateDir, "personal-vault.sqlite"), { readOnly: true });
      try {
        return db.prepare("SELECT version FROM families WHERE phase='confirmed'").all().length;
      } finally {
        db.close();
      }
    },
    switchDM: () => {
      active = "other";
    },
    advance: (ms: number) => {
      now += ms;
    },
    lose: () => {
      lost = true;
    },
    result(status: string, http = 200) {
      pollStatus = status;
      statusCode = http;
    },
    poll: kernel.poll,
  };
}
async function confirmLatest(f: Awaited<ReturnType<typeof setup>>, user = "owner") {
  const code = f.notices.at(-1)?.match(/confirm \w+ ([0-9a-f-]{36})/)?.[1];
  expect(code).toBeDefined();
  return f.confirm(user, code!);
}
async function completedOAuth(f: Awaited<ReturnType<typeof setup>>) {
  expect((await f.page(await f.link(), "")).status).toBe(303);
  f.advance(2000);
  await f.poll();
}
test.each(["github", "sentry"])(
  "forwarded %s setup cannot activate without the original owner confirming the verified account",
  async (service) => {
    const f = await setup(
      service,
      service === "github" ? "fixture-login" : "external-account@example.com",
    );
    const forwarded = await f.link();
    const done = await f.page(forwarded, "");
    expect(done.ok || done.status === 303).toBe(true);
    f.advance(2000);
    await f.poll();
    expect(f.linked()).toBe(0);
    expect(f.notices).toHaveLength(1);
    expect(f.notices[0]).toContain(
      service === "github" ? "fixture-login" : "external-account@example.com",
    );
    const code = f.notices[0]?.match(/confirm \w+ ([0-9a-f-]{36})/)?.[1];
    expect(code).toBeDefined();
    await f.confirm("other", code!);
    await f.confirm("owner", "wrong-generation");
    expect(f.linked()).toBe(0);
    await f.confirm("owner", code!);
    expect(f.linked()).toBe(1);
    await f.confirm("owner", code!);
    await f.poll();
    expect(f.notices.filter((m) => m.includes("Connected to"))).toHaveLength(1);
  },
);
test.each([
  ["failed", 200, /denied|cancelled/i],
  ["expired", 200, /expired/i],
  ["initiated", 200, /pending|waiting/i],
  ["initiated", 503, /temporarily|retry/i],
] as const)(
  "notifies original DM of safe %s (%i) status without activation",
  async (state, http, expected) => {
    const f = await setup("github", "fixture-login");
    await f.page(await f.link(), "");
    f.result(state, http);
    f.advance(2000);
    await f.poll();
    f.advance(2000);
    await f.poll();
    expect(f.linked()).toBe(0);
    expect(f.notices).toHaveLength(1);
    expect(f.notices[0]).toMatch(expected);
    expect(f.notices[0]).not.toContain("private provider detail");
  },
);
test("unknown service explains the issuer limitation; forget does not suggest reconnecting", async () => {
  const unknown = await setup("not-a-service");
  expect(await unknown.commandReply()).toMatch(/issuer does not support OAuth/i);
  const f = await setup("github");
  const reply = await f.commandReply("forget");
  expect(reply).toMatch(/can no longer use github.*team.s OpenConnector.*operator/i);
  expect(reply).not.toMatch(/\/login|\/pi-login|reconnect/i);
  expect(f.calls).toEqual([]);
});
test("expired and already-used pages give no-store recovery without replaying a connect", async () => {
  const f = await setup("sentry", "owner@example.com");
  const used = await f.link();
  await f.page(used, "");
  const other = await setup("github");
  const expired = await other.link();
  other.advance(600001);
  for (const r of [await other.page(expired), await f.page(used)]) {
    expect(r.ok).toBe(false);
    expect(r.headers.get("cache-control")).toContain("no-store");
    expect(await r.text()).toMatch(/private.*DM.*fresh|fresh.*private.*DM/i);
  }
  expect([...f.calls, ...other.calls].filter((c) => c.path.endsWith("/connect"))).toHaveLength(2);
});
test.each(["opaque-principal-1", "opaque-principal-2"])(
  "display text is not account evidence for %s",
  async (principal) => {
    const f = await setup("sentry", principal, { displayName: "presentation@example.com" });
    await f.page(await f.link(), "");
    f.advance(2100);
    await f.poll();
    expect(f.notices.join(" ")).not.toContain("presentation@example.com");
    expect(f.notices.join(" ")).toMatch(/identity not reported/i);
    expect(f.notices.join(" ")).not.toContain(principal);
    await confirmLatest(f);
    expect(f.linked()).toBe(1);
    expect(f.notices.join(" ")).not.toContain(principal);
  },
);
test.each([undefined, null, true, "not an email", "name@example.org\n", "a@example.org <link>"])(
  "Cloud confirmation refuses unusable private account evidence #%#",
  async (verifiedEmail) => {
    const f = await setup("google_cloud", "synthetic-subject", {
      displayName: "spoof@example.org",
      verifiedEmail,
    });
    await completedOAuth(f);
    expect(f.notices.join(" ")).toContain("could not verify");
    expect(f.notices.join(" ")).not.toMatch(/spoof|synthetic-subject|confirm google_cloud/);
    expect(f.linked()).toBe(0);
  },
);

test.each(["   subject", "invalid subject", "x".repeat(256)])(
  "Cloud confirmation rejects a malformed subject #%#",
  async (subject) => {
    const f = await setup("google_cloud", subject, { verifiedEmail: "owner@example.org" });
    await completedOAuth(f);
    expect(f.notices.join(" ")).not.toContain("confirm google_cloud");
    expect(f.linked()).toBe(0);
  },
);

test("Cloud confirmation pins the verified email and opaque account ID independently", async () => {
  const delivery = {
    subject: "account-one",
    verifiedEmail: "owner@example.org",
    displayName: "spoof@example.org",
  };
  const f = await setup("google_cloud", undefined, delivery);
  await completedOAuth(f);
  expect(f.notices[0]).toContain(delivery.verifiedEmail);
  expect(f.notices[0]).not.toMatch(/spoof|account-one/);
  delivery.subject = "account-two";
  await confirmLatest(f);
  expect(f.linked()).toBe(0);
  delivery.subject = "account-one";
  delivery.verifiedEmail = "different@example.org";
  await confirmLatest(f);
  expect(f.linked()).toBe(0);
  delivery.verifiedEmail = "owner@example.org";
  await confirmLatest(f);
  expect(f.linked()).toBe(1);
});

test("a service supplied only by issuer discovery can enroll and confirm in its own DM", async () => {
  const f = await setup("company_fixture", "owner@example.com");
  await completedOAuth(f);
  await confirmLatest(f);
  expect(f.linked()).toBe(1);
});
test("confirming the connected account does not depend on a particular provider action", async () => {
  const f = await setup("sentry", "owner@example.com", { discovery: "empty tools" });
  await completedOAuth(f);
  await confirmLatest(f);
  expect(f.linked()).toBe(1);
  expect(f.notices.some((n) => n.includes("Connected to"))).toBe(true);
});
test("disconnect during ready route lookup suppresses stale success", async () => {
  const entered = barrier(),
    resume = barrier();
  let hold = false;
  const f = await setup("sentry", "owner@example.com", {
    otherDM: true,
    async locatingOther() {
      if (hold) {
        entered.resolve();
        await resume.promise;
      }
    },
  });
  f.switchDM();
  await completedOAuth(f);
  hold = true;
  const confirm = confirmLatest(f, "other");
  await entered.promise;
  try {
    await f.forget();
  } finally {
    resume.resolve();
    await confirm;
  }
  expect(f.notices.some((n) => n.includes("Connected to"))).toBe(false);
});
test.each([true, false])(
  "restart recognizes a callback stored while offline; forgotten=%s",
  async (forgotten) => {
    const remote = { completed: false, deletes: 0 };
    const f = await setup("sentry", "owner@example.com", { remote });
    await f.page(await f.link(), "");
    if (forgotten) await f.forget();
    await f.close();
    remote.completed = true;
    const next = await setup("sentry", "owner@example.com", { dir: f.stateDir, remote });
    next.advance(2100);
    await next.poll();
    expect(remote.deletes).toBe(0);
    if (forgotten) expect(next.notices.join(" ")).not.toMatch(/confirm sentry/i);
    expect(next.linked()).toBe(0);
    if (!forgotten) expect(next.notices.join(" ")).toMatch(/confirm sentry/i);
  },
);
test("an expired offline callback leaves OC intact and another DM can still enroll", async () => {
  const remote = { completed: false, deletes: 0 };
  const f = await setup("sentry", undefined, { remote });
  await f.page(await f.link(), "");
  await f.close();
  remote.completed = true;
  const next = await setup("sentry", undefined, {
    dir: f.stateDir,
    remote,
    startTime: 700000,
    otherDM: true,
  });
  expect(remote.deletes).toBe(0);
  expect(next.linked()).toBe(0);
  next.switchDM();
  expect(await next.link()).toMatch(/^https:/);
});
test.each(["openai", "anthropic", "openrouter", "gemini", "vercel"])(
  "%s does not accept keys when issuer creation has no recoverable receipt",
  async (service) => {
    const f = await setup(service);
    expect(await f.commandReply()).toMatch(/API.key enrollment is disabled.*do not send/i);
    expect(f.calls).toEqual([]);
    expect(f.linked()).toBe(0);
  },
);
test.each([
  ["github", "GitHub"],
  ["sentry", "Sentry"],
])(
  "missing OC OAuth client gives the verified DM setup instructions for %s",
  async (service, label) => {
    const f = await setup(service, undefined, {
      initiationFailure: Response.json(
        {
          success: false,
          errorCode: "oauth_client_config_required",
          message: "private-provider-secret",
          data: null,
          meta: { detail: "private-provider-secret" },
        },
        { status: 400 },
      ),
    });
    expect(await f.commandReply()).toBe(
      `${label} sign-in isn't set up on this installation yet (the OAuth app is missing in OpenConnector). Operator guide: https://geminixiang.github.io/sandbox/vault/#configure-a-provider-oauth-app`,
    );
    expect(f.linked()).toBe(0);
    expect(f.notices).toEqual([]);
  },
);
test("OAuth initiation rejection returns only a safe reason to the verified command receipt", async () => {
  const f = await setup("github", undefined, {
    initiationFailure: Response.json(
      { error: "missing provider credentials: raw-body-canary" },
      { status: 400 },
    ),
  });
  expect(await f.commandReply()).toBe(
    "Couldn't start github login on this installation. Ask the operator to check its setup.",
  );
  expect(f.calls.map((call) => call.path)).toContain("/v1/connections/github/connect");
  expect(f.notices).toEqual([]);
});
test.each(["linked DM", "unlinked DM", "channel"])(
  "desktop for %s uses only its office even when the command can read a public snapshot",
  async (scenario) => {
    const f = await setup("sentry");
    if (scenario === "linked DM") {
      await completedOAuth(f);
      expect(f.notices).toHaveLength(1);
    } else expect(f.notices).toHaveLength(0);
    const workspace = createWorkspace({
      stateDir: f.stateDir,
      root: join(f.stateDir, "workspace"),
    });
    const snapshots = officeInstallations(workspace, installSessionStorage);
    const source = publicOccurrenceFixture(() => true, snapshots, "acme");
    await source.receipt("Cpublic", "1")();
    const dm = scenario !== "channel";
    const address = { platform: "slack" as const, conversationId: dm ? "dm-owner" : "Cviewer" };
    const office = workspace.office(address);
    const provision = vi.fn(async (key: string) => key);
    const resolver = new ActorExecutionResolver({ provision, markUsed: vi.fn() });
    const desktop = { start: vi.fn(async () => "ready" as const) };
    const tokens = new InMemoryDesktopTokenStore(issueTestLink);
    const open = tokens.bindLaunch(resolver.prepare.bind(resolver), desktop);
    let admittedProjection: Parameters<typeof open>[0]["projection"];
    const viewer = publicOccurrenceFixture(
      () => true,
      snapshots,
      "acme",
      async (turn) => {
        const projection = turn.context.message.projection!;
        expect(materializeWorkspace(projection).readableConversationIds).toEqual([
          address.conversationId,
        ]);
        admittedProjection = projection;
        const result = await open({ address: turn.event.address, projection });
        if (typeof result === "string") throw Error(result);
        expect(tokens.peek(result.token)).toMatchObject({ containerKey: office.key });
      },
    );
    await viewer.receipt(address.conversationId, "2", {
      kind: dm ? "direct" : "shared",
      actor: "owner",
      text: "/desktop",
      type: dm ? "dm" : "mention",
    })();
    expect(desktop.start).toHaveBeenCalledWith(office.key);
    expect(provision).toHaveBeenCalledWith(office.key, {
      projection: admittedProjection!,
      conversationId: address.conversationId,
      mounts: [
        { source: office.dir, target: "/workspace", readOnly: false },
        { source: workspace.memoryPath, target: "/shared/MEMORY.md", readOnly: true },
        { source: workspace.skillsDir, target: "/shared/skills", readOnly: true },
      ],
    });
  },
);
test("delivery adapter cannot access grant state; its only operations are next and ack", async () => {
  let bound: object | undefined;
  const f = await setup("sentry", undefined, {
    inspect(port) {
      bound = port;
    },
  });
  await completedOAuth(f);
  expect(f.notices).toHaveLength(1);
  expect(bound).not.toBeInstanceOf(DatabaseSync);
  expect(Object.getOwnPropertyNames(bound!).toSorted()).toEqual(["ack", "next"]);
  expect("prepare" in bound! || "exec" in bound!).toBe(false);
});
test("crash after the grant commit before the DM send recovers just the notice", async () => {
  const childDir = process.env.MIKAN_TEST_VAULT_NOTICE_CRASH_DIR;
  if (childDir) {
    let kill = false;
    const f = await setup("sentry", "owner@example.com", {
      dir: childDir,
      beforeSend: () => {
        if (kill) process.kill(process.pid, "SIGKILL");
      },
    });
    await completedOAuth(f);
    kill = true;
    await confirmLatest(f);
    throw new Error("Did not reach the send boundary");
  }
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "mikan-crash-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "--run",
      "--config",
      ".config/vitest.config.ts",
      "src/test/vault-enrollment-page.test.ts",
      "-t",
      "crash after the grant commit",
      "--maxWorkers=1",
    ],
    {
      env: { ...process.env, MIKAN_TEST_VAULT_NOTICE_CRASH_DIR: dir },
      encoding: "utf8",
      timeout: 10000,
    },
  );
  const db = new DatabaseSync(join(dir, "personal-vault.sqlite"), { readOnly: true });
  try {
    expect(db.prepare("SELECT count(*) n FROM families WHERE phase='confirmed'").get()?.n).toBe(1);
  } finally {
    db.close();
  }
  expect(child.status).not.toBe(0);
  const restarted = await setup("sentry", undefined, { dir });
  expect(restarted.notices).toEqual(["owner: Connected to sentry as owner@example.com."]);
  expect(restarted.calls).toEqual([]);
}, 20000);
test("failed DM send retries to the original bound DM without repeating enrollment", async () => {
  let attempts = 0;
  const f = await setup("github", "fixture-login", {
    beforeSend: () => {
      if (++attempts === 2) throw new Error("transport unavailable");
    },
  });
  const url = await f.link();
  await f.page(url, "");
  f.switchDM();
  f.advance(2000);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await f.poll().catch(() => {});
    await confirmLatest(f);
    expect(f.notices).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30001);
    expect(f.notices.at(-1)).toBe("owner: Connected to github as fixture-login.");
    await vi.advanceTimersByTimeAsync(60000);
    expect(attempts).toBe(3);
    expect(f.calls.filter((c) => c.path.endsWith("/connect"))).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});
test.each([
  "sentry",
  "gmail",
  "googledrive",
  "googlecalendar",
  "google_bigquery",
  "github",
  "cloudflare_worker",
])("%s uses only the recorded OAuth request", async (service) => {
  const f = await setup(service);
  const url = await f.link();
  expect(await (await f.page(url)).text()).not.toContain('name="apiKey"');
  expect((await f.page(url, "")).status).toBe(303);
  f.advance(2000);
  await f.poll();
  const paths = f.calls.map((c) => c.path);
  const initiation = `/v1/connections/${service}/connect`;
  expect(paths.filter((path) => path === initiation)).toHaveLength(1);
  expect(service === "github" ? [...new Set(paths)] : paths).toEqual([
    initiation,
    "/v1/connection-requests/req-one",
    "/v1/connections/by-id/verified",
  ]);
  expect(f.notices).toHaveLength(1);
});
test("browser form retains its POST origin and permits the provider redirect without sending the private path", async () => {
  const f = await setup("github", "fixture-login");
  const url = await f.link();
  const page = await f.page(url);
  expect(page.headers.get("referrer-policy")).toBe("strict-origin");
  expect(page.headers.get("content-security-policy")).toContain("form-action 'self' https:;");
  expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
  const redirect = await f.page(url, "");
  expect(redirect.status).toBe(303);
  expect(redirect.headers.get("referrer-policy")).toBe("no-referrer");
  expect(new URL(redirect.headers.get("location")!).protocol).toBe("https:");
});
test("only a confirmed OAuth page redirects; completion notifies the original DM using the verified actor", async () => {
  const f = await setup("github", "fixture-login");
  const url = await f.link();
  expect(await (await f.page(url)).text()).toMatch(/only open your own link/i);
  const r = await f.page(url, "");
  expect(r.headers.get("location")).toBe("https://provider.example.com/oauth");
  expect((await f.page(url, "")).headers.get("location")).toBeNull();
  f.switchDM();
  f.advance(2000);
  await f.poll();
  await confirmLatest(f);
  await f.poll();
  expect(f.notices.at(-1)).toBe("owner: Connected to github as fixture-login.");
});

test("unconfirmed and failed prompt deliveries cannot start OAuth even when the URL was observed", async () => {
  const origin = "https://mikan.example.com";
  const { enrollmentPages } = await import("../vault/enrollment-pages.js");
  const pages = enrollmentPages(origin, () => 1, issueTestLink);
  let link = "";
  let starts = 0;
  const page = {
    expiresAt: 100,
    isCurrent: () => true,
    redeem: async () => {
      starts++;
      return new Response();
    },
  };
  const submit = () =>
    pages.handle(
      new Request(link, {
        method: "POST",
        headers: { origin, "content-type": "application/x-www-form-urlencoded" },
        body: "",
      }),
    );
  let during = 0;
  await expect(
    pages.offer("owner", page, async (url) => {
      link = url;
      during = (await submit()).status;
      throw Error(url);
    }),
  ).rejects.toThrow(/^Login prompt delivery not confirmed$/);
  expect(during).toBe(503);
  expect((await submit()).status).toBe(404);
  expect(starts).toBe(0);
  expect(
    await pages.offer("owner", page, async (url) => {
      link = url;
    }),
  ).toBe(true);
  expect((await submit()).status).toBe(200);
  expect(starts).toBe(1);
});
