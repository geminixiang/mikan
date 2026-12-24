import { describe, expect, test } from "vitest";
import {
  COMMAND_MANIFEST,
  commandForms,
  isRetiredNewCommand,
  matchCommand,
  slashForms,
  telegramCommandMenu,
} from "../adapters/commands/manifest.js";
import { commandManifestEntry, isCommandText } from "../adapters/commands/manifest.js";
import { defaultCommandHandlers } from "../adapters/commands/registry.js";
import { MikanModels } from "../harness/models.js";

describe("command manifest", () => {
  test("isCommandText accepts every manifest name in slash and pi- form", () => {
    for (const entry of COMMAND_MANIFEST) {
      for (const spelling of [entry.name, ...(entry.aliases ?? [])]) {
        expect(isCommandText(`/${spelling}`), `/${spelling}`).toBe(true);
        expect(isCommandText(`/pi-${spelling}`), `/pi-${spelling}`).toBe(true);
        expect(isCommandText(`/${spelling}@mikan_bot`), `/${spelling}@bot`).toBe(true);
        expect(isCommandText(`/${spelling} arg`), `/${spelling} arg`).toBe(true);
      }
    }
    expect(isCommandText("hello /login")).toBe(false);
    expect(isCommandText("/loginish")).toBe(false);
  });

  test("retired commands have no manifest entry but are recognized at intake", () => {
    expect(() => commandManifestEntry("new")).toThrow(/Unknown command/);
    expect(COMMAND_MANIFEST.some((entry) => entry.slackCommand === "/pi-new")).toBe(false);
    for (const text of [
      "/new",
      " /PI-NEW arg",
      "/new@mikan_bot",
      "<@BOT> /new",
      "<@!123> /pi-new",
      "@bot /new@bot extra",
    ])
      expect(isRetiredNewCommand(text), text).toBe(true);
    for (const text of ["new", "/newer", "/pi-news", "discuss /new"])
      expect(isRetiredNewCommand(text), text).toBe(false);
  });

  test("session is the only bare command", () => {
    expect(COMMAND_MANIFEST.filter((entry) => entry.bare).map((entry) => entry.name)).toEqual([
      "session",
    ]);
    expect(commandForms("session")).toContain("session");
    expect(commandForms("login")).not.toContain("login");
  });

  test("admin is exposed on all three chat platforms", () => {
    const admin = commandManifestEntry("admin");
    expect(admin.slackCommand).toBe("/pi-admin");
    expect(admin.discord).toBe(true);
    expect(admin.telegramMenu).toEqual({});
    expect(admin.telegramCommand).toBe(true);
  });

  test("stop is registration-only: a magic word, never a Slack slash command", () => {
    const stop = COMMAND_MANIFEST.find((entry) => entry.name === "stop");
    expect(stop?.magicWord).toBe(true);
    expect(stop?.slackCommand).toBeUndefined();
    expect(stop?.slackRoute).toBeUndefined();
  });

  test("telegram menu derives from manifest order and overrides", () => {
    const menu = telegramCommandMenu();
    expect(menu).toEqual([
      { command: "login", description: "Manage optional personal accounts in your DM" },
      { command: "session", description: "Open the current session in the web viewer" },
      {
        command: "desktop",
        description: "Open this conversation's desktop to watch or use its sandbox",
      },
      { command: "model", description: "Switch this conversation's LLM model" },
      { command: "stop", description: "Stop ongoing conversation" },
      { command: "compact", description: "Summarize older messages to free up context" },
      { command: "admin", description: "Open the admin portal" },
    ]);
  });

  test("auto-reply keeps the legacy Slack spelling and portable command name", () => {
    const entry = commandManifestEntry("autoreply");
    expect(entry.aliases).toContain("auto-reply");
    expect(entry.slackCommand).toBe("/pi-auto-reply");
    expect(slashForms("autoreply")).toEqual([
      "/autoreply",
      "/pi-autoreply",
      "/auto-reply",
      "/pi-auto-reply",
    ]);
  });

  test("every Slack slash command uses a pi-prefixed accepted spelling", () => {
    for (const entry of COMMAND_MANIFEST) {
      if (!entry.slackCommand) continue;
      const accepted = [entry.name, ...(entry.aliases ?? [])].map((name) => `/pi-${name}`);
      expect(accepted).toContain(entry.slackCommand);
    }
  });

  test("unknown command names fail loudly instead of returning nothing", () => {
    expect(() => commandManifestEntry("frobnicate")).toThrow(/Unknown command in manifest/);
    expect(() => slashForms("frobnicate")).toThrow(/Unknown command in manifest/);
    expect(() => commandForms("frobnicate")).toThrow(/Unknown command in manifest/);
  });
});

describe("matchCommand", () => {
  const aliases = ["/model", "/pi-model"] as const;

  test("tokenizes args across arbitrary whitespace", () => {
    expect(matchCommand("  /model   openai/gpt-5\tnow ", aliases)).toEqual({
      command: "/model",
      args: ["openai/gpt-5", "now"],
    });
  });

  test("matches case-insensitively and returns the normalized command", () => {
    expect(matchCommand("/MODEL arg", aliases)).toEqual({ command: "/model", args: ["arg"] });
  });

  test("empty and non-command texts return null", () => {
    expect(matchCommand("", aliases)).toBeNull();
    expect(matchCommand("   ", aliases)).toBeNull();
    expect(matchCommand("hello /model", aliases)).toBeNull();
    expect(matchCommand("/models", aliases)).toBeNull();
  });

  test("strips a bot mention only when asked to", () => {
    expect(matchCommand("/model@mikan_bot arg", aliases, { stripMention: true })).toEqual({
      command: "/model",
      args: ["arg"],
    });
    expect(matchCommand("/model@mikan_bot arg", aliases)).toBeNull();
  });
});

describe("manifest-to-handler completeness", () => {
  test("every non-magic-word manifest entry constructs a handler", () => {
    const handlers = defaultCommandHandlers(
      MikanModels.create({ modelsJsonPath: "/nonexistent/models.json" }),
    );
    expect(handlers).toHaveLength(COMMAND_MANIFEST.filter((entry) => !entry.magicWord).length);
  });
});
