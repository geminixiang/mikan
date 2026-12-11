import * as log from "../../log.js";
import { DEFAULT_SHARED_PROFILE_READ_ONLY, sharedVaultKey } from "../../vault/index.js";
import {
  PERSONAL_CREDENTIALS,
  loginKeyFromEnv,
  loginOwner,
  personalCredential,
} from "../../vault/personal-credentials.js";
import { slashForms, matchCommand } from "./manifest.js";
import type { CommandContext, CommandHandler, ParsedLoginCommand } from "./types.js";
import { portalNotConfiguredLines, replySummary } from "./utils.js";
import { createOfficeAddress, officeKey } from "../../office/index.js";
import { errorMessage } from "../../unknown-values.js";

const LOGIN_COMMANDS = slashForms("login");

const SHARED_OPERATIONS = ["create", "update", "delete"] as const;

export function parseLoginCommand(text: string): ParsedLoginCommand | null {
  const matched = matchCommand(text, LOGIN_COMMANDS);
  if (!matched) return null;

  const [subcommand, operation, name, ...extra] = matched.args;
  if (!subcommand) return { action: "setup" };
  if (extra.length > 0) return null;

  const verb = subcommand.toLowerCase();
  if (verb === "forget") {
    const credential = personalCredential((entry) => entry.id === operation?.toLowerCase());
    return credential && !name ? { action: "forget", credential: credential.id } : null;
  }
  if (verb === "shared") return parseSharedLogin(operation?.toLowerCase(), name);
  if (verb === "copy" && operation && !name) return { action: "copy_shared", name: operation };
  return operation ? null : { action: "setup" };
}

function parseSharedLogin(
  operation: string | undefined,
  name: string | undefined,
): ParsedLoginCommand | null {
  if (operation === "list") return name ? null : { action: "shared_list" };
  const matched = SHARED_OPERATIONS.find((candidate) => candidate === operation);
  if (!matched || !name) return null;
  return { action: `shared_${matched}`, name };
}

function ensureLoginVault(context: CommandContext): string {
  const { conversationId, vaultConversationId } = context;
  return officeKey(
    createOfficeAddress(context.address.platform, vaultConversationId ?? conversationId),
  );
}

async function refreshCopiedVaultRuntime(context: CommandContext): Promise<string | undefined> {
  const targetAddress = createOfficeAddress(
    context.address.platform,
    context.vaultConversationId ?? context.conversationId,
  );
  const cleared = context.services.runtime?.refreshConversation(targetAddress);
  if (cleared === false) {
    return "A session is currently running, so the sandbox was not restarted. The copied credentials will be applied after the run finishes and the sandbox is recreated.";
  }

  if (!context.services.provisioner) {
    return "The cached session was refreshed. The sandbox will pick up copied credentials on the next provision.";
  }

  await context.services.provisioner.remove(officeKey(targetAddress));
  return "The sandbox container was removed and will be recreated with the copied env and file mounts on the next message.";
}

export class LoginCommandHandler implements CommandHandler {
  async tryHandle(context: CommandContext): Promise<boolean> {
    const parsed = parseLoginCommand(context.commandText);
    if (!parsed) return false;

    if (!context.authority) {
      await replySummary(context, "Vault", [
        "`/login` only works when you send it in the chat app itself, not through a link or a button.",
      ]);
      return true;
    }

    if (!context.directConversation) {
      await replySummary(context, "Vault", [
        "為了保護你的憑證，`/login` 只能在與機器人的私訊中使用。",
        "請先私訊機器人，再重新執行 `/login`。",
      ]);
      return true;
    }

    if (parsed.action === "forget") await forgetLogin(context, parsed.credential);
    else if (parsed.action === "shared_list") await listSharedProfiles(context);
    else if (parsed.action === "shared_delete") await deleteSharedProfile(context, parsed.name);
    else if (parsed.action === "copy_shared") await copySharedProfile(context, parsed.name);
    else await startLoginSetup(context, parsed);
    return true;
  }
}

async function replyVaultError(context: CommandContext, error: unknown): Promise<void> {
  await replySummary(context, "Vault", [errorMessage(error)]);
}

async function listSharedProfiles(context: CommandContext): Promise<void> {
  const profiles = context.services.vaultManager.listSharedVaults();
  await replySummary(
    context,
    "Vault",
    profiles.length > 0
      ? ["Shared login profiles:", ...profiles.map((name) => `- ${name}`)]
      : ["No shared login profiles found."],
  );
}

