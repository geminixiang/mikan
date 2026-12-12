import { spawnSync } from "node:child_process";
import { closeSync, fstatSync } from "node:fs";
import { extname } from "node:path";
import { checkDirectoryBinding, openDirectoryNoLinks } from "./directory-descriptor.js";
import { fileURLToPath } from "node:url";
import type { OwnedFileRead, OwnedFileWrite, OwnedFileAppend } from "./types.js";

type Mode = "read" | "writeAtomic" | "append";
interface Rule {
  readonly ref: string;
  readonly modes: readonly Mode[];
  readonly maxBytes: number;
  readonly createOnly?: boolean;
}
const worker = fileURLToPath(
  new URL(`./owned-file-io${extname(import.meta.url)}`, import.meta.url),
);
function privateRoot(root: string) {
  const fd = openDirectoryNoLinks(root);
  const info = fstatSync(fd);
  if (info.uid === process.getuid?.() && (info.mode & 0o077) === 0) return fd;
  closeSync(fd);
  throw new Error("File root is not private");
}

export function bindOwnedFiles(root: string, rules: readonly Rule[], privateStagingRoot?: string) {
  const permissions = new Map<string, Rule>();
  for (const rule of rules) {
    if (
      !/^\w[\w.-]*$/.test(rule.ref) ||
      permissions.has(rule.ref) ||
      (rule.createOnly &&
        (!privateStagingRoot ||
          !rule.modes.includes("writeAtomic") ||
          rule.modes.includes("append"))) ||
      !Number.isSafeInteger(rule.maxBytes) ||
      rule.maxBytes < 0 ||
      rule.maxBytes > 4 * 1024 * 1024
    )
      throw new Error("Invalid Vault file policy");
    permissions.set(rule.ref, { ...rule, modes: [...rule.modes] });
  }
  const fd = privateRoot(root);
  let staging: number | undefined;
  try {
    if (privateStagingRoot) staging = privateRoot(privateStagingRoot);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  let closed = false;
  function run(ref: string, mode: Mode, input?: Uint8Array) {
    const rule = permissions.get(ref);
    if (closed || !rule?.modes.includes(mode) || (input?.byteLength ?? 0) > rule.maxBytes)
      throw new Error("Vault file operation not permitted");
    const create = rule.createOnly && mode === "writeAtomic";
    checkDirectoryBinding(root, fd);
    if (create && privateStagingRoot && staging !== undefined)
      checkDirectoryBinding(privateStagingRoot, staging);
    const child = spawnSync(
      process.execPath,
      [worker, ref, create ? "create" : mode, String(rule.maxBytes)],
      {
        cwd: "/",
        env: {},
        input,
        stdio: ["pipe", "pipe", "pipe", fd, create ? staging : undefined],
        maxBuffer: Math.max(rule.maxBytes, 8192),
        timeout: 10000,
      },
    );
    if (child.status === 3 && mode === "read") return undefined;
    if (child.error || child.status !== 0) throw new Error("Vault file operation failed");
    return child.stdout;
  }
  const files: OwnedFileRead & OwnedFileWrite & OwnedFileAppend = Object.freeze({
    read: (ref: string) => run(ref, "read"),
    writeAtomic: (ref: string, bytes: Uint8Array) => {
      run(ref, "writeAtomic", bytes);
    },
    append: (ref: string, bytes: Uint8Array) => {
      run(ref, "append", bytes);
    },
  });
  return {
    files,
    close() {
      if (!closed) {
        closed = true;
        closeSync(fd);
        if (staging !== undefined) closeSync(staging);
      }
    },
  };
}
