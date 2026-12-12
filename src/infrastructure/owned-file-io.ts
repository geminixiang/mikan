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
  linkSync,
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
function privateStaging() {
  const st = fstatSync(4, { bigint: true });
  if (!st.isDirectory() || st.uid !== BigInt(process.getuid!()) || (st.mode & 0o077n) !== 0n)
    throw new Error("Unsafe receipt staging root");
  if (process.platform === "linux") return "/proc/self/fd/4";
  if (process.platform === "darwin") return `/.vol/${st.dev}/${st.ino}`;
  throw new Error("Pinned staging unavailable");
}
function atomic(ref: string, bytes: Buffer, create: boolean) {
  const temp = `${create ? privateStaging() : "."}/.mint-${randomUUID()}`;
  const fd = openSync(temp, C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW, 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!create) {
      renameSync(temp, ref);
      return;
    }
    linkSync(temp, ref);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
  unlinkSync(temp);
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
  if (mode === "writeAtomic" || mode === "create") atomic(ref, bytes, mode === "create");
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
const root = fstatSync(3, { bigint: true });
if (process.platform === "linux") process.chdir("/proc/self/fd/3");
else if (process.platform === "darwin") process.chdir(`/.vol/${root.dev}/${root.ino}`);
else throw new Error("Pinned root unavailable");
const cwd = openSync(".", C.O_DIRECTORY | C.O_RDONLY);
try {
  const actual = fstatSync(cwd, { bigint: true });
  if (
    !root.isDirectory() ||
    root.dev !== actual.dev ||
    root.ino !== actual.ino ||
    root.uid !== BigInt(process.getuid!()) ||
    (root.mode & 0o077n) !== 0n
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
