import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import type { Office, OfficeAddress, IncomingAttachment, SavedAttachments } from "./types.js";
import { officeFiles } from "./office-files.js";

type SavedFiles = SavedAttachments["saved"];
const originals = new WeakMap<
  SavedFiles,
  { address: OfficeAddress; scope: ReturnType<typeof captureReceiptFiles> }
>();

export function frozenAttachments(files: SavedFiles) {
  if (originals.has(files)) return files;
  return Object.freeze(
    files.map(({ name, workspaceFile }) => Object.freeze({ name, workspaceFile })),
  );
}

export function receiptInputs(address: OfficeAddress, files: SavedFiles) {
  if (!files.length) return [];
  const original = originals.get(files);
  if (
    !original ||
    original.address.platform !== address.platform ||
    original.address.conversationId !== address.conversationId
  )
    throw Error("Missing original receipt files");
  const { scope } = original;
  return scope.refs.map((ref) => ({ name: ref.name, bytes: scope.bytes(ref) }));
}

function captureProjectInputs(office: Office, files: readonly NativeFile[]) {
  const scope = captureReceiptFiles(office, files);
  const saved = Object.freeze(
    scope.refs.map(({ name }) => Object.freeze({ name, workspaceFile: "" })),
  );
  originals.set(saved, { address: office.address, scope });
  return saved;
}

export async function saveIncomingAttachments(
  office: Office,
  items: readonly IncomingAttachment[],
  beforePublish?: () => void,
  projectOnly = false,
): Promise<SavedAttachments> {
  if (items.length === 0) return { saved: [], failed: [] };
  try {
    return await stageIncomingFiles(office, items, beforePublish, projectOnly);
  } catch {
    return { saved: [], failed: items.map(({ name }) => ({ name, error: "SAVE_FAILED" })) };
  }
}

async function stageIncomingFiles(
  office: Office,
  items: readonly IncomingAttachment[],
  beforePublish: (() => void) | undefined,
  projectOnly: boolean,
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
    if (!files.length) return { saved: [], failed };
    if (projectOnly) return { saved: captureProjectInputs(office, files), failed };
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

export const RECEIPT_STORE_DIRNAME = "receipts";
export const PUBLISHED_ATTACHMENT_PREFIX = "attachment-";
const MANIFEST = "manifest.json";

export function publishReceiptFiles(office: Office, files: readonly NativeFile[]) {
  office.ensure();
  const captured = captureReceiptFiles(office, files);
  const names = new WeakMap<ScopedAttachment, string>();
  const { attachments } = officeFiles(office);
  const receipt = randomUUID();
  for (const [index, ref] of captured.refs.entries()) {
    const leaf = ref.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-100) || "file";
    const path = `${PUBLISHED_ATTACHMENT_PREFIX}${receipt}-${index}-${leaf}`;
    attachments.create(path, captured.bytes(ref));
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
  const refs: ScopedAttachment[] = [];
  const manifest = files.map((file) => {
    const id = randomUUID();
    state.writeAtomic(stored(id), file.bytes);
    const ref = Object.freeze({ name: file.name }) as ScopedAttachment;
    members.set(ref, id);
    refs.push(ref);
    return { id, nativeId: file.nativeId, name: file.name };
  });
  state.writeAtomic(stored(MANIFEST), Buffer.from(JSON.stringify(manifest)));
  return Object.freeze({
    refs: Object.freeze(refs),
    bytes(ref: ScopedAttachment) {
      const id = members.get(ref);
      if (!id) throw new Error("Attachment does not belong to this receipt");
      const bytes = state.read(stored(id));
      if (!bytes) throw new Error("Receipt attachment is missing");
      return Buffer.from(bytes);
    },
  });
}

function noSelectors(argumentCount: number) {
  if (argumentCount) throw new Error("Receipt takes no selectors");
}
export function stageReceiptFiles(
  office: Office,
  items: readonly IncomingAttachment[],
  current: () => void,
  validate = noSelectors,
  projectOnly = false,
) {
  let staged: Promise<SavedAttachments> | undefined;
  return async function stageFiles() {
    validate(arguments.length);
    current();
    const result = await (staged ??= saveIncomingAttachments(office, items, current, projectOnly));
    current();
    return result;
  };
}
