import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { openInstallationSigningKey } from "../vault/signing-key.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function vaultRoot(): string {
  const root = join(realpathSync(mkdtempSync(join(tmpdir(), "mikan-signing-"))), "personal-vault");
  roots.push(root);
  mkdirSync(root, { mode: 0o700 });
  return root;
}

const KEY = "installation-signing.key";

describe("the installation signing key", () => {
  test("is created once as 32 private random bytes and read back unchanged", () => {
    const root = vaultRoot();

    const first = openInstallationSigningKey(root);
    const second = openInstallationSigningKey(root);

    expect(first).toHaveLength(32);
    expect(Buffer.from(second).equals(Buffer.from(first))).toBe(true);
    expect(statSync(join(root, KEY)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(root, KEY))).toHaveLength(32);
  });

  test("two installations get different keys", () => {
    const a = openInstallationSigningKey(vaultRoot());
    const b = openInstallationSigningKey(vaultRoot());

    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });

  test("a missing key on an install that already holds grants fails closed", () => {
    const root = vaultRoot();
    writeFileSync(join(root, "personal-vault.sqlite"), "");

    expect(() => openInstallationSigningKey(root)).toThrow(/re-run \/login/);
    expect(() => statSync(join(root, KEY))).toThrow();
  });

  test("a key that is a link is refused", () => {
    const root = vaultRoot();
    const elsewhere = join(vaultRoot(), "other.key");
    writeFileSync(elsewhere, Buffer.alloc(32, 1), { mode: 0o600 });
    symlinkSync(elsewhere, join(root, KEY));

    expect(() => openInstallationSigningKey(root)).toThrow();
  });

  test("a key readable by others is refused", () => {
    const root = vaultRoot();
    openInstallationSigningKey(root);
    chmodSync(join(root, KEY), 0o644);

    expect(() => openInstallationSigningKey(root)).toThrow(/private/);
  });

  test("a key of the wrong length is refused, never replaced", () => {
    const root = vaultRoot();
    writeFileSync(join(root, KEY), Buffer.alloc(16, 1), { mode: 0o600 });

    expect(() => openInstallationSigningKey(root)).toThrow(/32 bytes/);
    expect(readFileSync(join(root, KEY))).toHaveLength(16);
  });
});
