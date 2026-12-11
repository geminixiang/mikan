import { spawnSync } from "node:child_process";
import { closeSync, constants, openSync, realpathSync, fstatSync } from "node:fs";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { OwnedFileRead, OwnedFileWrite, OwnedFileAppend } from "./types.js";

type Mode = "read" | "writeAtomic" | "append";
interface Rule {
  readonly ref: string;
  readonly modes: readonly Mode[];
  readonly maxBytes: number;
}
const worker = fileURLToPath(
  new URL(`./owned-file-io${extname(import.meta.url)}`, import.meta.url),
);
export function bindOwnedFiles(root: string, rules: readonly Rule[]) {
  if (realpathSync(root) !== resolve(root)) throw new Error("Expected canonical Vault root");
  const permissions = new Map<string, Rule>();
  for (const rule of rules) {
    if (
      !/^\w[\w.-]*$/.test(rule.ref) ||
      permissions.has(rule.ref) ||
      !Number.isSafeInteger(rule.maxBytes) ||
      rule.maxBytes < 0 ||
      rule.maxBytes > 4 * 1024 * 1024
    )
      throw new Error("Invalid Vault file policy");
    permissions.set(rule.ref, { ...rule, modes: [...rule.modes] });
  }
  const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const info = fstatSync(fd);
  if (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    closeSync(fd);
    throw new Error("Vault root is not private");
  }
  let closed = false;
  function run(ref: string, mode: Mode, input?: Uint8Array) {
    const rule = permissions.get(ref);
    if (closed || !rule?.modes.includes(mode) || (input?.byteLength ?? 0) > rule.maxBytes)
      throw new Error("Vault file operation not permitted");
    const child = spawnSync(process.execPath, [worker, ref, mode, String(rule.maxBytes)], {
      cwd: root,
      env: {},
      input,
      stdio: ["pipe", "pipe", "pipe", fd],
      maxBuffer: Math.max(rule.maxBytes, 8192),
      timeout: 10000,
    });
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
      }
    },
  };
}
