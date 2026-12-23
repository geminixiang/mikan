import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import type { Office, IncomingAttachment, SavedAttachments } from "./types.js";
import { officeFiles } from "./index.js";

export async function saveIncomingAttachments(
  office: Office,
  items: readonly IncomingAttachment[],
  beforePublish?: () => void,
  personal?: Pick<ReturnType<typeof officeFiles>["chat"], "create">,
): Promise<SavedAttachments> {
  if (items.length === 0) return { saved: [], failed: [] };
  try {
    return await stageAndPublish(office, items, beforePublish, personal);
  } catch {
    return { saved: [], failed: items.map(({ name }) => ({ name, error: "SAVE_FAILED" })) };
  }
}

async function stageAndPublish(
  office: Office,
  items: readonly IncomingAttachment[],
  beforePublish?: () => void,
  personal?: Pick<ReturnType<typeof officeFiles>["chat"], "create">,
): Promise<SavedAttachments> {
  office.ensure();
  await mkdir(office.stateDir, { recursive: true, mode: 0o700 });
  const inbox = await mkdtemp(join(office.stateDir, "incoming-"));
  const files = [];
  const failed: SavedAttachments["failed"][number][] = [];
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
      } catch {
        failed.push({ name: item.name, error: "SAVE_FAILED" });
      }
    }
    beforePublish?.();
    if (personal && failed.length) return { saved: [], failed };
    const scope = publishReceiptFiles(office, files, personal);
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

export const RECEIPT_STORE_DIRNAME = "receipts";
export const PUBLISHED_ATTACHMENT_PREFIX = "attachment-";
const MANIFEST = "manifest.json";

export function publishReceiptFiles(
  office: Office,
  files: readonly NativeFile[],
  personal?: Pick<ReturnType<typeof officeFiles>["chat"], "create">,
) {
  office.ensure();
  const captured = captureReceiptFiles(office, files);
  const names = new WeakMap<ScopedAttachment, string>();
  const chat = personal ?? officeFiles(office).chat;
  const receipt = randomUUID();
  for (const [index, ref] of captured.refs.entries()) {
    const leaf = ref.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-100) || "file";
    const path = `${PUBLISHED_ATTACHMENT_PREFIX}${receipt}-${index}-${leaf}`;
    chat.create(path, captured.bytes(ref));
    names.set(ref, path);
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

export function captureReceiptFiles(office: Office, files: readonly NativeFile[]) {
  const { state } = officeFiles(office);
  const receipt = randomUUID();
  const stored = (leaf: string) => [RECEIPT_STORE_DIRNAME, receipt, leaf].join("/");
  const members = new WeakMap<ScopedAttachment, string>();
  const manifest = files.map((file) => {
    const id = randomUUID();
    state.writeAtomic(stored(id), file.bytes);
    const ref = Object.freeze({ name: file.name }) as ScopedAttachment;
    members.set(ref, id);
    return { id, nativeId: file.nativeId, name: file.name, ref };
  });
  state.writeAtomic(
    stored(MANIFEST),
    Buffer.from(JSON.stringify(manifest.map(({ id, nativeId, name }) => ({ id, nativeId, name })))),
  );
  return Object.freeze({
    refs: Object.freeze(manifest.map((item) => item.ref)),
    bytes(ref: ScopedAttachment) {
      const id = members.get(ref);
      if (!id) throw new Error("Attachment does not belong to this receipt");
      const bytes = state.read(stored(id));
      if (!bytes) throw new Error("Receipt attachment is missing");
      return Buffer.from(bytes);
    },
  });
}
