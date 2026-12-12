import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as C,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import {
  checkDirectoryBinding,
  descriptorDirectory,
  openDirectoryNoLinks,
} from "./directory-descriptor.js";
import type { OwnedFileRead, OwnedFileWrite, OwnedFileAppend } from "./types.js";

type Mode = "read" | "create" | "writeAtomic" | "append";
interface Rule {
  readonly ref: string;
  readonly modes: readonly Mode[];
  readonly maxBytes: number;
}
interface BindOptions {
  readonly staging?: string;
  readonly readableByOthers?: boolean;
}
interface Pinned {
  readonly root: string;
  readonly fd: number;
  readonly forbidden: number;
}
const SEGMENT = /^\w[\w.-]*$/;
const MAX_BYTES = 1024 * 1024 * 1024;
const DIRECTORY = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;

function isMissing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
function owned(fd: number, kind: "directory" | "file", forbidden: number) {
  const st = fstatSync(fd);
  if (
    (kind === "directory" ? !st.isDirectory() : !st.isFile() || st.nlink !== 1) ||
    st.uid !== process.getuid?.() ||
    (st.mode & forbidden) !== 0
  )
    throw new Error("Owned file storage is not private");
  return st;
}
function pin(root: string, forbidden: number): Pinned {
  const fd = openDirectoryNoLinks(root);
  try {
    owned(fd, "directory", forbidden);
    return { root, fd, forbidden };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
function openLeaf(path: string, flags: number) {
  try {
    return openSync(path, flags | C.O_NOFOLLOW | C.O_NONBLOCK, 0o600);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}
function writeAll(file: number, bytes: Uint8Array) {
  for (let n = 0; n < bytes.byteLength;) n += writeSync(file, bytes, n);
  fsyncSync(file);
}
function stage(dir: string, bytes: Uint8Array) {
  const temp = `${dir}/.mint-${randomUUID()}`;
  const file = openSync(temp, C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW, 0o600);
  try {
    writeAll(file, bytes);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  } finally {
    closeSync(file);
  }
  return temp;
}
const LEGACY_JSON_LEAF = "*.json";
function isPatternPart(part: string) {
  const [prefix = "", suffix = "", extra] = part.split("*");
  return extra === undefined && (part === "*" || SEGMENT.test(`${prefix}x${suffix}`));
}
function matchesPart(part: string, actual: string) {
  if (part === LEGACY_JSON_LEAF)
    return (
      actual.endsWith(".json") &&
      !actual.includes("..") &&
      !actual.includes("\\") &&
      !actual.includes("\0")
    );
  if (!SEGMENT.test(actual)) return false;
  const [prefix = "", suffix] = part.split("*");
  return suffix === undefined
    ? part === actual
    : actual.length >= prefix.length + suffix.length &&
        actual.startsWith(prefix) &&
        actual.endsWith(suffix);
}
function compile(rules: readonly Rule[]) {
  return rules.map((rule) => {
    const pattern = rule.ref.split("/");
    if (
      !pattern.every((part, i) =>
        part === LEGACY_JSON_LEAF ? i === pattern.length - 1 : isPatternPart(part),
      ) ||
      rules.some((other) => other !== rule && other.ref === rule.ref) ||
      !Number.isSafeInteger(rule.maxBytes) ||
      rule.maxBytes < 0 ||
      rule.maxBytes > MAX_BYTES
    )
      throw new Error("Invalid owned file policy");
    return Object.freeze({ ...rule, pattern, modes: [...rule.modes] });
  });
}
interface SubRoot {
  readonly depth: number;
  check(dir: number): void;
}
function walk<T>(
  pinned: Pinned,
  parts: readonly string[],
  create: boolean,
  operate: (dir: number, leaf: string) => T,
  subRoot?: SubRoot,
): T | undefined {
  checkDirectoryBinding(pinned.root, pinned.fd);
  owned(pinned.fd, "directory", pinned.forbidden);
  const held: number[] = [];
  try {
    let dir = pinned.fd;
    for (const part of parts.slice(0, -1)) {
      const path = `${descriptorDirectory(dir)}/${part}`;
      let next: number;
      try {
        next = openSync(path, DIRECTORY);
      } catch (error) {
        if (!isMissing(error)) throw error;
        if (!create) return undefined;
        mkdirSync(path, { mode: 0o700 });
        next = openSync(path, DIRECTORY);
      }
      held.push(next);
      owned(next, "directory", pinned.forbidden);
      dir = next;
      if (held.length === subRoot?.depth) subRoot.check(next);
    }
    return operate(dir, parts.at(-1)!);
  } finally {
    for (const each of held) closeSync(each);
  }
}
function readLeaf(path: string, limit: number, forbidden: number) {
  const file = openLeaf(path, C.O_RDONLY);
  if (file === undefined) return undefined;
  try {
    const { size } = owned(file, "file", forbidden);
    if (size > limit) throw new Error("Owned file read limit exceeded");
    const bytes = Buffer.alloc(size);
    for (let n = 0; n < size;) {
      const got = readSync(file, bytes, n, size - n, n);
      if (!got) throw new Error("Owned file truncated");
      n += got;
    }
    return bytes;
  } finally {
    closeSync(file);
  }
}
function appendLeaf(path: string, bytes: Uint8Array, limit: number, forbidden: number) {
  const file = openSync(
    path,
    C.O_WRONLY | C.O_APPEND | C.O_CREAT | C.O_NOFOLLOW | C.O_NONBLOCK,
    0o600,
  );
  try {
    if (owned(file, "file", forbidden).size + bytes.byteLength > limit)
      throw new Error("Owned file append limit exceeded");
    writeAll(file, bytes);
  } finally {
    closeSync(file);
  }
}
function replaceLeaf(
  dir: string,
  leaf: string,
  bytes: Uint8Array,
  {
    staging,
    forbidden,
    create,
  }: { staging: Pinned | undefined; forbidden: number; create: boolean },
) {
  const target = `${dir}/${leaf}`;
  const existing = openLeaf(target, C.O_RDONLY);
  if (existing !== undefined) {
    try {
      owned(existing, "file", forbidden);
    } finally {
      closeSync(existing);
    }
  }
  if (create) {
    if (staging) checkDirectoryBinding(staging.root, staging.fd);
    const temp = stage(staging ? descriptorDirectory(staging.fd) : dir, bytes);
    try {
      linkSync(temp, target);
    } finally {
      unlinkSync(temp);
    }
    return;
  }
  const temp = stage(dir, bytes);
  try {
    renameSync(temp, target);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

function pinnedSubRoot(prefix: string): SubRoot {
  const head = prefix.split("/");
  if (!head.every((part) => SEGMENT.test(part))) throw new Error("Invalid owned file sub-root");
  let identity: string | undefined;
  return {
    depth: head.length,
    check(dir) {
      const { dev, ino } = fstatSync(dir, { bigint: true });
      identity ??= `${dev}:${ino}`;
      if (identity !== `${dev}:${ino}`) throw new Error("Owned file sub-root changed");
    },
  };
}

export function bindOwnedFiles(root: string, rules: readonly Rule[], options: BindOptions = {}) {
  const permissions = compile(rules);
  const pinned = pin(root, options.readableByOthers ? 0o022 : 0o077);
  let staging: Pinned | undefined;
  try {
    if (options.staging) staging = pin(options.staging, 0o077);
  } catch (error) {
    closeSync(pinned.fd);
    throw error;
  }
  let closed = false;
  function run<T>(
    ref: string,
    mode: Mode,
    operate: (dir: string, leaf: string, rule: Rule) => T,
    subRoot?: SubRoot,
  ) {
    const parts = ref.split("/");
    const rule = permissions.find(
      ({ pattern }) =>
        pattern.length === parts.length &&
        pattern.every((part, index) => matchesPart(part, parts[index]!)),
    );
    if (closed || !rule?.modes.includes(mode))
      throw new Error("Owned file operation not permitted");
    return walk(
      pinned,
      parts,
      mode !== "read",
      (dir, leaf) => {
        const result = operate(descriptorDirectory(dir), leaf, rule);
        if (mode !== "read") fsyncSync(dir);
        return result;
      },
      subRoot,
    );
  }
  function write(
    ref: string,
    bytes: Uint8Array,
    mode: "create" | "writeAtomic",
    subRoot?: SubRoot,
  ) {
    return run(
      ref,
      mode,
      (dir, leaf, rule) => {
        if (bytes.byteLength > rule.maxBytes) throw new Error("Owned file write limit exceeded");
        replaceLeaf(dir, leaf, bytes, {
          staging: mode === "create" ? staging : undefined,
          forbidden: pinned.forbidden,
          create: mode === "create",
        });
      },
      subRoot,
    );
  }
  function operations(scope: (ref: string) => string, subRoot?: SubRoot) {
    const files: OwnedFileRead & OwnedFileWrite & OwnedFileAppend = Object.freeze({
      read: (ref: string) =>
        run(
          scope(ref),
          "read",
          (dir, leaf, rule) => readLeaf(`${dir}/${leaf}`, rule.maxBytes, pinned.forbidden),
          subRoot,
        ),
      create: (ref: string, bytes: Uint8Array) => write(scope(ref), bytes, "create", subRoot),
      writeAtomic: (ref: string, bytes: Uint8Array) =>
        write(scope(ref), bytes, "writeAtomic", subRoot),
      append: (ref: string, bytes: Uint8Array) =>
        run(
          scope(ref),
          "append",
          (dir, leaf, rule) => appendLeaf(`${dir}/${leaf}`, bytes, rule.maxBytes, pinned.forbidden),
          subRoot,
        ),
    });
    return files;
  }
  function narrow(prefix: string) {
    return operations((ref) => `${prefix}/${ref}`, pinnedSubRoot(prefix));
  }
  return {
    files: operations((ref) => ref),
    narrow,
    close() {
      if (closed) return;
      closed = true;
      closeSync(pinned.fd);
      if (staging) closeSync(staging.fd);
    },
  };
}
