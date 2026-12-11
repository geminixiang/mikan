import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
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
const GRANTS_FILENAME = "personal-vault.sqlite";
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

export function openInstallationSigningKey(root: string): Uint8Array {
  const path = join(root, KEY_FILENAME);
  if (!existsSync(path)) {
    if (existsSync(join(root, GRANTS_FILENAME))) {
      throw new Error(
        "The installation signing key is missing while personal grants exist; they cannot be verified, so each person must re-run /login",
      );
    }
    createKey(root, path);
  }
  return readKey(path);
}