async function deleteSharedProfile(context: CommandContext, name: string): Promise<void> {
  try {
    const deleted = context.services.vaultManager.deleteSharedVault(name);
    await replySummary(context, "Vault", [
      deleted
        ? `Deleted shared login profile \`${name}\`.`
        : `Shared login profile \`${name}\` does not exist.`,
    ]);
  } catch (error) {
    await replyVaultError(context, error);
  }
}

async function copySharedProfile(context: CommandContext, name: string): Promise<void> {
  try {
    const vaultId = ensureLoginVault(context);
    const result = context.services.vaultManager.copySharedVaultTo(name, vaultId);
    const refreshNote = await refreshCopiedVaultRuntime(context);
    await replySummary(context, "Vault", [
      `Copied shared login profile \`${name}\` into this conversation.`,
      "Shared values overwrite matching conversation values; conversation-only values are kept.",
      `Copied: ${result.envKeysCopied} env key(s), ${result.filesCopied} file(s).`,
      `${PERSONAL_CREDENTIALS.map((entry) => entry.label).join(", ")} keys are not copied; link your own account with /login in a direct message to the bot.`,
      ...(refreshNote ? [refreshNote] : []),
    ]);
  } catch (error) {
    await replyVaultError(context, error);
  }
}

async function startLoginSetup(context: CommandContext, parsed: ParsedLoginCommand): Promise<void> {
  if (!context.services.portalBaseUrl) {
    await replySummary(context, "Vault", portalNotConfiguredLines("Login"));
    return;
  }

  let vaultId: string;
  try {
    vaultId = resolveLoginVaultId(context, parsed);
  } catch (error) {
    log.logWarning(
      `[${context.conversationId}] Failed to prepare login vault for ${context.platform}/${context.platformUserId}`,
      errorMessage(error),
    );
    await replySummary(context, "Vault", [
      "Login setup failed on the server.",
      "請稍後重試，或聯絡管理員檢查 vault 儲存權限。",
    ]);
    return;
  }

  if (!context.services.vaultManager.canWrite(vaultId)) {
    await replySummary(context, "Vault", [DEFAULT_SHARED_PROFILE_READ_ONLY]);
    return;
  }

  const token = context.services.linkTokenStore.create({
    platform: context.platform,
    platformUserId: context.platformUserId,
    conversationId: context.conversationId,
    vaultId,
    providerId: "",
    ownVault: !isSharedSetup(parsed) && vaultId === officeKey(context.address),
  });
  await replySummary(context, "Vault", [
    `${context.services.portalBaseUrl}/link?token=${token.token}`,
    `Target: ${loginVaultLabel(parsed)} · Expires: 15 minutes`,
  ]);
}

function isSharedSetup(
  parsed: ParsedLoginCommand,
): parsed is { action: "shared_create" | "shared_update"; name: string } {
  return parsed.action === "shared_create" || parsed.action === "shared_update";
}

function resolveLoginVaultId(context: CommandContext, parsed: ParsedLoginCommand): string {
  const shared = isSharedSetup(parsed);
  const vaultId = shared ? (sharedVaultKey(parsed.name) ?? "") : ensureLoginVault(context);
  if (vaultId) return vaultId;
  throw new Error(
    shared ? `Invalid shared login profile name: ${parsed.name}` : "Invalid vault id",
  );
}

function loginVaultLabel(parsed: ParsedLoginCommand): string {
  return isSharedSetup(parsed) ? `shared login profile (${parsed.name})` : "your vault";
}

async function forgetLogin(context: CommandContext, credentialId: string): Promise<void> {
  const credential = personalCredential((entry) => entry.id === credentialId)!;
  const vaultId = ensureLoginVault(context);
  const { vaultManager } = context.services;
  const env = vaultManager.resolve(vaultId)?.env ?? {};
  const key = loginKeyFromEnv(credential);
  if (
    loginOwner({ credential, key, env, vaultKey: vaultId }) !==
    `${context.platform}/${context.platformUserId}`
  ) {
    await replySummary(context, "Vault", [`No ${credential.label} account is linked to you here.`]);
    return;
  }
  vaultManager.upsertEnv(vaultId, {}, credential.envKeys);
  await replySummary(context, "Vault", [
    `Your ${credential.label} account is removed from mikan; it no longer acts as you on ${credential.label}.`,
    `To revoke the token itself, remove mikan from the authorized apps of your ${credential.label} account.`,
  ]);
}
