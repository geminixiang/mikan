import { basename } from "node:path";
import { globalSettingsPath } from "../settings/index.js";
import { OfficeRegistry, officeKey, parseRegistryState, registryWriter } from "./index.js";
import type { WorkspaceFiles } from "./index.js";
import type { OfficeAddress, OfficeKey } from "./types.js";

type OfficeListRow = Readonly<OfficeAddress & { key: OfficeKey }>;
type ListOperatorOffices = () => readonly OfficeListRow[];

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
      return new OfficeRegistry(stateDir, {
        write: registryWriter(registry),
      }).prepareGithub(account, check);
    },
  };
}
export function bindOperatorList(readRegistry: () => string | undefined): ListOperatorOffices {
  return () => {
    const raw = readRegistry();
    if (raw === undefined) return Object.freeze([]);
    const { offices } = parseRegistryState(JSON.parse(raw), "office-registry.json");
    return Object.freeze(
      offices.map((row) =>
        Object.freeze({
          key: officeKey(row),
          platform: row.platform,
          conversationId: row.conversationId,
        }),
      ),
    );
  };
}
