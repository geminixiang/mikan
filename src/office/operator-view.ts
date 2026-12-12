import { basename } from "node:path";
import { globalSettingsPath } from "../settings/index.js";
import { officeKey, parseRegistryState } from "./index.js";
import type { OfficeAddress, OfficeKey } from "./types.js";

type OfficeListRow = Readonly<OfficeAddress & { key: OfficeKey }>;
export type ListOperatorOffices = () => readonly OfficeListRow[];
export type InspectOperatorSettings = () => Readonly<{ exists: boolean; displayPath: string }>;

export function operatorInstallation<T>(
  stateDir: string,
  pin: (dir: string, settingsName: string) => T,
): T {
  return pin(stateDir, basename(globalSettingsPath(stateDir)));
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
