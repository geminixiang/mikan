import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, test, vi } from "vitest";
import { openConnectionIntents } from "../vault/connection-intents.js";
import { mountPersonalVault } from "../vault/personal-kernel.js";
import {
  adminToken,
  endpoint,
  fixtureJournalFiles,
  openConnectorFixture,
} from "./fixtures/open-connector/dispatch.js";

function fixture(length = 32) {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "vault-cleanup-")));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const signingKey = new Uint8Array(length).fill(1);
  const from = vi.spyOn(Buffer, "from");
  const original = DatabaseSync.prototype.close;
  const close = vi.spyOn(DatabaseSync.prototype, "close");
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  return {
    options: { signingKey, stateDir, endpoint, adminToken, clock: Date.now },
    failNextClose() {
      close.mockImplementationOnce(function (this: DatabaseSync) {
        original.call(this);
        throw Error("close failed");
      });
    },
    checkReleased(count: number) {
      const copies = from.mock.results.flatMap((result, i) =>
        Object.is(from.mock.calls[i]?.[0], signingKey) && result.type === "return"
          ? [result.value]
          : [],
      );
      expect(copies.length).toBe(count);
      expect(copies.every((copy) => copy.every((byte) => byte === 0))).toBe(true);
      expect(signingKey.every((byte) => byte === 1)).toBe(true);
      expect(close.mock.calls.length).toBe(count);
      expect(new Set(close.mock.contexts).size).toBe(count);
      expect(close.mock.contexts.every((db) => db instanceof DatabaseSync && !db.isOpen)).toBe(
        true,
      );
    },
  };
}

test.each([31, 32])("invalid setup makes no signing copy (%i bytes)", (length) => {
  const { options, checkReleased } = fixture(length);
  const stateDir = join(options.stateDir, "missing");
  expect(() => openConnectionIntents({ ...options, stateDir })).toThrow(
    length < 32 ? /Missing enrollment signing key/ : /ENOENT/,
  );
  checkReleased(0);
});

test("a SQLite close error cannot prevent wiping the enrollment copy", () => {
  const { options, checkReleased, failNextClose } = fixture();
  const intents = openConnectionIntents(options);
  failNextClose();
  expect(() => intents.close()).toThrow("close failed");
  checkReleased(1);
});

function mountOptions() {
  const state = fixture();
  const options: Parameters<typeof mountPersonalVault>[0] = {
    ...state.options,
    fetch: openConnectorFixture().fetch,
    journalFiles: fixtureJournalFiles(state.options.stateDir),
    issuerIdentity: "test",
    pageOrigin: "https://example.com",
    issueLinkToken: () => "inert",
    readReceipt: () => undefined,
    installReceipt() {},
    connectNotices: () => ({ hasRoute: () => false, async retry() {}, close() {} }),
  };
  return { ...state, options };
}

test("failed enrollment schema creation releases the store", () => {
  const { options, checkReleased } = fixture();
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementationOnce(() => {
    throw Error("schema failed");
  });
  expect(() => openConnectionIntents(options)).toThrow("schema failed");
  checkReleased(1);
});

test("failed grant notice initialization releases the store", async () => {
  const { options, checkReleased } = mountOptions();
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementationOnce(() => {
    throw Error("prepare failed");
  });
  await expect(mountPersonalVault(options)).rejects.toThrow("prepare failed");
  checkReleased(1);
});

test("a second database that cannot open releases the grant database", async () => {
  const { options, checkReleased } = mountOptions();
  mkdirSync(join(options.stateDir, "connection-intents.sqlite"));
  await expect(mountPersonalVault(options)).rejects.toThrow(/EISDIR/);
  checkReleased(1);
});

test("invalid enrollment origin releases both databases", async () => {
  const { options, checkReleased } = mountOptions();
  options.pageOrigin = "https://example.com/path";
  await expect(mountPersonalVault(options)).rejects.toThrow("Invalid enrollment origin");
  checkReleased(2);
});

test("a receipt installation failure retires the outbox and both databases even if cleanup throws", async () => {
  const { options, checkReleased } = mountOptions();
  const close = vi.fn(() => {
    throw Error("outbox close failed");
  });
  options.connectNotices = () => ({ hasRoute: () => false, async retry() {}, close });
  options.installReceipt = () => {
    throw Error("receipt setup failed");
  };
  await expect(mountPersonalVault(options)).rejects.toThrow("receipt setup failed");
  expect(close).toHaveBeenCalledOnce();
  checkReleased(2);
});

test("failed connector initialization cleans both stores despite a SQLite close failure", async () => {
  const { options, checkReleased, failNextClose } = mountOptions();
  options.fetch = async () => {
    throw Error("unavailable");
  };
  failNextClose();
  await expect(mountPersonalVault(options)).rejects.toThrow("runtime authentication probe failed");
  checkReleased(2);
});

test("mounted shutdown reports a failed grant close and still releases both copies", async () => {
  const { options, checkReleased, failNextClose } = mountOptions();
  const vault = await mountPersonalVault(options);
  failNextClose();
  await expect(vault.close()).rejects.toMatchObject({
    message: "Personal vault close failed",
    errors: [{ message: "Personal vault grant store close failed" }],
  });
  checkReleased(2);
});
