import { errorCode } from "../unknown-values.js";
import {
  constants,
  closeSync,
  openSync,
  fstatSync,
  readSync,
  type BigIntStats,
  type Stats,
} from "node:fs";
import { resolve } from "node:path";

const noFollow = constants.O_RDONLY | constants.O_NOFOLLOW;
export const openDirectory = (path: string) => openSync(path, noFollow | constants.O_DIRECTORY);
export const openReader = (path: string, kind: "file" | "directory" = "file") =>
  openSync(
    path,
    noFollow | constants.O_NONBLOCK | (kind === "directory" ? constants.O_DIRECTORY : 0),
  );

export function withReader<T>(path: string, read: (fd: number) => T) {
  return withDescriptor(openReader(path), read);
}

export function withReaderIfPresent<T>(
  path: string,
  read: (fd: number) => T,
  openFailure?: string,
) {
  let fd: number;
  try {
    fd = openReader(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    if (openFailure) throw new Error(openFailure, { cause: error });
    throw error;
  }
  return withDescriptor(fd, read);
}

export function readExact(fd: number, size: number, truncated: string, position = 0) {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const count = readSync(fd, bytes, offset, size - offset, position + offset);
    if (!count) throw Error(truncated);
    offset += count;
  }
  return bytes;
}

export function createIfMissing(create: () => void) {
  try {
    create();
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
}

export function sameInode(a: Stats | BigIntStats, b: Stats | BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino;
}
export const inodeId = (stat: BigIntStats) => `${stat.dev}:${stat.ino}`;
export function safeStateEntry(
  stat: Stats | BigIntStats,
  kind: "directory" | "file",
  forbidden = 0o022,
) {
  return kind === "file" ? safeStateFile(stat, forbidden) : safeStateDirectory(stat, forbidden);
}
function statePermissions(stat: Stats | BigIntStats, forbidden: number, uid: number | undefined) {
  return Number(stat.uid) === uid && !(Number(stat.mode) & forbidden);
}
export function safeStateDirectory(
  stat: Stats | BigIntStats,
  forbidden = 0o022,
  uid = process.getuid?.(),
) {
  return stat.isDirectory() && statePermissions(stat, forbidden, uid);
}
export function safeStateFile(
  stat: Stats | BigIntStats,
  forbidden = 0o022,
  uid = process.getuid?.(),
) {
  return stat.isFile() && Number(stat.nlink) === 1 && statePermissions(stat, forbidden, uid);
}

export function sameBinding(a: Stats | BigIntStats, b: Stats | BigIntStats) {
  return sameInode(a, b) && a.uid === b.uid && a.mode === b.mode;
}
export const fileVersion = (stat: BigIntStats) => `${inodeId(stat)}:${stat.ctimeNs}`;

export function withDirectory<T>(path: string, use: (fd: number, stat: BigIntStats) => T) {
  return withDescriptor(openDirectory(path), (fd) => use(fd, fstatSync(fd, { bigint: true })));
}

export function withDescriptor<T>(fd: number, use: (fd: number) => T): T {
  try {
    return use(fd);
  } finally {
    closeSync(fd);
  }
}

export function descriptorDirectory(fd: number) {
  if (process.platform === "linux") return `/proc/self/fd/${fd}`;
  if (process.platform === "darwin") {
    const st = fstatSync(fd, { bigint: true });
    return `/.vol/${st.dev}/${st.ino}`;
  }
  throw new Error("Descriptor-relative directories unavailable");
}

export function openDirectoryNoLinks(path: string) {
  if (path !== resolve(path)) throw new Error("Expected an absolute canonical directory");
  let parent = openDirectory("/");
  try {
    for (const leaf of path.slice(1).split("/").filter(Boolean)) {
      const child = openDirectory(`${descriptorDirectory(parent)}/${leaf}`);
      closeSync(parent);
      parent = child;
    }
    return parent;
  } catch (error) {
    closeSync(parent);
    throw error;
  }
}

export function checkDirectoryBinding(path: string, fd: number) {
  withDescriptor(openDirectoryNoLinks(path), (current) => {
    const actual = fstatSync(current, { bigint: true });
    const expected = fstatSync(fd, { bigint: true });
    if (!sameInode(actual, expected)) throw new Error("Owned file root changed");
  });
}

export function withDirectoryDescendant<T>(
  root: number,
  names: readonly string[],
  use: (dir: number) => T,
): T;
export function withDirectoryDescendant<T>(
  root: number,
  names: readonly string[],
  use: (dir: number) => T,
  openChild: (path: string) => number | undefined,
  verify: (dir: number, depth: number) => void,
): T | undefined;
export function withDirectoryDescendant<T>(
  root: number,
  names: readonly string[],
  use: (dir: number) => T,
  openChild: (path: string) => number | undefined = openDirectory,
  verify?: (dir: number, depth: number) => void,
): T | undefined {
  const held: number[] = [];
  try {
    let dir = root;
    for (const name of names) {
      const child = openChild(`${descriptorDirectory(dir)}/${name}`);
      if (child === undefined) return undefined;
      held.push(child);
      dir = child;
      verify?.(dir, held.length);
    }
    return use(dir);
  } finally {
    for (const child of held) closeSync(child);
  }
}
