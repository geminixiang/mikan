import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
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
import type { PinnedDirectory } from "./infrastructure/types.js";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { errorMessage } from "./unknown-values.js";

type JsonFailureKind = "syntax" | "shape" | "field";

type MalformedJsonMessage = (detail: string, kind: JsonFailureKind) => string;

const UNEXPECTED_JSON_SHAPE = "unexpected JSON shape";

export function ensureDirExists(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export function ensurePrivateDirExists(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function openRegularFileNoFollow(path: string, flags: number): number {
  let fd: number;
  try {
    fd = openSync(path, flags | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK, 0o644);
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ELOOP") {
      throw new Error(`Refusing to follow a symbolic link: ${path}`, { cause: err });
    }
    throw err;
  }
  if (!fstatSync(fd).isFile()) {
    closeSync(fd);
    throw new Error(`Expected a regular file: ${path}`);
  }
  return fd;
}

export function readTextFileNoFollowIfExists(path: string): string | undefined {
  let fd: number;
  try {
    fd = openRegularFileNoFollow(path, fsConstants.O_RDONLY);
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return undefined;
    throw err;
  }
  try {
    return readFileSync(fd, "utf-8");
  } finally {
    closeSync(fd);
  }
}

export function readSmallTextFileNoFollowIfExists(
  path: string,
  maxBytes: number,
): { text: string; mtimeMs: number } | undefined {
  let fd: number;
  try {
    fd = openRegularFileNoFollow(path, fsConstants.O_RDONLY);
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return undefined;
    throw err;
  }
  try {
    const { size, mtimeMs } = fstatSync(fd);
    if (size > maxBytes) throw new Error(`Expected at most ${maxBytes} bytes: ${path}`);
    const buffer = Buffer.alloc(maxBytes);
    const read = readSync(fd, buffer, 0, maxBytes, 0);
    return { text: buffer.subarray(0, read).toString("utf-8"), mtimeMs };
  } finally {
    closeSync(fd);
  }
}

export function pinDirectoryNoFollow(dir: string): PinnedDirectory {
  let fd: number;
  try {
    fd = openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    throw new Error(`Expected a directory that is not a symbolic link: ${dir}`, { cause: err });
  }
  const base = process.platform === "linux" ? `/proc/self/fd/${fd}` : dir;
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
  const fd = openRegularFileNoFollow(
    path,
    fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT,
  );
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

export function readTextFileIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf-8");
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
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

export function atomicWritePrivateFile(targetPath: string, content: string): void {
  replacePrivateFile(targetPath, (fd) => writeFileSync(fd, content));
}

export function atomicCopyPrivateFile(sourcePath: string, targetPath: string): void {
  const source = openRegularFileNoFollow(sourcePath, fsConstants.O_RDONLY);
  try {
    replacePrivateFile(targetPath, (fd) => {
      const buffer = Buffer.alloc(64 * 1024);
      for (;;) {
        const count = readSync(source, buffer);
        if (count === 0) return;
        writeFileSync(fd, buffer.subarray(0, count));
      }
    });
  } finally {
    closeSync(source);
  }
}

function replacePrivateFile(targetPath: string, write: (fd: number) => void): void {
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
      write(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, targetPath);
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
