import { createHash } from "node:crypto";
import type { AdmittedFacts, Workspace } from "./types.js";
import { officeFiles } from "./office-files.js";

import { registerSlackReplyTarget } from "./slack-reply.js";
export function openBlockKitStore(
  workspace: Workspace | undefined,
  { office, installation, threadId: thread, occurrence, sessionKey }: Readonly<AdmittedFacts>,
  identity: string | undefined,
  check: () => void,
) {
  check();
  if (!workspace || office.platform !== "slack" || !installation)
    throw new Error("No Slack Block Kit store for this work");
  const files = officeFiles(workspace.office(office)).slackBlockKit;
  const channel = office.conversationId;
  const ref = (ts: string) =>
    createHash("sha256")
      .update(JSON.stringify([installation, channel, thread ?? null, ts]))
      .digest("hex");
  const store = Object.freeze({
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
  return identity
    ? registerSlackReplyTarget(store, {
        workspace,
        address: office,
        installation,
        thread,
        identity,
        occurrence,
        sessionKey,
        check,
      })
    : store;
}
