import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { admittedOwnerWork } from "../runtime/live-receipts.js";
import { enrollmentNoticeDelivery } from "../runtime/reply-outbox.js";
import { createPersonalVault } from "../vault/personal-vault.js";
import { issueTestLink } from "./fixtures/host-links.js";
import {
  adminToken,
  endpoint,
  openConnectorFixture,
  ownerA,
} from "./fixtures/open-connector/dispatch.js";
import { privateReceiptFixture } from "./fixtures/vault-private-receipt.js";

const pageOrigin = "https://mikan.example.com";
const name = "projects/acme-project/locations/us-central1/repositories/packages";
const repository = { name, format: "NPM" };
const paths = {
  "/v1/read/{service}/{connection}/{path}": {
    get: {
      responses: { 200: { content: { "application/json": { schema: { type: "object" } } } } },
    },
  },
};

async function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), "vault-cloud-read-"));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const dm = await privateReceiptFixture(stateDir, "probe", { office: "DM-one" });
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  let journal = dm.journal;
  const oc = openConnectorFixture();
  const account = {
    id: ownerA.id,
    alias: ownerA.alias,
    service: "google_cloud",
    scope: "",
    verifiedEmail: "alice@example.com",
    providerAccountId: "subject-a",
    status: "active",
    authType: "oauth2",
  };
  const mint = vi.fn(),
    dispatch = vi.fn(),
    revoke = vi.fn(),
    detach = vi.fn();
  const data = (body: object) => Response.json({ success: true, data: body });
  const vault = createPersonalVault({
    stateDir,
    endpoint,
    adminToken,
    pageOrigin,
    unavailable: dm.enrollment.unavailable,
    async fetch(input, init) {
      const path = new URL(String(input)).pathname;
      if (path === "/openapi.json") return Response.json({ paths });
      if (path === "/v1/connections/google_cloud/connect") {
        account.scope = JSON.parse(String(init?.body)).scope;
        return data({
          connectionRequestId: "login",
          status: "initiated",
          authorizationUrl: "https://example.com/login",
          expiresAt: new Date(Date.now() + 600000).toISOString(),
        });
      }
      if (path === "/v1/connection-requests/login")
        return data({
          connectionRequestId: "login",
          status: "connected",
          service: account.service,
          appId: account.id,
        });
      if (path === `/v1/connections/by-id/${ownerA.id}`) return data(account);
      if (path === `/v1/read/google_cloud/${ownerA.id}/${name}`) {
        await dispatch();
        return Response.json(repository);
      }
      if (path === "/api/runtime-tokens" && init?.method === "POST") await mint();
      if (path.startsWith("/api/runtime-tokens/") && init?.method === "DELETE") await revoke();
      return oc.fetch(input, init);
    },
  });
  await vault.start({
    ...dm.enrollment,
    issueLinkToken: issueTestLink,
    connectNotices: enrollmentNoticeDelivery([dm.github.recovery]),
    ownerAdmission(work) {
      const admission = admittedOwnerWork(journal, work);
      if (!admission) return;
      return {
        ...admission,
        onClose(close) {
          const remove = admission.onClose(close);
          return () => {
            remove();
            detach();
          };
        },
      };
    },
  });
  onTestFinished(() => vault.close());
  const active = vault.current;
  if (!active) throw Error("No vault");
  const link = await dm.loginSlash("one", "google_cloud");
  if (!link) throw Error("Missing login link");
  const page = await vault.enrollmentPage(
    new Request(link, {
      method: "POST",
      headers: { origin: pageOrigin, "content-type": "application/x-www-form-urlencoded" },
      body: "",
    }),
  );
  expect(page.status).toBe(303);
  await vi.advanceTimersByTimeAsync(5000);
  const command = dm.messages.at(-1)?.text?.match(/confirm google_cloud [0-9a-f-]{36}/)?.[0];
  if (!command) throw Error("Missing confirmation");
  const controller = new AbortController();
  const current = vi.fn(() => true);
  return {
    active,
    account,
    mint,
    dispatch,
    revoke,
    detach,
    controller,
    current,
    dm,
    confirm: () => dm.loginSlash("one", command),
    async registeredJob() {
      const job = await dm.registered("job");
      journal = job.journal;
      return job.actual;
    },
    read: (work: object = dm.actual) =>
      active.readCloudRepository(work, name, controller.signal, current),
  };
}

