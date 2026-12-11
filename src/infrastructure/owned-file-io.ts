import { randomUUID } from "node:crypto";
import {
  constants as C,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
  readSync,
  fsyncSync,
  fstatSync,
  renameSync,
  unlinkSync,
} from "node:fs";

function opened(ref: string, flags: number) {
  try {
    return openSync(ref, flags | C.O_NOFOLLOW | C.O_NONBLOCK, 0o600);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}
function privateSize(fd: number) {
  const st = fstatSync(fd);
  if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0)
    throw new Error("Not a private regular file");
  return st.size;
}
function atomic(ref: string, bytes: Buffer) {
  const temp = `.mint-${randomUUID()}`;
  const fd = openSync(temp, C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW, 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, ref);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}
function readBytes(fd: number, size: number, limit: number) {
  if (size > limit) throw new Error("Read limit exceeded");
  const bytes = Buffer.alloc(size);
  let n = 0;
  while (n < size) {
    const got = readSync(fd, bytes, n, size - n, n);
    if (!got) throw new Error("File truncated");
    n += got;
  }
  return bytes;
}
function operate(ref: string, mode: string, limit: number) {
  const existing = opened(ref, C.O_RDONLY);
  if (existing !== undefined) {
    try {
      const size = privateSize(existing);
      if (mode === "read") {
        writeFileSync(1, readBytes(existing, size, limit));
        return;
      }
    } finally {
      closeSync(existing);
    }
  } else if (mode === "read") {
    process.exitCode = 3;
    return;
  }
  const bytes = readFileSync(0);
  if (bytes.length > limit) throw new Error("Write limit exceeded");
  if (mode === "writeAtomic") atomic(ref, bytes);
  else if (mode === "append") {
    const fd = opened(ref, C.O_WRONLY | C.O_APPEND | C.O_CREAT);
    if (fd === undefined) throw new Error("Missing file");
    try {
      if (privateSize(fd) + bytes.length > limit) throw new Error("Append limit exceeded");
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } else throw new Error("Unknown operation");
  fsyncSync(3);
}
const [ref, mode, limit] = process.argv.slice(2);
const root = fstatSync(3);
const cwd = openSync(".", C.O_DIRECTORY | C.O_RDONLY);
try {
  const actual = fstatSync(cwd);
  if (
    !root.isDirectory() ||
    root.dev !== actual.dev ||
    root.ino !== actual.ino ||
    root.uid !== process.getuid?.() ||
    (root.mode & 0o077) !== 0
  )
    throw new Error("Vault root changed");
  if (
    !ref ||
    !mode ||
    !/^\w[\w.-]*$/.test(ref) ||
    !Number.isSafeInteger(Number(limit)) ||
    Number(limit) < 0
  )
    throw new Error("Invalid file operation");
  operate(ref, mode, Number(limit));
} finally {
  closeSync(cwd);
}
