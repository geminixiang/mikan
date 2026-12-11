import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { mountPersonalVault } from "../vault/personal-kernel.js";
import {
  adminToken,
  endpoint,
  fixtureJournalFiles,
  openConnectorFixture,
} from "./fixtures/open-connector/dispatch.js";
const pageOrigin = "https://mikan.example.com";
async function setup(service: string, identity?: string) {
  const oc = openConnectorFixture();
  const stateDir = mkdtempSync(join(realpathSync(tmpdir()), "mikan-page-"));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  let now = 1000;
  let active = "owner";
  let lost = false;
  let seq = 0;
  const notices: string[] = [];
  const calls: { path: string; body: string }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (!path.startsWith("/v1/")) return oc.fetch(input, init);
    calls.push({ path, body: String(init?.body ?? "") });
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${adminToken}`);
    const data = (v: object) => Response.json({ success: true, data: v });
    const detail = {
      id: "verified",
      alias: "verified-alias",
      authType: service === "github" ? "oauth2" : "api_key",
      service,
      status: "active",
      providerAccountId: identity,
      displayName: identity ?? "OpenAI API Key",
    };
    if (path === `/v1/connections/${service}/connect/api-key`) {
      if (lost) throw new Error("uncertain");
      return data(detail);
    }
    if (path === `/v1/connections/${service}/connect`)
      return data({
        authorizationUrl: "https://provider.example.com/oauth",
        status: "initiated",
        connectionRequestId: "req-one",
        expiresAt: new Date(600000).toISOString(),
      });
    if (path === "/v1/connection-requests/req-one")
      return data({
        status: "connected",
        service,
        connectionRequestId: "req-one",
        appId: "verified",
      });
    if (path === "/v1/connections/by-id/verified") return data(detail);
    return new Response(null, { status: 404 });
  };
  let command!: (h: object) => Promise<string | undefined>;
  const receipt = {};
  let action = "enroll";
  const opts = {
    pageOrigin,
    endpoint,
    adminToken,
    stateDir,
    fetch,
    journalFiles: fixtureJournalFiles(stateDir),
    signingKey: Buffer.alloc(32, 8),
    clock: () => now,
    catalog: [
      { family: service, service, label: service === "openai" ? "OpenAI" : service, actions: [] },
    ],
    onWorkClose() {},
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
        occurrence: String(++seq),
        family: service,
        command: action,
        notify: async (text: string) => {
          notices.push(`${user}: ${text}`);
        },
      };
    },
    installInvocation() {},
    invocationWork: () => undefined,
    registeredWork: () => undefined,
    ownsTask: async () => false,
    claimEffect: () => undefined,
  };
  const kernel = await mountPersonalVault(opts);
  onTestFinished(() => kernel.close());
  return {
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
test.each(["openai", "gemini", "vercel"])(
  "enrolls %s once from its bound page without polling or adopting",
  async (service) => {
    const f = await setup(service);
    const url = await f.link();
    expect(await (await f.page(url)).text()).toMatch(/only open your own link/i);
    f.switchDM();
    const result = await f.page(url, "apiKey=synthetic-key");
    expect(result.ok).toBe(true);
    expect(await result.text()).not.toContain("synthetic-key");
    expect((await f.page(url, "apiKey=another")).ok).toBe(false);
    expect(f.calls).toEqual([
      {
        path: `/v1/connections/${service}/connect/api-key`,
        body: JSON.stringify({ apiKey: "synthetic-key" }),
      },
    ]);
    expect(f.notices).toEqual([
      `owner: Connected to ${service === "openai" ? "OpenAI" : service}. The provider did not report an account identity.`,
    ]);
  },
);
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
