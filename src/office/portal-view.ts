import { applyConversationSettings, applyOfficeVisibility } from "../settings/apply.js";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { isThinkingLevel } from "../settings/index.js";
import { resolveOfficeVisibility } from "./projection.js";
import type { AdminOfficeScope, Office, OfficeAddress, Workspace } from "./types.js";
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
interface PortalPrincipal extends OfficeAddress {
  platformUserId: string;
  platformUserName?: string;
}
interface PortalOptions<Row> {
  sessionLink?: (office: Office, principal: PortalPrincipal) => Promise<string | undefined>;
  schedules?: {
    list(office: Office): Promise<Row[]>;
    delete(office: Office, name: string): Promise<void>;
  };
  registeredModel: (provider: string, model: string) => boolean;
  runtime?: Parameters<typeof applyConversationSettings>[0];
}
function sessionLinkIssuer(
  workspace: Workspace,
  authenticate: (bearer: string) => PortalPrincipal | undefined,
  issue: PortalOptions<never>["sessionLink"],
) {
  if (!issue) return undefined;
  return async (bearer: string) => {
    const principal = authenticate(bearer);
    if (!principal) throw new Error("Office portal authorization expired");
    const token = await issue(workspace.office(principal), principal);
    if (authenticate(bearer) !== principal) throw new Error("Office portal authorization changed");
    return token;
  };
}
export function portalOfficeAccess<Row = never>(
  workspace: Workspace,
  authenticate: (bearer: string) => PortalPrincipal | undefined,
  mutate: (root: string, directory: string, change: SkillChange) => boolean,
  withBrowser: WithBrowser,
  settings: PortalOptions<Row>,
) {
  function authenticatedOffice(bearer: string) {
    const address = authenticate(bearer);
    if (!address) throw new Error("Office portal authorization expired");
    return workspace.office(address);
  }
  const schedules = settings.schedules;
  return {
    issueSessionLink: sessionLinkIssuer(workspace, authenticate, settings.sessionLink),
    schedules: schedules
      ? Object.freeze({
          async list(bearer: string) {
            const office = authenticatedOffice(bearer);
            const rows = await schedules.list(office);
            if (authenticatedOffice(bearer) !== office)
              throw new Error("Office authorization changed");
            return rows;
          },
          delete(bearer: string, name: string) {
            return schedules.delete(authenticatedOffice(bearer), name);
          },
        })
      : undefined,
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
