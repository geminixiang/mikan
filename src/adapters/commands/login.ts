import type { Person } from "../../identity/types.js";
import type { OfficeAddress } from "../../office/types.js";
import { officeKey } from "../../office/index.js";
import { familyNamed, forgetPersonalCredentials, ownsLogin } from "../../vault/credentials.js";
import { slashForms, matchCommand } from "./manifest.js";
import type {
  CommandContext,
  CommandHandler,
  CommandServices,
  ParsedLoginCommand,
} from "./types.js";
import { portalNotConfiguredLines, replySummary } from "./utils.js";

const LOGIN_COMMANDS = slashForms("login");
export function parseLoginCommand(text: string): ParsedLoginCommand | null {
  const matched = matchCommand(text, LOGIN_COMMANDS);
  if (!matched) return null;
  const [subcommand, name, ...extra] = matched.args;
  if (subcommand?.toLowerCase() !== "forget") return name ? null : { action: "setup" };
  const family = name && extra.length === 0 ? familyNamed(name) : undefined;
  return family ? { action: "forget", family } : null;
}
interface LoginRequest {
  command: ParsedLoginCommand;
  address: OfficeAddress;
  owner: Person;
  services: Pick<CommandServices, "vaultManager" | "linkTokenStore" | "portalBaseUrl">;
}
export function loginReply({ command, address, owner, services }: LoginRequest): string[] {
  const vaultId = officeKey(address);
  if (command.action === "forget") {
    if (!ownsLogin(services.vaultManager, vaultId, command.family, owner))
      return [`No ${command.family.label} credential of yours is stored here.`];
    forgetPersonalCredentials(services.vaultManager, vaultId, command.family);
    return [
      `Your ${command.family.label} credential is removed from mikan; runs no longer use it.`,
      `To revoke it at the source, remove mikan's access in your ${command.family.label} account.`,
    ];
  }
  if (!services.portalBaseUrl) return portalNotConfiguredLines("Login");
  const token = services.linkTokenStore.create({
    owner,
    platform: address.platform,
    platformUserId: owner.user,
    conversationId: address.conversationId,
    vaultId,
    providerId: "",
  });
  return [
    `${services.portalBaseUrl}/link?token=${token.token}`,
    "Target: your personal credentials · Expires: 15 minutes",
  ];
}
export class LoginCommandHandler implements CommandHandler {
  async tryHandle(context: CommandContext): Promise<boolean> {
    const command = parseLoginCommand(context.commandText);
    if (!command) return false;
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
    await replySummary(
      context,
      "Vault",
      loginReply({
        command,
        address: context.address,
        owner: context.owner,
        services: context.services,
      }),
    );
    return true;
  }
}
