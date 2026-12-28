import { Type, type Static, type TProperties, type TSchema } from "typebox";
import { Value } from "typebox/value";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { descriptorDirectory } from "./infrastructure/directory-descriptor.js";
import type { PinnedDirectory } from "./infrastructure/types.js";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { errorCode, errorMessage } from "./unknown-values.js";

export function optionalFields<T extends TProperties>(properties: T) {
  return Type.Partial(Type.Object(properties));
}

type JsonFailureKind = "syntax" | "shape" | "field";

type MalformedJsonMessage = (detail: string, kind: JsonFailureKind) => string;

const UNEXPECTED_JSON_SHAPE = "unexpected JSON shape";

export function ensureDirExists(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

function openFileNoFollow(path: string, flags: number, mode?: number, displayPath = path): number {
  const openFlags = flags | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
  try {
    return mode === undefined ? openSync(path, openFlags) : openSync(path, openFlags, mode);
  } catch (err) {
    if (errorCode(err) === "ELOOP") {
      throw new Error(`Refusing to follow a symbolic link: ${displayPath}`, { cause: err });
    }
    throw err;
  }
}

function assertRegularFile(fd: number, path: string): void {
  if (!fstatSync(fd).isFile()) {
    throw new Error(`Expected a regular file: ${path}`);
  }
}

function readIfPresent<T>(open: () => number, read: (fd: number) => T): T | undefined {
  let fd: number;
  try {
    fd = open();
  } catch (err) {
    if (errorCode(err) === "ENOENT") return undefined;
    throw err;
  }
  try {
    return read(fd);
  } finally {
    closeSync(fd);
  }
}

export function withReadableFileNoFollow<T>(
  path: string,
  read: (fd: number) => T,
  displayPath = path,
): T | undefined {
  return readIfPresent(
    () => openFileNoFollow(path, fsConstants.O_RDONLY, undefined, displayPath),
    read,
  );
}

function readRegularFileNoFollow<T>(path: string, read: (fd: number) => T): T | undefined {
  return readIfPresent(
    () => openFileNoFollow(path, fsConstants.O_RDONLY, 0o644),
    (fd) => {
      assertRegularFile(fd, path);
      return read(fd);
    },
  );
}

export function readTextFileNoFollowIfExists(path: string): string | undefined {
  return readRegularFileNoFollow(path, (fd) => readFileSync(fd, "utf-8"));
}

export function readSmallTextFileNoFollowIfExists(
  path: string,
  maxBytes: number,
): { text: string; mtimeMs: number } | undefined {
  return readRegularFileNoFollow(path, (fd) => {
    const { size, mtimeMs } = fstatSync(fd);
    if (size > maxBytes) throw new Error(`Expected at most ${maxBytes} bytes: ${path}`);
    const buffer = Buffer.alloc(maxBytes);
    const read = readSync(fd, buffer, 0, maxBytes, 0);
    return { text: buffer.subarray(0, read).toString("utf-8"), mtimeMs };
  });
}

export function openDirectoryNoFollow(dir: string): number {
  try {
    return openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    throw new Error(`Expected a directory that is not a symbolic link: ${dir}`, { cause: err });
  }
}

export function pinDirectoryNoFollow(dir: string): PinnedDirectory {
  const fd = openDirectoryNoFollow(dir);
  let base: string;
  try {
    base = descriptorDirectory(fd);
  } catch {
    base = dir;
  }
  return {
    pathOf(name) {
      if (basename(name) !== name || name === "." || name === "..") {
        throw new Error(`Expected a plain file name: ${name}`);
      }
      return join(base, name);
    },
    entries: () => readdirSync(base, { withFileTypes: true }),
    close: () => closeSync(fd),
  };
}

export function appendFileNoFollow(path: string, content: string): void {
  const fd = openFileNoFollow(
    path,
    fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT,
    0o644,
  );
  try {
    assertRegularFile(fd, path);
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

export function readTextFileIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf-8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}

export function readJsonFileIfExists<T>(
  path: string,
  validate: (value: unknown) => value is T,
  malformedMessage: MalformedJsonMessage,
): T | undefined {
  const raw = readTextFileIfExists(path);
  return raw === undefined ? undefined : parseJsonValue(raw, validate, malformedMessage);
}

export function readJsonSchemaFileIfExists<T extends TSchema>(
  path: string,
  schema: T,
  malformedMessage: MalformedJsonMessage,
): Static<T> | undefined {
  const raw = readTextFileIfExists(path);
  return raw === undefined ? undefined : parseJsonSchemaValue(raw, schema, malformedMessage);
}

function parseJson(raw: string, malformedMessage: MalformedJsonMessage): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    const detail = errorMessage(err);
    throw new Error(malformedMessage(detail, "syntax"), { cause: err });
  }
}

export function parseJsonValue<T>(
  raw: string,
  validate: (value: unknown) => value is T,
  malformedMessage: MalformedJsonMessage,
): T {
  const parsed = parseJson(raw, malformedMessage);
  if (!validate(parsed)) {
    throw new Error(malformedMessage(UNEXPECTED_JSON_SHAPE, "shape"));
  }
  return parsed;
}

export function parseJsonSchemaValue<T extends TSchema>(
  raw: string,
  schema: T,
  malformedMessage: MalformedJsonMessage,
): Static<T> {
  const parsed = parseJson(raw, malformedMessage);
  if (!Value.Check(schema, parsed)) {
    const firstError = Value.Errors(schema, parsed)[0];
    if (!firstError || firstError.instancePath === "" || firstError.instancePath === "/") {
      throw new Error(malformedMessage(UNEXPECTED_JSON_SHAPE, "shape"));
    }
    throw new Error(malformedMessage(`${firstError.instancePath}: ${firstError.message}`, "field"));
  }
  return parsed;
}

const PRIVATE_FILE_MODE = 0o600;

export function atomicWritePrivateFile(
  targetPath: string,
  content: string | Uint8Array,
  exclusive = false,
): void {
  const dir = dirname(targetPath);
  const tmpPath = join(
    dir,
    `.${basename(targetPath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const fd = openSync(
    tmpPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    PRIVATE_FILE_MODE,
  );
  try {
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    if (exclusive) {
      linkSync(tmpPath, targetPath);
      unlinkSync(tmpPath);
    } else renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function isPathInside(child: string, parent: string): boolean {
  const parentPath = resolve(parent);
  const childPath = resolve(child);
  return childPath === parentPath || childPath.startsWith(parentPath + "/");
}

export function assertStateDirOutsideWorkspace(stateDir: string, workingDir: string): void {
  if (!isPathInside(stateDir, workingDir)) return;
  throw new Error(
    `The state directory (${stateDir}) must not be inside the working directory (${workingDir}): ` +
      `sandbox containers mount the working directory, and a mounted state dir ` +
      `would expose settings, office records, vaults, and credentials to sandboxed code.`,
  );
}
