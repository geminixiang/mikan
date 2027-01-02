import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as prompts from "@clack/prompts";
import {
  beginOnboarding,
  PLATFORM_ENV_GROUPS,
  envSetReport,
  pinOperatorInstallation,
  readEnv,
} from "../env-manifest.js";
import { listRegisteredOffices, officeKey } from "../office/index.js";
import { operatorInstallation } from "../office/operator-view.js";
import { ensureSecureStateDir } from "./state-files.js";
import { errorMessage } from "../unknown-values.js";
type InspectOperatorSettings = () => Readonly<{ exists: boolean; displayPath: string }>;
import {
  createGlobalSettingsFile,
  DEFAULT_ONBOARD_LLM,
  pinGlobalSettings,
} from "../settings/index.js";
import type { OnboardLlmChoice, SettingsStore } from "../settings/types.js";
import { atomicWritePrivateFile } from "../file-guards.js";
import {
  MINIMAL_SANDBOX_IMAGE,
  PM2_ECOSYSTEM_FILENAME,
  renderPm2Ecosystem,
} from "./pm2-ecosystem.js";
import { PUBLISHED_SANDBOX_SPEC } from "../sandbox/registry.js";
import { publishedSandboxImage } from "../sandbox/published-image.js";
import type { OnboardIo } from "./types.js";
import {
  createSlackApp,
  SLACK_APP_CUSTOMIZATION_FILE,
  SLACK_CONFIG_TOKEN_FILE,
  slackAppApi,
  slackAppCustomizationProblem,
  slackBotNameProblem,
  writeConfigTokens,
  writeSlackAppCustomization,
} from "../adapters/slack/app-config.js";
import type {
  SlackAppApi,
  SlackAppCustomization,
  SlackConfigTokens,
} from "../adapters/slack/types.js";

interface CreatedSlackApp {
  appId: string;
  tokens: SlackConfigTokens;
  customization: SlackAppCustomization;
}

interface AdapterAnswers {
  githubRepos?: string[];
  slackApp?: CreatedSlackApp;
  cancelled?: boolean;
}

class OnboardAborted extends Error {
  constructor() {
    super("Onboarding aborted.");
  }
}

async function answer<T extends string | number | boolean>(
  result: Promise<T | typeof prompts.CANCEL_SYMBOL>,
): Promise<T> {
  const value = await result;
  if (prompts.isCancel(value)) throw new OnboardAborted();
  return value;
}

function terminalIo(): OnboardIo {
  return {
    ask: (message) => answer(prompts.text({ message: message.trim() })),
    askSecret: (message) => answer(prompts.password({ message: message.trim() })),
    select: (message, labels) =>
      answer(
        prompts.select({
          message,
          options: labels.map((label, value) => ({ label, value })),
        }),
      ),
    confirm: (message) => answer(prompts.confirm({ message, initialValue: true })),
    print: (line) => prompts.log.info(line.trim()),
    close: () => {},
  };
}

async function askRequired(io: OnboardIo, query: string, secret = false): Promise<string> {
  for (;;) {
    const value = (secret ? await io.askSecret(query) : await io.ask(query)).trim();
    if (secret && /[\r\n]/.test(value)) {
      io.print("  Enter a single line.");
      continue;
    }
    if (value) return value;
    io.print("  (required)");
  }
}

async function askSlackDisplay(io: OnboardIo): Promise<SlackAppCustomization> {
  for (;;) {
    const name = (await io.ask("  App and bot name [mikan]: ")).trim();
    const description = (await io.ask("  Short description [mikan Slack assistant]: ")).trim();
    const display_information = {
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
    };
    const customization = Object.keys(display_information).length ? { display_information } : {};
    const problem = slackAppCustomizationProblem(customization);
    if (!problem) {
      const botNameProblem = name ? slackBotNameProblem(name) : undefined;
      if (botNameProblem) io.print(`  ${botNameProblem}`);
      return customization;
    }
    io.print(`  ${problem}`);
  }
}

