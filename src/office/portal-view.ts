import { resolveOfficeVisibility } from "./projection.js";
import type { OfficeAddress, Workspace } from "./types.js";
import { officeSettingsOverrides, officeSkillPatterns } from "../settings/index.js";

type SkillChange = { action: "save"; content: string } | { action: "delete" };
export function portalOfficeAccess(
  workspace: Workspace,
  authenticate: (bearer: string) => OfficeAddress | undefined,
  mutate: (root: string, directory: string, change: SkillChange) => boolean,
) {
  function authenticatedOffice(bearer: string) {
    const address = authenticate(bearer);
    if (!address) throw new Error("Office portal authorization expired");
    return workspace.office(address);
  }
  return {
    mutateSkill: (bearer: string, directory: string, change: SkillChange) =>
      mutate(authenticatedOffice(bearer).skillsDir, directory, change),
    readOffice: (bearer: string) => {
      const office = authenticatedOffice(bearer);
      const { provider, model, thinkingLevel, slack } = officeSettingsOverrides(office);
      return {
        visibility: resolveOfficeVisibility(office),
        provider,
        model,
        thinkingLevel,
        slack,
        patterns: officeSkillPatterns(office),
      };
    },
  };
}
