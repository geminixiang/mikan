import { mkdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { openDirectoryNoLinks } from "../infrastructure/directory-descriptor.js";
import { bindOwnedFiles } from "../infrastructure/owned-files.js";
import { pinEventRecordRoot } from "../office/registered-file.js";
import { REGISTRY_FILENAME, REGISTRY_MAX_BYTES } from "../office/registry-file.js";
import { JOB_JOURNAL_FILENAME } from "../office/job-recovery.js";
import { PUBLISHED_ATTACHMENT_PREFIX, RECEIPT_STORE_DIRNAME } from "../office/receipt-files.js";
import {
  OFFICE_LOG_FILENAME,
  officeStateRefPattern,
  officeStateSubRoot,
  SLACK_BLOCKKIT_DIRNAME,
  slackBlockKitSubRoot,
} from "../office/index.js";
import { SETTINGS_FILENAME, settingsFileRule } from "../settings/index.js";
import type { SettingsStore } from "../settings/types.js";
import { errorCode, errorMessage } from "../unknown-values.js";

const WORLD_WRITABLE_MODE = 0o002;

const READABLE = { readableByOthers: true };
const GIB = 1024 * 1024 * 1024;
type FileRule = Parameters<typeof bindOwnedFiles>[1][number];

function fileRule(ref: string, modes: FileRule["modes"], maxBytes = GIB): FileRule {
  return { ref, modes, maxBytes };
}

function pinReadableStateFiles(stateDir: string, rules: readonly FileRule[]) {
  return bindOwnedFiles(realpathSync(stateDir), rules, READABLE);
}

export function pinRegistryFiles(stateDir: string) {
  return pinReadableStateFiles(stateDir, [
    fileRule(REGISTRY_FILENAME, ["read", "writeAtomic"], REGISTRY_MAX_BYTES),
  ]);
}

export function pinWorkspaceFiles(
  stateDir: string,
  workingDir: string,
  globalSettings: SettingsStore["files"],
) {
  const offices = pinReadableStateFiles(stateDir, [
    settingsFileRule(officeStateRefPattern(SETTINGS_FILENAME)),
    fileRule(officeStateRefPattern(OFFICE_LOG_FILENAME), ["read", "append"]),
    fileRule(officeStateRefPattern("events/work-*.json"), ["create"]),
    fileRule(officeStateRefPattern("events/*.json"), ["create", "writeAtomic"]),
    fileRule(officeStateRefPattern(JOB_JOURNAL_FILENAME), ["writeAtomic"], 16 * 1024 * 1024),
    fileRule(officeStateRefPattern([RECEIPT_STORE_DIRNAME, "*", "*"].join("/")), [
      "read",
      "writeAtomic",
    ]),
  ]);
  const attachments = pinAttachmentFiles(workingDir);
  const blockKit = pinReadableStateFiles(stateDir, [
    fileRule([SLACK_BLOCKKIT_DIRNAME, "*", "*"].join("/"), ["read", "writeAtomic"], 1),
  ]);
  const eventRoot = pinEventRecordRoot(openDirectoryNoLinks(stateDir));
  process.once("exit", eventRoot.close);
  return {
    eventRecords: eventRoot.bind,
    registry: pinRegistryFiles(stateDir).files,
    globalSettings,
    officeState: (key: string) => offices.narrow(officeStateSubRoot(key)),
    officeAttachments: (key: string) => attachments.narrow(key),
    slackBlockKit: (key: string) => blockKit.narrow(slackBlockKitSubRoot(key)),
  };
}
function pinAttachmentFiles(workingDir: string) {
  const root = realpathSync(workingDir);
  const staging = join(realpathSync(workingDir), ".mikan-staging");
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  return bindOwnedFiles(
    root,
    [fileRule(["*", `${PUBLISHED_ATTACHMENT_PREFIX}*`].join("/"), ["create"])],
    { readableByOthers: true, staging },
  );
}

export function ensureSecureStateDir(path: string): void {
  let stat;
  try {
    stat = statSync(path);
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      return;
    }
    console.error(`Error: cannot access state directory ${path}: ${errorMessage(err)}`);
    process.exit(1);
  }

  if (!stat.isDirectory()) {
    console.error(`Error: state directory ${path} exists but is not a directory`);
    process.exit(1);
  }

  if (stat.mode & WORLD_WRITABLE_MODE) {
    console.error(
      `Error: state directory ${path} is world-writable (mode ${(stat.mode & 0o777).toString(8)}). ` +
        `Credentials stored there would be exposed to other local users. ` +
        `Fix with: chmod 0700 ${path}`,
    );
    process.exit(1);
  }

  const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
  if (euid !== undefined && stat.uid !== euid) {
    console.error(
      `Error: state directory ${path} is owned by uid ${stat.uid} but mikan is running as uid ${euid}. ` +
        `Run mikan as the directory owner.`,
    );
    process.exit(1);
  }
}
