import { randomBytes, randomUUID } from "node:crypto";
import {
  type Stats,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { descriptorDirectory } from "../infrastructure/directory-descriptor.js";
import { signedStores } from "./private-database.js";
import { errorCode } from "../unknown-values.js";

const KEY_FILENAME = "installation-signing.key";
const KEY_SIGNED_STORES = Object.values(signedStores);
const QUARANTINE_PREFIX = "quarantine-";
const KEY_BYTES = 32;

function readKey(path: string): Uint8Array {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("The installation signing key is not a regular file");
    if (stat.uid !== process.getuid?.() || stat.mode & 0o077) {
      throw new Error("The installation signing key is not private");
    }
    if (stat.size !== KEY_BYTES) throw new Error(`The installation signing key is not 32 bytes`);
    const key = Buffer.alloc(KEY_BYTES);
    if (readSync(fd, key, 0, KEY_BYTES, 0) !== KEY_BYTES) {
      throw new Error("The installation signing key is not 32 bytes");
    }
    return key;
  } finally {
    closeSync(fd);
  }
}

function createKey(root: string, path: string): void {
  const staged = join(root, `.${KEY_FILENAME}.${randomUUID()}.tmp`);
  const fd = openSync(
    staged,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      writeSync(fd, randomBytes(KEY_BYTES));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(staged, path);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
  } finally {
    unlinkSync(staged);
  }
}

function isKeySigned(name: string): boolean {
  return KEY_SIGNED_STORES.some((store) => name === store || name.startsWith(`${store}-`));
}

interface PinnedRoot {
  readonly path: string;
  readonly base: string;
  readonly dev: number;
  readonly ino: number;
  readonly fd: number;
}

function assertOwnedPrivate(stat: Stats, what: string): void {
  if (stat.uid !== process.getuid?.() || stat.mode & 0o077) {
    throw new Error(`${what} is not owned by this user and private`);
  }
}

function pinRoot(root: string): PinnedRoot {
  let fd: number;
  try {
    fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    throw new Error(`The vault root must be a directory, not a symbolic link: ${root}`, {
      cause: error,
    });
  }
  const stat = fstatSync(fd);
  try {
    assertOwnedPrivate(stat, "The vault root");
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  let base: string;
  try {
    base = descriptorDirectory(fd);
  } catch {
    base = root;
  }
  return { path: root, base, dev: stat.dev, ino: stat.ino, fd };
}

function assertUnmoved(root: PinnedRoot): void {
  const stat = lstatSync(root.path);
  if (stat.isSymbolicLink() || stat.dev !== root.dev || stat.ino !== root.ino) {
    throw new Error(`The vault root was replaced: ${root.path}`);
  }
}

function quarantineKeySignedStores(root: PinnedRoot): string | undefined {
  const signed = readdirSync(root.base).filter(isKeySigned);
  if (signed.length === 0) return undefined;
  for (const name of signed) {
    const stat = lstatSync(join(root.base, name));
    if (stat.isSymbolicLink()) {
      throw new Error(`A key-signed vault store is a symbolic link: ${join(root.path, name)}`);
    }
    if (!stat.isFile()) throw new Error(`A key-signed vault store is not a regular file: ${name}`);
  }
  assertUnmoved(root);
  const name = `${QUARANTINE_PREFIX}${Date.now()}-${randomUUID()}`;
  mkdirSync(join(root.base, name), { mode: 0o700 });
  const created = lstatSync(join(root.base, name));
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(`The quarantine directory is not a real directory: ${name}`);
  }
  assertOwnedPrivate(created, "The quarantine directory");
  for (const store of signed) {
    renameSync(join(root.base, store), join(root.base, name, store));
  }
  assertUnmoved(root);
  return join(root.path, name);
}

export function openInstallationSigningKey(root: string): Readonly<{
  key: Uint8Array;
  quarantined?: string;
}> {
  const pinned = pinRoot(root);
  try {
    const path = join(pinned.base, KEY_FILENAME);
    if (existsSync(path)) return Object.freeze({ key: readKey(path) });
    const quarantined = quarantineKeySignedStores(pinned);
    createKey(pinned.base, path);
    assertUnmoved(pinned);
    return Object.freeze({ key: readKey(path), quarantined });
  } finally {
    closeSync(pinned.fd);
  }
}
