import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterAll } from "vitest";
import { bindOwnedFiles } from "../infrastructure/owned-files.js";
import { bindSlackReceiptJournal, slackReceiptPolicy } from "../adapters/slack/receipts.js";
import {
  createWorkspace as createBoundWorkspace,
  OFFICE_LOG_FILENAME,
  OfficeRegistry,
  officeStateRefPattern,
  officeStateSubRoot,
  SLACK_BLOCKKIT_DIRNAME,
  slackBlockKitSubRoot,
  registryWriter,
} from "../office/index.js";
import { CHANNEL_KIND_FILE } from "../office/projection.js";
import { REGISTRY_FILENAME, REGISTRY_MAX_BYTES } from "../office/registry-file.js";
import { JOB_JOURNAL_FILENAME } from "../office/job-recovery.js";
import { PUBLISHED_ATTACHMENT_PREFIX, RECEIPT_STORE_DIRNAME } from "../office/receipt-files.js";
import { SETTINGS_FILENAME } from "../settings/index.js";

import { pinEventRecordRoot } from "../office/registered-file.js";
import { openDirectoryNoLinks } from "../infrastructure/directory-descriptor.js";
const pins: { close(): void }[] = [];
afterAll(() => {
  for (const bound of pins.splice(0)) bound.close();
});
const SETTINGS_MAX_BYTES = 1024 * 1024;

function pin(root: string, rules: Parameters<typeof bindOwnedFiles>[1], staging?: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const bound = bindOwnedFiles(realpathSync(root), rules, { readableByOthers: true, staging });
  pins.push(bound);
  return bound;
}

export function pinTestStateFiles(stateDir: string) {
  return pin(stateDir, [
    { ref: REGISTRY_FILENAME, modes: ["read", "writeAtomic"], maxBytes: REGISTRY_MAX_BYTES },
    { ref: SETTINGS_FILENAME, modes: ["read", "writeAtomic"], maxBytes: SETTINGS_MAX_BYTES },
  ]).files;
}

function publicationStaging(root: string) {
  const staging = join(realpathSync(root), ".mikan-staging");
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  return staging;
}

export function createWorkspace(options: {
  root: string;
  stateDir: string;
  redactHistory?: (line: string) => string;
}) {
  mkdirSync(options.root, { recursive: true, mode: 0o700 });
  const attachments = pin(
    options.root,
    [
      {
        ref: ["*", `${PUBLISHED_ATTACHMENT_PREFIX}*`].join("/"),
        modes: ["create"],
        maxBytes: 1024 * 1024 * 1024,
      },
    ],
    publicationStaging(options.root),
  );
  const offices = pin(options.stateDir, [
    {
      ref: officeStateRefPattern(SETTINGS_FILENAME),
      modes: ["read", "writeAtomic"],
      maxBytes: SETTINGS_MAX_BYTES,
    },
    {
      ref: officeStateRefPattern(OFFICE_LOG_FILENAME),
      modes: ["read", "append"],
      maxBytes: 1024 * 1024 * 1024,
    },
    { ref: officeStateRefPattern(CHANNEL_KIND_FILE), modes: ["read", "writeAtomic"], maxBytes: 64 },
    {
      ref: officeStateRefPattern("events/work-*.json"),
      modes: ["create"],
      maxBytes: 1024 * 1024 * 1024,
    },
    {
      ref: officeStateRefPattern("events/*.json"),
      modes: ["create", "writeAtomic"],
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
  ]);
  const blockKit = pin(options.stateDir, [
    {
      ref: [SLACK_BLOCKKIT_DIRNAME, "*", "*"].join("/"),
      modes: ["read", "writeAtomic"],
      maxBytes: 1,
    },
  ]);
  const operator = pinTestStateFiles(options.stateDir);
  const events = pinEventRecordRoot(openDirectoryNoLinks(realpathSync(options.stateDir)));
  pins.push(events);
  return createBoundWorkspace({
    ...options,
    files: {
      redactHistory: options.redactHistory ?? ((line) => line),
      eventRecords: events.bind,
      registry: operator,
      globalSettings: operator,
      officeState: (key) => offices.narrow(officeStateSubRoot(key)),
      officeAttachments: (key) => attachments.narrow(key),
      slackBlockKit: (key) => blockKit.narrow(slackBlockKitSubRoot(key)),
    },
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
  const files = { read: unbound, create: unbound, writeAtomic: unbound, append: unbound };
  return createBoundWorkspace({
    ...options,
    files: {
      redactHistory: (line) => line,
      eventRecords: unbound,
      registry: files,
      globalSettings: files,
      officeState: () => files,
      officeAttachments: () => files,
      slackBlockKit: () => files,
    },
  });
}

export function settingsStore(stateDir: string) {
  return { stateDir, files: pinTestStateFiles(stateDir) };
}

export function slackReceiptJournal(stateDir: string) {
  return bindSlackReceiptJournal(pin(stateDir, slackReceiptPolicy).files);
}
