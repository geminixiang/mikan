import { mountPreflight } from "./mount-preflight.js";
import { schedulePreflight } from "./schedule-preflight.js";
import { inspectSessionIndex } from "../sessions/session-index.js";
import { copyRegisteredSessions, historyFootprint, scheduleDirectory } from "./registered-file.js";
import { periodicDefinitions } from "../events/index.js";
import { REGISTRY_FILENAME } from "./registry-file.js";
import type { pinOperatorInstallation } from "../env-manifest.js";
import { basename, join } from "node:path";
import { globalSettingsPath } from "../settings/index.js";
import { OfficeRegistry, officeKey, officeStateSubRoot, parseOfficeRecords } from "./index.js";
import type { WorkspaceFiles } from "./index.js";
import type { OfficeAddress, OfficeKey } from "./types.js";

type OfficeListRow = Readonly<OfficeAddress & { key: OfficeKey }>;

export function operatorInstallation<T>(
  stateDir: string,
  pin: (dir: string, settingsName: string) => T,
): T {
  return pin(stateDir, basename(globalSettingsPath(stateDir)));
}

export function openGithubOperator(
  stateDir: string,
  pin: (dir: string, settings: string) => { readRegistry(): string | undefined; close(): void },
  registry: WorkspaceFiles["registry"],
) {
  const root = operatorInstallation(stateDir, pin);
  const check = () => {
    root.readRegistry();
  };
  return {
    check,
    close: root.close,
    prepare: (account: { id: number; login: string }) => {
      check();
      return OfficeRegistry.writable(stateDir, registry).prepareGithub(account, check);
    },
  };
}
function select(rows: readonly OfficeListRow[], key?: string) {
  const selected = key === undefined ? rows : rows.filter((r) => r.key === key);
  if (key !== undefined && !selected.length)
    throw Error("Unknown office key; use mikan office list");
  return selected;
}
export function operatorOffices(stateDir: string, pin: typeof pinOperatorInstallation) {
  async function inspect<T>(read: (rows: readonly OfficeListRow[], identity: string) => T) {
    const root = operatorInstallation(stateDir, pin);
    try {
      const raw = root.readRegistry();
      const identity = root.identity();
      const records =
        raw === undefined ? [] : parseOfficeRecords(JSON.parse(raw), REGISTRY_FILENAME);
      const rows = records.map((office) => ({
        platform: office.platform,
        conversationId: office.conversationId,
        key: officeKey(office),
      }));
      const result = await read(rows, identity);
      if (root.readRegistry() !== raw)
        throw Error("Office registry changed during inspection; run again");
      return result;
    } finally {
      root.close();
    }
  }
  return {
    preflight: (workspace: string) =>
      inspect((rows, identity) => [
        ...mountPreflight(stateDir, workspace, new Set(rows.map((r) => r.key))),
        ...schedulePreflight(stateDir, identity, rows),
      ]),
    list: () => inspect((rows) => rows),
    schedules: (key?: string) =>
      inspect((rows, identity) =>
        select(rows, key).map((office) => ({
          office: office.key,
          schedules: periodicDefinitions(
            scheduleDirectory(join(stateDir, officeStateSubRoot(office.key), "events"), identity),
          ),
        })),
      ),
    sessions: (key?: string) =>
      inspect(async (rows, identity) => {
        const selected = select(rows, key);
        const result = [];
        for (const office of selected) {
          const sessions = await inspectSessionIndex(office.conversationId, (file) =>
            copyRegisteredSessions(stateDir, identity, office.key, file),
          );
          result.push({ office: office.key, sessions });
        }
        return result;
      }),
    storage: () =>
      inspect((rows, identity) =>
        rows
          .map((office) => ({ ...office, bytes: historyFootprint(stateDir, identity, office.key) }))
          .toSorted((a, b) => (b.bytes?.total ?? -1) - (a.bytes?.total ?? -1)),
      ),
  };
}