async function createSlackAppInteractively(
  io: OnboardIo,
  env: Record<string, string>,
  apps: SlackAppApi,
): Promise<AdapterAnswers> {
  io.print(
    "  Open https://api.slack.com/apps, find Your App Configuration Tokens at the bottom, generate a token for your workspace, and copy its Refresh Token. mikan keeps it to update the app when you upgrade.",
  );
  const refreshToken = await askRequired(io, "  Configuration refresh token (xoxe-1-…): ", true);
  const customization = await askSlackDisplay(io);
  const name = customization.display_information?.name ?? "mikan";
  if (!(await io.confirm(`Create the Slack app "${name}" now?`))) {
    io.print("Cancelled before requesting a new Slack app in this attempt.");
    return { cancelled: true };
  }
  const created = await createSlackApp({ apps, refreshToken, customization });
  io.print(`  Created Slack app ${created.appId}. Two steps Slack only offers in its web pages:`);
  io.print(
    `  1. Install it: ${created.installUrl}\n     Approve, then copy the Bot User OAuth Token (xoxb-…) from OAuth & Permissions.`,
  );
  io.print(
    `  2. Create its Socket Mode token: https://api.slack.com/apps/${created.appId}/general\n     Under App-Level Tokens, generate a token with the connections:write scope and copy it (xapp-…).`,
  );
  try {
    env.SLACK_BOT_TOKEN = await askRequired(io, "  SLACK_BOT_TOKEN (xoxb-…): ", true);
    env.SLACK_APP_TOKEN = await askRequired(io, "  SLACK_APP_TOKEN (xapp-…): ", true);
  } catch (error) {
    if (error instanceof OnboardAborted)
      io.print(
        "Setup stopped after Slack confirmed this app. Before running onboard again, verify that app in Slack using the ID above. Finish installing it if needed, then choose “Use a Slack app I already created” with both tokens from that app.",
      );
    throw error;
  }
  return { slackApp: { appId: created.appId, tokens: created.tokens, customization } };
}

async function askAdapter(
  io: OnboardIo,
  env: Record<string, string>,
  apps: SlackAppApi,
): Promise<AdapterAnswers> {
  io.print("\nStep 1/3 — chat adapter");
  const index = await io.select(
    "Platform",
    PLATFORM_ENV_GROUPS.map((group) => group.title),
  );
  const group = PLATFORM_ENV_GROUPS[index]!;
  if (group.key === "slack") {
    io.print(
      "If a previous setup stopped, check Your Apps in the intended Slack workspace first. If the app is there, choose “Use a Slack app I already created”.",
    );
    const create = await io.select("Slack app", [
      "Create a new Slack app for me (needs a Slack configuration token)",
      "Use a Slack app I already created",
    ]);
    if (create === 0) return createSlackAppInteractively(io, env, apps);
    io.print("  Later, `mikan slack token` lets mikan keep this app configured when you upgrade.");
  }
  for (const spec of group.vars) {
    env[spec.name] = await askRequired(io, `  ${spec.name} (${spec.doc}): `, spec.secret);
  }
  if (group.key !== "github") return {};
  return {
    githubRepos: await askList(io, "  Repositories (owner/repo or owner/*, comma-separated): "),
  };
}

async function askList(io: OnboardIo, query: string) {
  for (;;) {
    const values = (await io.ask(query))
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (values.length) return values;
    io.print("  Enter at least one value.");
  }
}

async function askLlm(
  io: OnboardIo,
  env: Record<string, string>,
): Promise<{ llm: OnboardLlmChoice; modelsJson?: string }> {
  io.print("\nStep 2/3 — LLM provider");
  const defaults = [
    { label: "Anthropic", key: "ANTHROPIC_API_KEY", ...DEFAULT_ONBOARD_LLM },
    { label: "OpenAI", key: "OPENAI_API_KEY", provider: "openai", model: "gpt-5.2" },
  ];
  const index = await io.select("Provider", [
    ...defaults.map(({ label, key }) => `${label} (${key})`),
    "Custom OpenAI-compatible endpoint (vLLM, proxy, …) — writes models.json",
  ]);
  const preset = defaults[index];
  if (preset) {
    const { key, provider, model } = preset;
    env[key] = await askRequired(io, `  ${key}: `, true);
    return { llm: { provider, model } };
  }
  const provider = (await io.ask("  Provider name [custom]: ")).trim() || "custom";
  const baseUrl = await askRequired(io, "  Base URL (e.g. http://host:8080/v1): ");
  const apiKey = (await io.askSecret("  API key (empty if none): ")).trim();
  const ids = await askList(io, "  Model ids (comma-separated): ");
  const modelsJson = JSON.stringify(
    {
      providers: {
        [provider]: {
          api: "openai-completions",
          baseUrl,
          apiKey: apiKey ? apiKey : undefined,
          models: ids.map((id) => ({ id })),
        },
      },
    },
    null,
    2,
  );
  return { llm: { provider, model: ids[0]! }, modelsJson };
}

