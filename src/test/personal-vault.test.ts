import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { createPersonalVault } from "../vault/personal-vault.js";
import { enrollmentNoticeDelivery } from "../runtime/reply-outbox.js";
import { issueTestLink } from "./fixtures/host-links.js";
import { adminToken, endpoint, openConnectorFixture } from "./fixtures/open-connector/dispatch.js";
import { privateReceiptFixture } from "./fixtures/vault-private-receipt.js";

const pageOrigin = "https://mikan.example.com";
async function fixture(config: { endpoint?: string; adminToken?: string; pageOrigin?: string }) {
  const stateDir = mkdtempSync(join(tmpdir(), "mikan-vault-"));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const dm = await privateReceiptFixture(stateDir);
  const vault = createPersonalVault({
    unavailable: dm.enrollment.unavailable,
    stateDir,
    fetch: openConnectorFixture().fetch,
    ...config,
  });
  const hooks = {
    installReceipt: dm.enrollment.installReceipt,
    readReceipt: dm.enrollment.readReceipt,
    issueLinkToken: issueTestLink,
    connectNotices: enrollmentNoticeDelivery([]),
  };
  return {
    vault,
    hooks,
    login: () => dm.loginSlash("one", "openai"),
    root: join(stateDir, "personal-vault"),
  };
}

test.each([
  [{}, "not enabled here"],
  [{ endpoint, pageOrigin }, "check OpenConnector"],
  [{ adminToken, pageOrigin }, "check OpenConnector"],
  [{ endpoint, adminToken }, "check OpenConnector"],
] as const)(
  "disabled and incomplete configurations leave vault files untouched (case %#)",
  async (config, reply) => {
    const { vault, hooks, login, root } = await fixture(config);
    await vault.start(hooks);
    expect(await login()).toContain(reply);
    expect(vault.githubOwnerFor).toBeUndefined();
    expect(existsSync(root)).toBe(false);
    await vault.close();
  },
);

test("a refused public journal directs login requests to the operator", async () => {
  const { vault, hooks, login, root } = await fixture({ endpoint, adminToken, pageOrigin });
  mkdirSync(root, { mode: 0o700 });
  writeFileSync(join(root, "public-mint-intents.json"), "invalid", { mode: 0o600 });
  await vault.start(hooks);
  expect(vault.available()).toBe(false);
  expect(vault.githubOwnerFor?.({})).toBeUndefined();
  expect(await login()).toContain("check the startup warning");
  await vault.close();
});

test("early bindings follow mount and stop, with polling confined to the mounted lifetime", async () => {
  const { vault, hooks, login } = await fixture({ endpoint, adminToken, pageOrigin });
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const lookup = vi.fn(() => "policy");
  const policy = vault.teamPolicy(lookup);
  const request = new Request(`${pageOrigin}/enroll/missing`);
  async function unavailable() {
    expect(vault.available()).toBe(false);
    expect(policy("team", "channel")).toBeUndefined();
    expect(vault.current).toBeUndefined();
    expect(() => vault.require()).toThrow("OpenConnector unavailable");
    expect(vault.pendingGitHub("team")).toEqual([]);
    expect(await vault.requestLogin({}, "github")).toContain("check OpenConnector");
    const page = await vault.enrollmentPage(request);
    expect(page.status).toBe(404);
    expect(page.body).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  }
  expect(vault.githubOwnerFor).toBeDefined();
  expect(vault.githubOwnerFor?.({})).toBeUndefined();
  await unavailable();
  await vault.start(hooks);
  try {
    expect(await login()).toContain("API-key enrollment is disabled");
    expect(policy("team", "channel")).toBe("policy");
    expect((await vault.enrollmentPage(request)).body).not.toBeNull();
    expect(vi.getTimerCount()).toBe(1);
    const started = Date.now();
    await vi.advanceTimersToNextTimerAsync();
    expect(Date.now() - started).toBe(5000);
  } finally {
    await vault.close();
  }
  expect(await login()).toContain("check OpenConnector");
  await unavailable();
  expect(lookup).toHaveBeenCalledTimes(1);
});