test("a confirmed Slack DM can describe a repository independently of downloads, then releases its lease", async () => {
  const f = await fixture();
  expect(f.active.cloudReads).toBe(true);
  expect(f.active.cloudDownloads).toBe(false);
  await expect(f.read()).rejects.toThrow();
  await f.confirm();
  await expect(f.read({ ...f.dm.actual })).rejects.toThrow();
  expect(f.mint).not.toHaveBeenCalled();
  await expect(f.read()).resolves.toEqual(repository);
  expect(f.detach).toHaveBeenCalledOnce();
  await f.dm.close();
  await expect(f.read()).rejects.toThrow();
  expect(f.mint).toHaveBeenCalledOnce();
  expect(f.revoke).toHaveBeenCalledOnce();
});

test("a registered job has no live DM despite its owner's confirmed account", async () => {
  const f = await fixture();
  await f.confirm();
  const job = await f.registeredJob();
  await expect(f.read(job)).rejects.toThrow("No Cloud read admission");
  expect(f.mint).not.toHaveBeenCalled();
});

test.each(["before mint", "during mint", "during dispatch", "during revocation"])(
  "a changed Cloud account %s cannot return metadata",
  async (stage) => {
    const f = await fixture();
    await f.confirm();
    if (stage === "before mint") f.account.verifiedEmail = "bob@example.com";
    if (stage === "during mint")
      f.mint.mockImplementation(() => {
        f.account.providerAccountId = "subject-b";
      });
    if (stage === "during dispatch")
      f.dispatch.mockImplementation(() => {
        f.account.scope = "p2:" + "a".repeat(64);
      });
    if (stage === "during revocation")
      f.revoke.mockImplementation(() => {
        f.account.verifiedEmail = "bob@example.com";
      });
    await expect(f.read()).rejects.toThrow();
    expect(f.mint).toHaveBeenCalledTimes(stage === "before mint" ? 0 : 1);
    expect(f.dispatch).toHaveBeenCalledTimes(
      stage === "before mint" || stage === "during mint" ? 0 : 1,
    );
    expect(f.revoke).toHaveBeenCalledTimes(f.mint.mock.calls.length);
    expect(f.detach).toHaveBeenCalledOnce();
  },
);

test("forget revokes the lease before the outstanding read returns", async () => {
  const f = await fixture();
  await f.confirm();
  let release!: () => void;
  f.dispatch.mockReturnValue(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const rejected = expect(f.read()).rejects.toThrow();
  try {
    await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledOnce());
    expect(await f.dm.loginSlash("one", "forget google_cloud")).toContain("can no longer use");
    expect(f.revoke).toHaveBeenCalledOnce();
  } finally {
    release();
    await rejected;
  }
  expect(f.revoke).toHaveBeenCalledOnce();
  expect(f.detach).toHaveBeenCalledOnce();
});

test.each(["forget", "retire work", "cancel", "retire caller"])(
  "%s during token revocation discards the read",
  async (change) => {
    const f = await fixture();
    await f.confirm();
    let forget: Promise<string | undefined> | undefined;
    f.revoke.mockImplementation(async () => {
      if (change === "forget") {
        forget = f.dm.loginSlash("one", "forget google_cloud");
        const owner = { platform: "slack", installation: "acme", user: "one" };
        await vi.waitFor(() => expect(f.active.cloudAccount(owner, "DM-one")).toBeUndefined());
      }
      if (change === "retire work") f.dm.actual.retire();
      if (change === "cancel") f.controller.abort();
      if (change === "retire caller") f.current.mockReturnValue(false);
    });
    await expect(f.read()).rejects.toThrow();
    if (change === "forget") expect(await forget).toContain("can no longer use");
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.revoke).toHaveBeenCalledOnce();
    expect(f.detach).toHaveBeenCalledOnce();
  },
);
