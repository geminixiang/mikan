import { publicOccurrenceFixture } from "./fixtures/public-occurrence.js";
import { publicOfficeSnapshots } from "../office/public-snapshots.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { slackPublicVisibility } from "../adapters/slack/public-visibility.js";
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
  dir?: string;
  beforeSend?(): void;
  initiationFailure?: Response;
  otherDM?: boolean;
  locatingOther?(): Promise<void>;
  inspect?(port: object): void;
}
async function setup(service: string, identity?: string, delivery: DeliveryFixture = {}) {
  const oc = openConnectorFixture();
  const stateDir = delivery.dir ?? mkdtempSync(join(realpathSync(tmpdir()), "mikan-page-"));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  let now = 1000;
  let active = "owner";
  let lost = false;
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
    if (path === "/v1/connections" || !path.startsWith("/v1/")) return oc.fetch(input, init);
    calls.push({ path, body: String(init?.body ?? "") });
    if (path === holdPath) {
      heldSignal = init?.signal;
      entered.resolve();
      await resume.promise;
    }
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${adminToken}`);
    const data = (v: object) => Response.json({ success: true, data: v });
    if (init?.method === "POST") ownerScope = JSON.parse(String(init.body)).scope;
    const detail = {
      scope: ownerScope,
      id: "verified",
      alias: "verified-alias",
      authType: ["openai", "gemini", "vercel", "anthropic", "openrouter"].includes(service)
        ? "api_key"
        : "oauth2",
      service,
      status: "active",
      providerAccountId: identity ?? "fixture-principal",
      displayName: identity ?? "OpenAI API Key",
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
          expiresAt: new Date(600000).toISOString(),
        })
      );
    if (path === "/v1/connection-requests/req-one" || path === "/v1/connection-requests/req-two")
      return data({
        status: "connected",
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
      };
    },
    installPrivateSelection() {},
    readEffectGeneration: () => undefined,
    claimEffect: () => undefined,
  };
  const kernel = await mountPersonalVault({ ...opts, issueLinkToken: issueTestLink });
  onTestFinished(() => kernel.close());
  return {
    stateDir,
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
    async fence() {
      active = "owner";
      oc.mint({ name: "unexpected" });
      try {
        action = "forget";
        await expect(command(receipt)).rejects.toThrow();
      } finally {
        active = "other";
        action = "enroll";
      }
    },
    linked() {
      const db = new DatabaseSync(join(stateDir, "personal-vault.sqlite"), { readOnly: true });
      try {
        return db.prepare("SELECT version FROM families WHERE phase='linked'").all().length;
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
    poll: kernel.poll,
  };
}
test("fence raised while locating the ready DM prevents the send", async () => {
  const entered = barrier(),
    resume = barrier();
  const f = await setup("openai", undefined, {
    otherDM: true,
    async locatingOther() {
      entered.resolve();
      await resume.promise;
    },
  });
  await f.page(await f.link(), "apiKey=first");
  f.switchDM();
  const second = f.page(await f.link(), "apiKey=second");
  await entered.promise;
  try {
    await f.fence();
  } finally {
    resume.resolve();
    await second;
  }
  expect(f.notices).toHaveLength(1);
});
test.each([
  "fresh OAuth",
  "retained form",
  "pending callback",
  "in-flight credential",
  "in-flight callback",
] as const)("issuer fence blocks %s without activation or ready notice", async (mode) => {
  const key = mode.includes("form") || mode.includes("credential");
  const f = await setup(key ? "openai" : "sentry", undefined, { otherDM: true });
  const submit = (url: string) => f.page(url, key ? "apiKey=fixture" : "");
  await submit(await f.link());
  f.advance(2000);
  await f.poll();
  expect(f.linked()).toBe(1);
  expect(f.notices.length).toBe(1);
  f.switchDM();
  const page = mode === "fresh OAuth" ? undefined : await f.link();
  if (mode.includes("callback")) {
    await submit(page!);
    f.advance(2000);
  }
  const hold = mode.startsWith("in-flight")
    ? f.hold(key ? "/v1/connections/openai/connect/api-key" : "/v1/connections/by-id/verified")
    : undefined;
  const underway = hold ? (key ? submit(page!) : f.poll()) : undefined;
  if (hold) await hold.entered;
  try {
    await f.fence();
    const n = f.calls.length;
    if (mode === "fresh OAuth") await f.commandReply();
    if (mode === "retained form") await submit(page!);
    if (mode === "pending callback") await f.poll();
    expect(f.calls.slice(n)).toEqual([]);
    if (hold) expect(hold.aborted()).toBe(true);
  } finally {
    hold?.resume();
    await underway;
  }
  expect(f.linked()).toBe(0);
  expect(f.notices).toHaveLength(1);
});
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
    const f = await setup("openai");
    if (scenario === "linked DM") {
      expect((await f.page(await f.link(), "apiKey=fixture")).status).toBe(200);
      expect(f.notices).toHaveLength(1);
    } else expect(f.notices).toHaveLength(0);
    const workspace = createWorkspace({
      stateDir: f.stateDir,
      root: join(f.stateDir, "workspace"),
    });
    const snapshots = publicOfficeSnapshots(workspace, installSessionStorage);
    snapshots.installSlack(
      await slackPublicVisibility({
        auth: { test: async () => ({ ok: true, team_id: "acme", user_id: "bot" }) },
        conversations: {
          info: async ({ channel }) => ({
            ok: true,
            channel: {
              id: channel,
              is_channel: true,
              is_private: false,
              is_member: true,
              context_team_id: "acme",
            },
          }),
        },
      }),
    );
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
          "Cpublic",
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
        { source: office.dir, target: "/workspace/" + office.key, readOnly: false },
        { source: workspace.memoryPath, target: "/workspace/MEMORY.md", readOnly: true },
        { source: workspace.skillsDir, target: "/workspace/skills", readOnly: true },
      ],
    });
  },
);
test("delivery adapter cannot access grant state; its only operations are next and ack", async () => {
  let bound: object | undefined;
  const f = await setup("openai", undefined, {
    inspect(port) {
      bound = port;
    },
  });
  expect((await f.page(await f.link(), "apiKey=fixture")).ok).toBe(true);
  expect(f.notices).toHaveLength(1);
  expect(bound).not.toBeInstanceOf(DatabaseSync);
  expect(Object.getOwnPropertyNames(bound!).toSorted()).toEqual(["ack", "next"]);
  expect("prepare" in bound! || "exec" in bound!).toBe(false);
});
test("crash after the grant commit before the DM send recovers just the notice", async () => {
  const childDir = process.env.MIKAN_TEST_VAULT_NOTICE_CRASH_DIR;
  if (childDir) {
    const f = await setup("openai", undefined, {
      dir: childDir,
      beforeSend: () => {
        process.kill(process.pid, "SIGKILL");
      },
    });
    await f.page(await f.link(), "apiKey=fixture");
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
    expect(db.prepare("SELECT count(*) n FROM families WHERE phase='linked'").get()?.n).toBe(1);
  } finally {
    db.close();
  }
  expect(child.status).not.toBe(0);
  const restarted = await setup("openai", undefined, { dir });
  expect(restarted.notices).toEqual([
    "owner: Connected to OpenAI. The provider did not report an account identity.",
  ]);
  expect(restarted.calls).toEqual([]);
}, 20000);
test("failed DM send retries to the original bound DM without repeating enrollment", async () => {
  let attempts = 0;
  const f = await setup("github", "fixture-login", {
    beforeSend: () => {
      if (++attempts === 1) throw new Error("transport unavailable");
    },
  });
  const url = await f.link();
  await f.page(url, "");
  f.switchDM();
  f.advance(2000);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await f.poll().catch(() => {});
    expect(f.notices).toEqual([]);
    await vi.advanceTimersByTimeAsync(30001);
    expect(f.notices).toEqual(["owner: Connected to github as fixture-login."]);
    await vi.advanceTimersByTimeAsync(60000);
    expect(attempts).toBe(2);
    expect(f.calls.filter((c) => c.path.endsWith("/connect"))).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});
test.each(["openai", "anthropic", "openrouter", "gemini", "vercel"])(
  "enrolls %s once from its bound page without polling or adopting",
  async (service) => {
    const f = await setup(service);
    const url = await f.link();
    expect(await (await f.page(url)).text()).toMatch(/only open your own link/i);
    expect(await (await f.page(url)).text()).toContain('name="apiKey"');
    f.switchDM();
    const result = await f.page(url, "apiKey=synthetic-key");
    expect(result.ok).toBe(true);
    expect(await result.text()).not.toContain("synthetic-key");
    expect((await f.page(url, "apiKey=another")).ok).toBe(false);
    expect(f.calls).toEqual([
      {
        path: `/v1/connections/${service}/connect/api-key`,
        body: expect.stringMatching(/^\{"apiKey":"synthetic-key","scope":"p2:[a-f0-9]{64}"\}$/),
      },
    ]);
    expect(f.notices).toEqual([
      `owner: Connected to ${service === "openai" ? "OpenAI" : service}. The provider did not report an account identity.`,
    ]);
  },
);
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
  expect(f.calls.map((c) => c.path)).toEqual([
    "/v1/connections/" + service + "/connect",
    "/v1/connection-requests/req-one",
    "/v1/connections/by-id/verified",
  ]);
  expect(f.notices).toHaveLength(1);
});
test("unknown creation or an expired page cannot POST again", async () => {
  const f = await setup("openai");
  const first = await f.link();
  f.lose();
  expect((await f.page(first, "apiKey=fixture")).ok).toBe(false);
  expect((await f.page(first, "apiKey=fixture")).ok).toBe(false);
  const second = await f.link();
  f.advance(600001);
  expect((await f.page(second, "apiKey=fixture")).ok).toBe(false);
  expect(f.calls).toHaveLength(1);
  expect(f.notices).toEqual([]);
});
test("only a confirmed OAuth page redirects; completion notifies the original DM using validator identity", async () => {
  const f = await setup("github", "fixture-login");
  const url = await f.link();
  expect(await (await f.page(url)).text()).toMatch(/only open your own link/i);
  const r = await f.page(url, "");
  expect(r.headers.get("location")).toBe("https://provider.example.com/oauth");
  expect((await f.page(url, "")).headers.get("location")).toBeNull();
  f.switchDM();
  f.advance(2000);
  await f.poll();
  await f.poll();
  expect(f.notices).toEqual(["owner: Connected to github as fixture-login."]);
});
