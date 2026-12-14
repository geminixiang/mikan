import { join } from "node:path";
import { officeFiles } from "./index.js";
import { loadOfficeVisibilityOverride } from "../settings/index.js";
import type { Office, PlatformChannelKind, WorkspaceProjection } from "./types.js";
import * as log from "../log.js";
import type { WorkspaceVisibility } from "./types.js";
import { errorMessage } from "../unknown-values.js";

import type { pinWorkspaceMounts } from "./mount-plan.js";
const projections = new WeakMap<
  WorkspaceProjection,
  ReturnType<typeof pinWorkspaceMounts>["materialize"]
>();
export function materializeWorkspace(projection: WorkspaceProjection) {
  const materialize = projections.get(projection);
  if (arguments.length !== 1 || !materialize) throw new Error("Unregistered workspace projection");
  return materialize();
}
export function hasSingleConversation(plan: ReturnType<typeof materializeWorkspace>) {
  return plan.readableConversationIds.length === 1;
}
export function registerWorkspaceProjection(
  handle: WorkspaceProjection,
  open: ReturnType<typeof pinWorkspaceMounts>["materialize"],
) {
  if (projections.has(handle)) throw new Error("Projection already registered");
  projections.set(handle, open);
  return () => projections.delete(handle);
}
export const CHANNEL_KIND_FILE = "channel-kind";
const CHANNEL_KINDS: readonly PlatformChannelKind[] = [
  "public_channel",
  "private_channel",
  "im",
  "external",
];

export function recordPlatformChannelKind(office: Office, kind: PlatformChannelKind): void {
  if (readPlatformChannelKind(office) === kind) return;
  officeFiles(office).state.writeAtomic(CHANNEL_KIND_FILE, Buffer.from(kind + "\n"));
}

export function readPlatformChannelKind(office: Office): PlatformChannelKind | undefined {
  let raw: string | undefined;
  try {
    const bytes = officeFiles(office).state.read(CHANNEL_KIND_FILE);
    raw = bytes && Buffer.from(bytes).toString("utf8");
  } catch (err) {
    log.logWarning(
      "Could not read platform channel kind; treating the office as private",
      `${join(office.stateDir, CHANNEL_KIND_FILE)}: ${errorMessage(err)}`,
    );
    return undefined;
  }
  const value = raw?.trim() ?? "";
  return (CHANNEL_KINDS as readonly string[]).includes(value)
    ? (value as PlatformChannelKind)
    : undefined;
}

export interface OfficeVisibilityDecision {
  visibility: WorkspaceVisibility;
  source: "platform" | "override" | "unknown";
}

const PUBLIC_CAPABLE_PLATFORMS: ReadonlySet<string> = new Set(["slack"]);

export function resolveOfficeVisibility(office: Office): OfficeVisibilityDecision {
  if (loadOfficeVisibilityOverride(office) === "private") {
    return { visibility: "private", source: "override" };
  }
  if (!PUBLIC_CAPABLE_PLATFORMS.has(office.address.platform)) {
    return { visibility: "private", source: "platform" };
  }
  const kind = readPlatformChannelKind(office);
  if (kind === undefined) return { visibility: "private", source: "unknown" };
  return { visibility: kind === "public_channel" ? "public" : "private", source: "platform" };
}
