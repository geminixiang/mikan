import { timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function withImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    if (db.isTransaction) db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isHttpsOrLoopbackUrl(url: URL): boolean {
  return (
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
  );
}

export function validatedIssuer(url: URL | null, adminToken: string) {
  return !!adminToken.trim() &&
    !!url &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    isHttpsOrLoopbackUrl(url)
    ? url
    : undefined;
}

export function equalHexDigest(actual: unknown, expected: string): boolean {
  if (typeof actual !== "string") return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

export const signedStores = Object.freeze({
  installation: "personal-vault.sqlite",
  enrollment: "connection-intents.sqlite",
});
export interface SignedStore {
  signingKey: Uint8Array;
  stateDir: string;
}
interface SignedDatabase extends ReturnType<typeof privateDatabase> {
  key: Buffer;
  close(): void;
}
export function failVaultSetup(error: unknown, cleanup: readonly (() => void)[]): never {
  for (const close of cleanup) {
    try {
      close();
    } catch {
      continue;
    }
  }
  throw error;
}
export function signedDatabase<T extends { close(): void }>(
  options: SignedStore,
  kind: keyof typeof signedStores,
  initialize: (database: SignedDatabase) => T,
) {
  const { signingKey } = options;
  if (signingKey.length < 32) throw new Error(`Missing ${kind} signing key`);
  const { db, current } = privateDatabase(options.stateDir, signedStores[kind]);
  let key: Buffer | undefined;
  function close() {
    try {
      db.close();
    } finally {
      key?.fill(0);
    }
  }
  try {
    key = Buffer.from(signingKey);
    return initialize({ db, current, key, close });
  } catch (error) {
    failVaultSetup(error, [close]);
  }
}

export function privateDatabase(dir: string, name: string) {
  const root = realpathSync(dir);
  const directory = lstatSync(root);
  if (
    root !== resolve(dir) ||
    !directory.isDirectory() ||
    directory.uid !== process.getuid?.() ||
    (directory.mode & 0o077) !== 0
  )
    throw new Error("Expected a private Vault directory");
  const path = join(root, name);
  const fd = openSync(
    path,
    constants.O_NOFOLLOW | constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const file = fstatSync(fd);
    if (
      !file.isFile() ||
      file.uid !== directory.uid ||
      file.nlink !== 1 ||
      (file.mode & 0o077) !== 0
    )
      throw new Error("Expected a private Vault file");
    const db = new DatabaseSync(path);
    const current = () => {
      try {
        const d = lstatSync(root);
        const f = lstatSync(path);
        return (
          realpathSync(root) === root &&
          d.dev === directory.dev &&
          d.ino === directory.ino &&
          f.dev === file.dev &&
          f.ino === file.ino &&
          f.nlink === 1 &&
          (d.mode & 0o077) === 0 &&
          (f.mode & 0o077) === 0
        );
      } catch {
        return false;
      }
    };
    if (!current()) {
      db.close();
      throw new Error("Vault root changed");
    }
    return { db, current };
  } finally {
    closeSync(fd);
  }
}
