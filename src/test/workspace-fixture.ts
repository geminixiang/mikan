import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterAll } from "vitest";
import { bindOwnedFiles } from "../infrastructure/owned-files.js";
import {
  createWorkspace as createBoundWorkspace,
  OFFICE_LOG_FILENAME,
  OfficeRegistry,
  officeStateRefPattern,
  REGISTRY_FILENAME,
  registryWriter,
} from "../office/index.js";
import { CHANNEL_KIND_FILE } from "../office/projection.js";
import { JOB_JOURNAL_FILENAME } from "../office/job-recovery.js";
import { PUBLISHED_ATTACHMENT_PREFIX, RECEIPT_STORE_DIRNAME } from "../office/receipt-files.js";
import { SETTINGS_FILENAME } from "../settings/index.js";

const pins: { close(): void }[] = [];
afterAll(() => {
  for (const pin of pins.splice(0)) pin.close();
});
const SETTINGS_MAX_BYTES = 1024 * 1024;

export function pinTestStateFiles(stateDir: string) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const pin = bindOwnedFiles(
    realpathSync(stateDir),
    [
      { ref: REGISTRY_FILENAME, modes: ["read", "writeAtomic"], maxBytes: 16 * 1024 * 1024 },
      { ref: SETTINGS_FILENAME, modes: ["read", "writeAtomic"], maxBytes: SETTINGS_MAX_BYTES },
      {
        ref: officeStateRefPattern(SETTINGS_FILENAME),
        modes: ["read", "writeAtomic"],
        maxBytes: SETTINGS_MAX_BYTES,
      },
      {
        ref: officeStateRefPattern(CHANNEL_KIND_FILE),
        modes: ["read", "writeAtomic"],
        maxBytes: 64,
      },
      {
        ref: officeStateRefPattern("events/*.json"),
        modes: ["writeAtomic"],
        maxBytes: 1024 * 1024 * 1024,
      },
      {
        ref: officeStateRefPattern(JOB_JOURNAL_FILENAME),
        modes: ["writeAtomic"],
        maxBytes: 16 * 1024 * 1024,
      },
      {
        ref: officeStateRefPattern([RECEIPT_STORE_DIRNAME, "*", "*"].join("/")),
        modes: ["read", "writeAtomic"],
        maxBytes: 1024 * 1024 * 1024,
      },
    ],
    { readableByOthers: true },
  );
  pins.push(pin);
  return pin.files;
}

function publicationStaging(root: string) {
  const staging = join(realpathSync(root), ".mikan-staging");
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  return staging;
}

export function createWorkspace(options: { root: string; stateDir: string }) {
  mkdirSync(options.root, { recursive: true, mode: 0o700 });
  const chat = bindOwnedFiles(
    realpathSync(options.root),
    [
      { ref: `*/${OFFICE_LOG_FILENAME}`, modes: ["read", "append"], maxBytes: 1024 * 1024 * 1024 },
      {
        ref: ["*", `${PUBLISHED_ATTACHMENT_PREFIX}*`].join("/"),
        modes: ["writeAtomic"],
        maxBytes: 1024 * 1024 * 1024,
        createOnly: true,
      },
    ],
    { readableByOthers: true, staging: publicationStaging(options.root) },
  );
  pins.push(chat);
  return createBoundWorkspace({
    ...options,
    files: { state: pinTestStateFiles(options.stateDir), chat: chat.files },
  });
}

export function writableRegistry(stateDir: string, options: { lockTimeoutMs?: number } = {}) {
  return new OfficeRegistry(stateDir, {
    ...options,
    write: registryWriter(pinTestStateFiles(stateDir)),
  });
}

const unbound = () => {
  throw new Error("This test workspace has no storage");
};
export function layoutWorkspace(options: { root: string; stateDir: string }) {
  const files = { read: unbound, writeAtomic: unbound, append: unbound };
  return createBoundWorkspace({ ...options, files: { state: files, chat: files } });
}

export function settingsStore(stateDir: string) {
  return { stateDir, files: pinTestStateFiles(stateDir) };
}
