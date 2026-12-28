import type { CommandManifestEntry } from "./types.js";

interface SlashOptions extends Pick<
  CommandManifestEntry,
  "arg" | "bare" | "telegramCommand" | "slackRoute"
> {
  slackOnly?: boolean;
  slackAlias?: string;
}

function slash<Name extends string>(name: Name, description: string, options: SlashOptions = {}) {
  const { slackOnly, slackAlias, slackRoute, ...fields } = options;
  return {
    name,
    description,
    ...fields,
    ...(slackAlias && { aliases: [slackAlias] }),
    slackCommand: `/pi-${slackAlias ?? name}`,
    slackRoute: { ...(fields.arg && { includeText: true }), ...slackRoute },
    ...(slackOnly ? {} : { discord: true, telegramMenu: {} }),
  };
}

const entries = [
  slash("login", "Manage optional personal accounts in your DM", {
    arg: {
      name: "service",
      description: "Service to connect, or forget <service> to remove only Mikan’s access",
      required: false,
    },
    slackRoute: { privateCommand: true },
  }),
  slash("session", "Open the current session in the web viewer", {
    bare: true,
    slackRoute: { thread: true },
  }),
  slash("desktop", "Open this conversation's desktop to watch or use its sandbox"),
  slash("model", "Switch this conversation's LLM model", {
    arg: {
      name: "model",
      description: "provider/model[:thinking], e.g. anthropic/claude-sonnet-4-6:off",
      required: false,
    },
  }),
  slash("autoreply", "Enable, disable, or Jev-assist replies without mentions", {
    slackAlias: "auto-reply",
    arg: { name: "state", description: "on, off, or jev", required: true },
    slackOnly: true,
  }),
  {
    name: "stop",
    description: "Stop the current conversation",
    magicWord: true,
    discord: true,
    telegramMenu: { description: "Stop ongoing conversation" },
  },
  slash("compact", "Summarize older messages to free up context", {
    arg: { name: "instructions", description: "What the summary should keep", required: false },
    telegramCommand: true,
  }),
  slash("admin", "Open the admin portal", {
    slackRoute: { thread: true },
    telegramCommand: true,
  }),
];

export const COMMAND_MANIFEST: readonly CommandManifestEntry[] = entries;
export const HANDLER_NAMES = entries.flatMap((entry) => ("magicWord" in entry ? [] : [entry.name]));

export function commandManifestEntry(name: string): CommandManifestEntry {
  const entry = COMMAND_MANIFEST.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`Unknown command in manifest: ${name}`);
  return entry;
}

export function slashForms(name: string): readonly string[] {
  const entry = commandManifestEntry(name);
  return [entry.name, ...(entry.aliases ?? [])].flatMap((spelling) => [
    `/${spelling}`,
    `/pi-${spelling}`,
  ]);
}

export function commandForms(name: string): readonly string[] {
  const entry = commandManifestEntry(name);
  return [...(entry.bare ? [entry.name] : []), ...slashForms(name)];
}

export function telegramCommandMenu(): { command: string; description: string }[] {
  return COMMAND_MANIFEST.filter((entry) => entry.telegramMenu).map((entry) => ({
    command: entry.name,
    description: entry.telegramMenu?.description ?? entry.description,
  }));
}

interface MatchCommandOptions {
  stripMention?: boolean;
}

export function matchCommand<Command extends string>(
  text: string,
  aliases: readonly Command[],
  options?: MatchCommandOptions,
): { command: Command; args: string[] } | null {
  const [first, ...args] = text.trim().split(/\s+/);
  if (!first) return null;

  const token = options?.stripMention ? first.replace(/@\w+$/i, "") : first;
  const normalized = token.toLowerCase();
  const command = aliases.find((alias) => alias === normalized);
  return command === undefined ? null : { command, args };
}

export type HandlerName = (typeof HANDLER_NAMES)[number];

export function commandMatcher(name: HandlerName, options?: MatchCommandOptions) {
  const forms = commandForms(name);
  return (text: string) => matchCommand(text, forms, options)?.args;
}

const COMMAND_NAMES = COMMAND_MANIFEST.flatMap((entry) => [entry.name].concat(entry.aliases ?? []));

const COMMAND_TEXT_PATTERN = new RegExp(
  `^\\/(?:pi-[\\w-]+|${COMMAND_NAMES.join("|")})(?:@\\w+)?(?:\\s|$)`,
  "i",
);

export function isRetiredNewCommand(text: string): boolean {
  return /^\s*(?:(?:<@!?[\w-]+(?:\|[^>]+)?>|@[\w-]+)[:,]?\s*)?\/(?:pi-)?new(?:@\w+)?(?:\s|$)/i.test(
    text,
  );
}

const personalControls = new Set(["admin", "login"]);
export function isPersonalCommand(name: string) {
  return personalControls.has(name);
}
export function personalSlashCommand(command: unknown) {
  return COMMAND_MANIFEST.find(
    (entry) => entry.slackCommand === command && isPersonalCommand(entry.name),
  );
}
const ordinaryControls = COMMAND_MANIFEST.filter((entry) => !isPersonalCommand(entry.name)).flatMap(
  (entry) => commandForms(entry.name),
);
export function isOrdinaryControl(text: string) {
  return (
    text.trim().toLowerCase() === "stop" ||
    matchCommand(text, ordinaryControls, { stripMention: true }) !== null
  );
}

export function isCommandText(text: string): boolean {
  return isRetiredNewCommand(text) || COMMAND_TEXT_PATTERN.test(text.trim());
}
