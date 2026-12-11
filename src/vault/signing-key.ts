import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

const KEY_FILENAME = "installation-signing.key";
const KEY_SIGNED_STORES = ["personal-vault.sqlite", "connection-intents.sqlite"];
const QUARANTINE_DIRNAME = "quarantine";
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
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  } finally {
    unlinkSync(staged);
  }
}

function isKeySigned(name: string): boolean {
  return KEY_SIGNED_STORES.some((store) => name === store || name.startsWith(`${store}-`));
}

function quarantineKeySignedStores(root: string): string | undefined {
  const signed = readdirSync(root).filter(isKeySigned);
  if (signed.length === 0) return undefined;
  mkdirSync(join(root, QUARANTINE_DIRNAME), { mode: 0o700, recursive: true });
  const destination = join(root, QUARANTINE_DIRNAME, `${Date.now()}-${randomUUID()}`);
  mkdirSync(destination, { mode: 0o700 });
  for (const name of signed) renameSync(join(root, name), join(destination, name));
  return destination;
}

export function openInstallationSigningKey(root: string): Readonly<{
  key: Uint8Array;
  quarantined?: string;
}> {
  const path = join(root, KEY_FILENAME);
  if (existsSync(path)) return Object.freeze({ key: readKey(path) });
  const quarantined = quarantineKeySignedStores(root);
  createKey(root, path);
  return Object.freeze({ key: readKey(path), quarantined });
}
