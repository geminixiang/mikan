import { createHash } from "node:crypto";
import type { OwnedFileRead, OwnedFileWrite } from "../infrastructure/types.js";
import type { OfficeAddress, Workspace } from "./types.js";
import { officeFiles } from "./index.js";

interface StoreBinding {
  readonly installation: string;
  readonly channel: string;
  readonly thread: string | undefined;
  check(): void;
}

function slackBlockKitStore(
  files: OwnedFileRead & OwnedFileWrite,
  { installation, channel, thread, check }: StoreBinding,
) {
  const ref = (ts: string) =>
    createHash("sha256")
      .update(JSON.stringify([installation, channel, thread ?? null, ts]))
      .digest("hex");
  return Object.freeze({
    installation,
    channel,
    thread,
    confirmed(ts: string) {
      check();
      files.writeAtomic(ref(ts), Uint8Array.of(1));
    },
    owns(ts: string) {
      check();
      return files.read(ref(ts))?.[0] === 1;
    },
  });
}

interface AdmittedFacts {
  readonly office: OfficeAddress;
  readonly installation?: string;
  readonly threadId?: string;
}

export function openBlockKitStore(
  workspace: Workspace | undefined,
  { office, installation, threadId }: AdmittedFacts,
  check: () => void,
) {
  check();
  if (!workspace || office.platform !== "slack" || !installation)
    throw new Error("No Slack Block Kit store for this work");
  return slackBlockKitStore(officeFiles(workspace.office(office)).slackBlockKit, {
    installation,
    channel: office.conversationId,
    thread: threadId,
    check,
  });
}
