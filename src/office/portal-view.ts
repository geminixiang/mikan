import { applyConversationSettings, applyOfficeVisibility } from "../settings/apply.js";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { isThinkingLevel } from "../settings/index.js";
import { resolveOfficeVisibility } from "./projection.js";
import type { AdminOfficeScope, OfficeAddress, Workspace } from "./types.js";
import {
  officeSettingsOverrides,
  officeSkillPatterns,
  updateSkillPatterns,
} from "../settings/index.js";

type WithBrowser = <T>(
  root: string,
  current: () => boolean,
  consume: (browser: ReturnType<AdminOfficeScope["workspaceBrowser"]>) => T,
) => T;

type SkillChange = { action: "save"; content: string } | { action: "delete" };
export function portalOfficeAccess(
  workspace: Workspace,
  authenticate: (bearer: string) => OfficeAddress | undefined,
  mutate: (root: string, directory: string, change: SkillChange) => boolean,
  withBrowser: WithBrowser,
  settings: {
    registeredModel: (provider: string, model: string) => boolean;
    runtime?: Parameters<typeof applyConversationSettings>[0];
  },
) {
  function authenticatedOffice(bearer: string) {
    const address = authenticate(bearer);
    if (!address) throw new Error("Office portal authorization expired");
    return workspace.office(address);
  }
  return {
    withAdminOffice<T>(bearer: string, consume: (scope: AdminOfficeScope) => T): T {
      const office = authenticatedOffice(bearer);
      return withBrowser(
        office.dir,
        () => authenticatedOffice(bearer) === office,
        (browser) => consume(Object.freeze({ workspaceBrowser: () => browser })),
      );
    },
    officeSettings: Object.freeze({
      model(bearer: string, provider: string, model: string, thinkingLevel?: ModelThinkingLevel) {
        const office = authenticatedOffice(bearer);
        if (
          !settings.registeredModel(provider, model) ||
          (thinkingLevel !== undefined && !isThinkingLevel(thinkingLevel))
        )
          return undefined;
        return applyConversationSettings(settings.runtime, office, {
          provider,
          model,
          thinkingLevel,
        });
      },
      skill(bearer: string, directory: string, state: "inherit" | "load" | "unload") {
        const office = authenticatedOffice(bearer);
        if (
          typeof directory !== "string" ||
          directory.includes("\\") ||
          directory.includes("\0") ||
          directory.split("/").some((part) => !part || part === "." || part === "..") ||
          !["inherit", "load", "unload"].includes(state)
        )
          throw new Error("Invalid office skill toggle");
        const patterns = officeSkillPatterns(office).filter(
          (pattern) => pattern.slice(1) !== directory,
        );
        if (state !== "inherit") patterns.push((state === "load" ? "+" : "-") + directory);
        updateSkillPatterns(office, "conversation", patterns);
      },
      visibility(bearer: string, value: "private" | null) {
        const office = authenticatedOffice(bearer);
        if (value !== null && value !== "private") throw new Error("Invalid office visibility");
        return applyOfficeVisibility(settings.runtime, office, value);
      },
      replyMode(bearer: string, replyMode: "top-level" | "thread") {
        const office = authenticatedOffice(bearer);
        if (office.address.platform !== "slack" || !["top-level", "thread"].includes(replyMode))
          throw new Error("Invalid Slack reply mode");
        return applyConversationSettings(settings.runtime, office, { slack: { replyMode } });
      },
    }),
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
