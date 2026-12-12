import { resolveOfficeVisibility } from "./projection.js";
import type { OfficeAddress, Workspace } from "./types.js";
import { officeSettingsOverrides, officeSkillPatterns } from "../settings/index.js";

export function portalSettingsView(
  workspace: Workspace,
  authenticate: (bearer: string) => OfficeAddress | undefined,
) {
  return (bearer: string) => {
    const address = authenticate(bearer);
    if (!address) throw new Error("Office portal authorization expired");
    const office = workspace.office(address);
    const { provider, model, thinkingLevel, slack } = officeSettingsOverrides(office);
    return {
      visibility: resolveOfficeVisibility(office),
      provider,
      model,
      thinkingLevel,
      slack,
      patterns: officeSkillPatterns(office),
    };
  };
}
