import type { Person } from "../../identity/types.js";
import { familyNamed, forgetPersonalCredentials, ownsLogin } from "../../vault/credentials.js";
import { slashForms, matchCommand } from "./manifest.js";
import type { CommandContext, CommandHandler, ParsedLoginCommand } from "./types.js";
import { portalNotConfiguredLines, replySummary } from "./utils.js";
import { officeKey } from "../../office/index.js";

const LOGIN_COMMANDS = slashForms("login");

export function parseLoginCommand(text: string): ParsedLoginCommand | null {
  const matched = matchCommand(text, LOGIN_COMMANDS);
  if (!matched) return null;

  const [subcommand, name, ...extra] = matched.args;
  if (subcommand?.toLowerCase() !== "forget") return name ? null : { action: "setup" };
  const family = name && extra.length === 0 ? familyNamed(name) : undefined;
  return family ? { action: "forget", family } : null;
}

export class LoginCommandHandler implements CommandHandler {
  async tryHandle(context: CommandContext): Promise<boolean> {
    const parsed = parseLoginCommand(context.commandText);
    if (!parsed) return false;

    if (!context.verifiedMessage) {
      await replySummary(context, "Vault", [
        "`/login` only works when you send it in the chat app itself, not through a link or a button.",
      ]);
      return true;
    }

    if (!context.directConversation || !context.owner) {
      await replySummary(context, "Vault", [
        "為了保護你的憑證，`/login` 只能在與機器人的私訊中使用。",
        "請先私訊機器人，再重新執行 `/login`。",
      ]);
      return true;
    }

    if (parsed.action === "forget") await forgetLogin(context, context.owner, parsed.family);
    else await startLoginSetup(context, context.owner);
    return true;
  }
}

async function startLoginSetup(context: CommandContext, owner: Person): Promise<void> {
  if (!context.services.portalBaseUrl) {
    await replySummary(context, "Vault", portalNotConfiguredLines("Login"));
    return;
  }

  const token = context.services.linkTokenStore.create({
    owner,
    platform: context.platform,
    platformUserId: context.platformUserId,
    conversationId: context.conversationId,
    vaultId: officeKey(context.address),
    providerId: "",
  });
  await replySummary(context, "Vault", [
    `${context.services.portalBaseUrl}/link?token=${token.token}`,
    "Target: your personal credentials · Expires: 15 minutes",
  ]);
}

async function forgetLogin(
  context: CommandContext,
  owner: Person,
  family: Extract<ParsedLoginCommand, { action: "forget" }>["family"],
): Promise<void> {
  const vaultKey = officeKey(context.address);
  const { vaultManager } = context.services;
  if (!ownsLogin(vaultManager, vaultKey, family, owner)) {
    await replySummary(context, "Vault", [
      `No ${family.label} credential of yours is stored here.`,
    ]);
    return;
  }
  forgetPersonalCredentials(vaultManager, vaultKey, family);
  await replySummary(context, "Vault", [
    `Your ${family.label} credential is removed from mikan; runs no longer use it.`,
    `To revoke it at the source, remove mikan's access in your ${family.label} account.`,
  ]);
}
