import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { basename, join } from "node:path";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import type { Office, IncomingAttachment, SavedAttachments } from "./types.js";
import {
  atomicWritePrivateFile,
  ensurePrivateDirExists,
  pinDirectoryNoFollow,
} from "../file-guards.js";

export async function saveIncomingAttachments(
  office: Office,
  items: readonly IncomingAttachment[],
): Promise<SavedAttachments> {
  if (items.length === 0) return { saved: [], failed: [] };
  office.ensure();
  await mkdir(office.stateDir, { recursive: true, mode: 0o700 });
  const inbox = await mkdtemp(join(office.stateDir, "incoming-"));
  const files = [];
  const failed: SavedAttachments["failed"] = [];
  try {
    for (const [index, item] of items.entries()) {
      const destination = join(inbox, String(index));
      try {
        await item.download(destination);
        files.push({
          name: item.name,
          nativeId: item.nativeId,
          bytes: await readFile(destination),
        });
      } catch (error) {
        failed.push({ name: item.name, error });
      }
    }
    const scope = publishReceiptFiles(office, files);
    return {
      saved: scope.refs.map((ref) => ({ name: ref.name, workspaceFile: scope.workspaceFile(ref) })),
      failed,
    };
  } finally {
    await rm(inbox, { recursive: true, force: true });
  }
}

declare const refBrand: unique symbol;
export type ScopedAttachment = Readonly<{ name: string; [refBrand]: true }>;
interface NativeFile {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly nativeId?: string;
}

export function publishReceiptFiles(office: Office, files: readonly NativeFile[]) {
  office.ensure();
  const captured = captureReceiptFiles(office.stateDir, files);
  const names = new WeakMap<ScopedAttachment, string>();
  const staging = mkdtempSync(join(office.workspace.root, ".mikan-receipt-"));
  const destination = pinDirectoryNoFollow(office.dir);
  try {
    const receipt = randomUUID();
    for (const [index, ref] of captured.refs.entries()) {
      const leaf = ref.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-100) || "file";
      const path = `attachment-${receipt}-${index}-${leaf}`;
      const staged = join(staging, String(index));
      atomicWritePrivateFile(staged, captured.bytes(ref));
      linkSync(staged, destination.pathOf(path));
      names.set(ref, path);
    }
  } finally {
    destination.close();
    rmSync(staging, { recursive: true, force: true });
  }
  return Object.freeze({
    ...captured,
    workspaceFile(ref: ScopedAttachment) {
      const file = names.get(ref);
      if (!file) throw new Error("Attachment does not belong to this receipt");
      return file;
    },
  });
}

export function captureReceiptFiles(privateState: string, files: readonly NativeFile[]) {
  ensurePrivateDirExists(privateState);
  const root = pinDirectoryNoFollow(privateState);
  try {
    const dir = mkdtempSync(root.pathOf("receipt-"));
    const members = new WeakMap<ScopedAttachment, string>();
    try {
      const manifest = files.map((file) => {
        const id = randomUUID();
        atomicWritePrivateFile(join(dir, id), file.bytes);
        const ref = Object.freeze({ name: file.name }) as ScopedAttachment;
        members.set(ref, id);
        return { id, nativeId: file.nativeId, name: file.name, ref };
      });
      atomicWritePrivateFile(
        join(dir, "manifest.json"),
        JSON.stringify(manifest.map(({ id, nativeId, name }) => ({ id, nativeId, name }))),
      );
      const receiptDir = join(privateState, basename(dir));
      return Object.freeze({
        refs: Object.freeze(manifest.map((item) => item.ref)),
        bytes(ref: ScopedAttachment) {
          const id = members.get(ref);
          if (!id) throw new Error("Attachment does not belong to this receipt");
          const directory = pinDirectoryNoFollow(receiptDir);
          try {
            const fd = openSync(
              directory.pathOf(id),
              constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
            );
            try {
              const stat = fstatSync(fd);
              if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0)
                throw new Error("Not a private receipt attachment");
              return readFileSync(fd);
            } finally {
              closeSync(fd);
            }
          } finally {
            directory.close();
          }
        },
      });
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  } finally {
    root.close();
  }
}
