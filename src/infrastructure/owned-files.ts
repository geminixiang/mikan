import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as C,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import * as disk from "./directory-descriptor.js";
import { errorCode } from "../unknown-values.js";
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
function owned(fd: number, kind: "directory" | "file", forbidden: number) {
  const st = fstatSync(fd);
  if (!disk.safeStateEntry(st, kind, forbidden))
    throw new Error("Owned file storage is not private");
  return st;
}
function pin(root: string, forbidden: number): Pinned {
  const fd = disk.openDirectoryNoLinks(root);
  try {
    owned(fd, "directory", forbidden);
    return { root, fd, forbidden };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
function writeAll(file: number, bytes: Uint8Array) {
  writeFileSync(file, bytes);
  fsyncSync(file);
}
function stage(dir: string, bytes: Uint8Array) {
  const temp = `${dir}/.mint-${randomUUID()}`;
  const file = openSync(temp, C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW, 0o600);
  disk.withDescriptor(file, (fd) => {
    try {
      writeAll(fd, bytes);
    } catch (error) {
      unlinkSync(temp);
      throw error;
    }
  });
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
function openOwnedSubdirectory(path: string, mode: Mode) {
  try {
    return disk.openDirectory(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    if (mode === "read") return undefined;
    mkdirSync(path, { mode: 0o700 });
    return disk.openDirectory(path);
  }
}
function readLeaf(path: string, limit: number, forbidden: number) {
  return disk.withReaderIfPresent(path, (fd) => {
    const { size } = owned(fd, "file", forbidden);
    if (size > limit) throw new Error("Owned file read limit exceeded");
    return disk.readExact(fd, size, "Owned file truncated");
  });
}
function appendLeaf(path: string, bytes: Uint8Array, limit: number, forbidden: number) {
  const file = openSync(
    path,
    C.O_WRONLY | C.O_APPEND | C.O_CREAT | C.O_NOFOLLOW | C.O_NONBLOCK,
    0o600,
  );
  disk.withDescriptor(file, (fd) => {
    if (owned(fd, "file", forbidden).size + bytes.byteLength > limit)
      throw new Error("Owned file append limit exceeded");
    writeAll(fd, bytes);
  });
}
interface ReplaceOptions {
  staging: Pinned | undefined;
  forbidden: number;
  mode: "create" | "writeAtomic";
}
function replaceLeaf(dir: string, target: string, bytes: Uint8Array, options: ReplaceOptions) {
  const { staging, forbidden, mode } = options;
  disk.withReaderIfPresent(target, (fd) => owned(fd, "file", forbidden));
  if (staging) disk.checkDirectoryBinding(staging.root, staging.fd);
  const temp = stage(staging ? disk.descriptorDirectory(staging.fd) : dir, bytes);
  let renamed = false;
  try {
    if (mode === "create") linkSync(temp, target);
    else {
      renameSync(temp, target);
      renamed = true;
    }
  } finally {
    if (!renamed) unlinkSync(temp);
  }
}

function pinnedSubRoot(prefix: string): SubRoot {
  const head = prefix.split("/");
  if (!head.every((part) => SEGMENT.test(part))) throw new Error("Invalid owned file sub-root");
  let identity: string | undefined;
  return {
    depth: head.length,
    check(dir) {
      const current = disk.inodeId(fstatSync(dir, { bigint: true }));
      identity ??= current;
      if (identity !== current) throw new Error("Owned file sub-root changed");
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
  function operations(scope: (ref: string) => string, subRoot?: SubRoot) {
    function run<T>(
      ref: string,
      mode: Mode,
      operate: (dir: string, path: string, limit: number) => T,
    ) {
      const parts = scope(ref).split("/");
      const rule = permissions.find(
        ({ pattern }) =>
          pattern.length === parts.length &&
          pattern.every((part, index) => matchesPart(part, parts[index]!)),
      );
      if (closed || !rule?.modes.includes(mode))
        throw new Error("Owned file operation not permitted");
      disk.checkDirectoryBinding(pinned.root, pinned.fd);
      owned(pinned.fd, "directory", pinned.forbidden);
      return disk.withDirectoryDescendant(
        pinned.fd,
        parts.slice(0, -1),
        (dir) => {
          const base = disk.descriptorDirectory(dir);
          const result = operate(base, `${base}/${parts.at(-1)!}`, rule.maxBytes);
          if (mode !== "read") fsyncSync(dir);
          return result;
        },
        (path) => openOwnedSubdirectory(path, mode),
        (dir, depth) => {
          owned(dir, "directory", pinned.forbidden);
          if (depth === subRoot?.depth) subRoot.check(dir);
        },
      );
    }
    function write(ref: string, bytes: Uint8Array, mode: "create" | "writeAtomic") {
      run(ref, mode, (dir, path, limit) => {
        if (bytes.byteLength > limit) throw new Error("Owned file write limit exceeded");
        replaceLeaf(dir, path, bytes, {
          staging: mode === "create" ? staging : undefined,
          forbidden: pinned.forbidden,
          mode,
        });
      });
    }
    return Object.freeze<OwnedFileRead & OwnedFileWrite & OwnedFileAppend>({
      read: (ref) => run(ref, "read", (_, path, limit) => readLeaf(path, limit, pinned.forbidden)),
      create: (ref, bytes) => write(ref, bytes, "create"),
      writeAtomic: (ref, bytes) => write(ref, bytes, "writeAtomic"),
      append: (ref, bytes) =>
        run(ref, "append", (_, path, limit) => appendLeaf(path, bytes, limit, pinned.forbidden)),
    });
  }
  return {
    files: operations((ref) => ref),
    narrow(prefix: string) {
      return operations((ref) => `${prefix}/${ref}`, pinnedSubRoot(prefix));
    },
    close() {
      if (closed) return;
      closed = true;
      closeSync(pinned.fd);
      if (staging) closeSync(staging.fd);
    },
  };
}