async function askSandboxSpec(io: OnboardIo): Promise<string> {
  io.print(
    "\nStep 3/3 — sandbox image (one container per conversation; needs nerdctl, Podman, or Docker)",
  );
  const index = await io.select("Sandbox image", [
    `${publishedSandboxImage()} (recommended: git, gh, gcloud, node, python, browser; follows mikan upgrades)`,
    `${MINIMAL_SANDBOX_IMAGE} (minimal: shell only, no git or package installs)`,
    "Another image from Docker Hub or a registry…",
  ]);
  if (index === 0) return PUBLISHED_SANDBOX_SPEC;
  if (index === 1) return `oci:${MINIMAL_SANDBOX_IMAGE}`;
  return `oci:${await askRequired(io, "  Image (e.g. registry/name:tag): ")}`;
}

export function renderEnvFile(existing: string | undefined, vars: Record<string, string>): string {
  const pending = new Map<string, string>();
  for (const [key, value] of Object.entries(vars)) {
    const literal = /^['"]/.test(value) ? `"${value}"` : value;
    pending.set(key, `${key}=${literal}`);
  }
  const lines: string[] = [];
  for (const line of existing ? existing.split("\n") : []) {
    const eq = line.indexOf("=");
    const key = eq > 0 ? line.slice(0, eq).trim() : "";
    if (Object.hasOwn(vars, key)) {
      const replacement = pending.get(key);
      if (replacement) lines.push(replacement);
      pending.delete(key);
    } else if (line.trim() || lines.length > 0) lines.push(line);
  }
  while (lines.at(-1) === "") lines.pop();
  return `${[...lines, ...pending.values()].join("\n")}\n`;
}

export async function runOnboardWizard(
  settings: SettingsStore,
  inspect: InspectOperatorSettings,
  io: OnboardIo,
  paths?: { envFilePath?: string; workspace?: string },
  deps: { slackApps?: SlackAppApi } = {},
): Promise<number> {
  const existingSettings = inspect();
  if (existingSettings.exists) {
    io.print(`Global settings already exists at ${existingSettings.displayPath}.`);
    io.print(
      "Review the existing settings and credentials before making changes. Onboarding will not overwrite them.",
    );
    return 1;
  }

  const env: Record<string, string> = {};
  const apps = deps.slackApps ?? slackAppApi();
  const { cancelled, slackApp, githubRepos } = await askAdapter(io, env, apps);
  if (cancelled) return 1;
  let saved = false;
  try {
    const { stateDir } = settings;
    const { displayPath: settingsPath } = inspect();
    const { llm, modelsJson } = await askLlm(io, env);
    const sandboxSpec = await askSandboxSpec(io);

    const modelsPath = join(stateDir, "models.json");
    const envFilePath = paths?.envFilePath ?? join(stateDir, "mikan.env");
    if (modelsJson && existsSync(modelsPath)) {
      io.print(
        `models.json already exists at ${modelsPath}. Add the provider manually before retrying; no settings or credentials were saved.`,
      );
      return 1;
    }
    io.print(
      `Review settings\nProvider: ${llm.provider}\nModel: ${llm.model}\nSandbox: ${sandboxSpec}\nSettings: ${settingsPath}\nCredentials: ${envFilePath}${modelsJson ? `\nModels: ${modelsPath}` : ""}\nSecrets are hidden.`,
    );
    if (!(await io.confirm("Save these settings?"))) {
      io.print("Onboarding cancelled; no settings or credentials were saved.");
      return 1;
    }

    if (inspect().exists) throw new Error("Settings already exist; onboarding stopped");
    createGlobalSettingsFile(settings, { llm, githubRepos });
    io.print(`\nWrote ${settingsPath}`);

    if (slackApp) {
      writeConfigTokens(stateDir, slackApp.tokens);
      if (slackApp.customization.display_information) {
        writeSlackAppCustomization(stateDir, slackApp.customization);
      }
      io.print(`Wrote the Slack configuration token and app settings to ${stateDir}`);
    }

    if (modelsJson) {
      atomicWritePrivateFile(modelsPath, `${modelsJson}\n`);
      io.print(`Wrote ${modelsPath}`);
    }

    const existing = existsSync(envFilePath) ? readFileSync(envFilePath, "utf-8") : undefined;
    atomicWritePrivateFile(envFilePath, renderEnvFile(existing, env));
    io.print(`Wrote ${envFilePath} (0600)`);

    io.print(`\n${envSetReport((name) => env[name] ?? readEnv(name))}`);

    const ecosystemPath = join(stateDir, PM2_ECOSYSTEM_FILENAME);
    if (existsSync(ecosystemPath)) {
      io.print(`Kept existing ${ecosystemPath}`);
    } else {
      atomicWritePrivateFile(ecosystemPath, renderPm2Ecosystem(sandboxSpec, paths?.workspace));
      io.print(`Wrote ${ecosystemPath}`);
    }
    io.print("Start mikan now or after a restart:");
    const workspaceArg = paths?.workspace ? ` '${paths.workspace.replaceAll("'", "'\\''")}'` : "";
    io.print(`  mikan --env-file ~/.mikan/mikan.env --sandbox=${sandboxSpec}${workspaceArg}`);
    io.print("Wait for the workspace check and bot startup, then send the bot a DM.");
    saved = true;
    return 0;
  } finally {
    if (!saved) await discardSlackApp(io, apps, slackApp);
  }
}

async function discardSlackApp(
  io: OnboardIo,
  apps: SlackAppApi,
  slackApp: CreatedSlackApp | undefined,
): Promise<void> {
  if (!slackApp) return;
  try {
    await apps.delete(slackApp.tokens.token, slackApp.appId);
  } catch {
    io.print(
      "Slack app deletion was not confirmed. Check the app ID shown above in Your Apps before taking further action.",
    );
    return;
  }
  io.print(`Deleted the Slack app ${slackApp.appId} created during onboarding.`);
}

export async function runOnboardCommand(
  settings: SettingsStore,
  inspect: InspectOperatorSettings,
  workspace?: string,
): Promise<number> {
  const { stateDir } = settings;
  inspect();
  if (!process.stdin.isTTY) {
    const settingsPath = createGlobalSettingsFile(settings);
    console.log(`Created global settings at ${settingsPath}`);
    console.log(
      `Review the file, then start mikan with workspace ${workspace ?? join(stateDir, "workspace")}.`,
    );
    return 0;
  }
  prompts.intro("Mikan setup · arrows to choose · Esc / Ctrl+C to cancel");
  const io = terminalIo();
  try {
    const code = await runOnboardWizard(settings, inspect, io, { workspace });
    prompts.outro(code === 0 ? "Setup complete" : "Setup not saved");
    return code;
  } catch (err) {
    if (err instanceof OnboardAborted) {
      prompts.cancel("Onboarding stopped.");
      return 1;
    }
    throw err;
  } finally {
    io.close();
  }
}

export async function onboardInstallation(stateDir: string, workingDir: string): Promise<number> {
  try {
    using pins = new DisposableStack();
    const onboarding = beginOnboarding(
      stateDir,
      workingDir,
      () => listRegisteredOffices(stateDir).map(officeKey),
      [SLACK_APP_CUSTOMIZATION_FILE, SLACK_CONFIG_TOKEN_FILE],
    );
    pins.defer(onboarding.release);
    onboarding.recordFreshBaseline();
    ensureSecureStateDir(stateDir);
    const root = operatorInstallation(stateDir, pinOperatorInstallation);
    pins.defer(root.close);
    const settings = pinGlobalSettings(stateDir);
    pins.defer(settings.close);
    const workspace = workingDir === join(stateDir, "workspace") ? undefined : workingDir;
    return await runOnboardCommand(
      settings,
      () => {
        onboarding.assertUnchanged();
        return root.inspectSettings();
      },
      workspace,
    );
  } catch (error) {
    console.error(errorMessage(error));
    return 1;
  }
}
