import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  atomicWritePrivateFile,
  ensurePrivateDirExists,
  pinDirectoryNoFollow,
} from "../file-guards.js";

declare const refBrand: unique symbol;
export type ScopedAttachment = Readonly<{ name: string; [refBrand]: true }>;
interface NativeFile {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly nativeId?: string;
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
