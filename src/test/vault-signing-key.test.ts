import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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

    const first = openInstallationSigningKey(root).key;
    const second = openInstallationSigningKey(root).key;

    expect(first).toHaveLength(32);
    expect(Buffer.from(second).equals(Buffer.from(first))).toBe(true);
    expect(statSync(join(root, KEY)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(root, KEY))).toHaveLength(32);
  });

  test("two installations get different keys", () => {
    const a = openInstallationSigningKey(vaultRoot()).key;
    const b = openInstallationSigningKey(vaultRoot()).key;

    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });

  test("a missing key with no grants generates a fresh key and quarantines nothing", () => {
    const root = vaultRoot();

    const opened = openInstallationSigningKey(root);

    expect(opened.key).toHaveLength(32);
    expect(opened.quarantined).toBeUndefined();
  });

  test("a missing key quarantines every key-signed store, never reads it again, and makes a fresh key", () => {
    const root = vaultRoot();
    const old = openInstallationSigningKey(root).key;
    for (const name of [
      "personal-vault.sqlite",
      "personal-vault.sqlite-wal",
      "connection-intents.sqlite",
    ]) {
      writeFileSync(join(root, name), name);
    }
    writeFileSync(join(root, "open-connector-mint-intents.json"), "{}");
    rmSync(join(root, KEY));

    const opened = openInstallationSigningKey(root);

    expect(Buffer.from(opened.key).equals(Buffer.from(old))).toBe(false);
    expect(opened.quarantined).toBeDefined();
    const quarantine = readdirSync(root).filter((name) => name.startsWith("quarantine-"));
    expect(quarantine).toHaveLength(1);
    expect(join(root, quarantine[0]!)).toBe(opened.quarantined);
    expect(readdirSync(root).toSorted()).toEqual(
      [KEY, "open-connector-mint-intents.json", quarantine[0]!].toSorted(),
    );
    expect(readdirSync(opened.quarantined!).toSorted()).toEqual(
      [
        "connection-intents.sqlite",
        "personal-vault.sqlite",
        "personal-vault.sqlite-wal",
      ].toSorted(),
    );
    expect(statSync(opened.quarantined!).mode & 0o777).toBe(0o700);
    expect(openInstallationSigningKey(root).quarantined).toBeUndefined();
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

  test("a pre-planted quarantine symlink cannot redirect the grant stores out of the vault", () => {
    const root = vaultRoot();
    const outside = join(vaultRoot(), "..", "outside");
    mkdirSync(outside, { mode: 0o700 });
    symlinkSync(outside, join(root, "quarantine"));
    writeFileSync(join(root, "personal-vault.sqlite"), "grants");

    const opened = openInstallationSigningKey(root);

    expect(readdirSync(outside)).toEqual([]);
    expect(opened.quarantined?.startsWith(join(root, "quarantine-"))).toBe(true);
    expect(lstatSync(opened.quarantined!).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(opened.quarantined!, "personal-vault.sqlite"), "utf8")).toBe("grants");
  });

  test("a key-signed store that is a symlink is refused: nothing moves and no key is made", () => {
    const root = vaultRoot();
    const elsewhere = join(vaultRoot(), "grants.sqlite");
    writeFileSync(elsewhere, "elsewhere");
    symlinkSync(elsewhere, join(root, "personal-vault.sqlite"));

    expect(() => openInstallationSigningKey(root)).toThrow(/symbolic link/);
    expect(readdirSync(root)).toEqual(["personal-vault.sqlite"]);
    expect(readFileSync(elsewhere, "utf8")).toBe("elsewhere");
  });

  test("a vault root that is a symlink is refused", () => {
    const real = vaultRoot();
    const link = join(vaultRoot(), "..", "linked-vault");
    symlinkSync(real, link);
    writeFileSync(join(real, "personal-vault.sqlite"), "grants");

    expect(() => openInstallationSigningKey(link)).toThrow(/symbolic link/);
    expect(readdirSync(real)).toEqual(["personal-vault.sqlite"]);
  });
});
