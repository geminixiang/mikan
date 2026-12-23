import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createOfficeAddress } from "../office/index.js";
import type { Office } from "../office/types.js";
import {
  conversationSettingsPath,
  createGlobalSettingsFile,
  findUnusedSettings,
  loadGlobalSettings,
  personalComputersEnabled,
  resolveConversationSettings,
  loadGithubPolicy,
  setSlackConversationAutoReply,
  slackConversationAutoReplyMode,
  updateConversationSettings,
  updateGlobalSettings,
} from "../settings/index.js";
import { createWorkspace, settingsStore } from "./workspace-fixture.js";

function llmSettings(model: string): string {
  return JSON.stringify({ llm: { provider: "anthropic", model, thinkingLevel: "off" } });
}

describe("loadGlobalSettings", () => {
  let stateDir: string;

  function office(): Office {
    return createWorkspace({ root: join(stateDir, "workspace"), stateDir }).office(
      createOfficeAddress("slack", "C123"),
    );
  }

  beforeEach(() => {
    stateDir = join(tmpdir(), `mikan-test-${Date.now()}-${Math.random()}`);
    mkdirSync(stateDir, { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.MIKAN_AI_PROVIDER;
    delete process.env.MIKAN_AI_MODEL;
    if (existsSync(stateDir)) rmSync(stateDir, { recursive: true });
  });

  test("only the global boolean can enable personal computers and settings edits preserve it", () => {
    const store = settingsStore(stateDir);
    const path = join(stateDir, "settings.json");
    writeFileSync(path, llmSettings("main"));
    expect(personalComputersEnabled(store)).toBe(false);
    const dm = office();
    mkdirSync(dm.stateDir, { recursive: true });
    writeFileSync(join(dm.stateDir, "settings.json"), JSON.stringify({ personalComputers: true }));
    expect(findUnusedSettings(store, [dm])).toEqual([
      { path: join(dm.stateDir, "settings.json"), keys: ["personalComputers"] },
    ]);
    expect(personalComputersEnabled(store)).toBe(false);
    for (const enabled of [true, false]) {
      writeFileSync(
        path,
        JSON.stringify({ llm: { provider: "faux", model: "main" }, personalComputers: enabled }),
      );
      updateGlobalSettings(store, { model: "updated" });
      expect(personalComputersEnabled(store)).toBe(enabled);
      expect(JSON.parse(readFileSync(path, "utf8")).personalComputers).toBe(enabled);
    }
    writeFileSync(path, JSON.stringify({ personalComputers: "true" }));
    expect(() => personalComputersEnabled(store)).toThrow(/Malformed settings/);
  });

  test("ignores retired auto-reply configuration without rewriting existing files", () => {
    const path = join(stateDir, "settings.json");
    const content = JSON.stringify({
      llm: {
        provider: "anthropic",
        model: "main",
        thinkingLevel: "off",
        autoReply: { provider: "retired", model: "judge" },
      },
      autoReply: { enabled: true, rules: ["reply to everything"] },
    });
    writeFileSync(path, content);
    expect(loadGlobalSettings(settingsStore(stateDir))).toMatchObject({
      provider: "anthropic",
      model: "main",
    });
    expect(loadGlobalSettings(settingsStore(stateDir))).not.toHaveProperty("autoReply");
    expect(readFileSync(path, "utf8")).toBe(content);
  });

  test("finds the settings keys mikan ignores without creating conversation settings", () => {
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "anthropic", model: "main", thinkingLevel: "off", autoReply: {} },
        sandbox: { cpus: "1", image: { workspaceMount: "full" } },
        slack: { replyMode: "thread", autoReply: "on" },
        autoReply: { enabled: true },
      }),
    );
    const configured = office();
    mkdirSync(configured.stateDir, { recursive: true });
    writeFileSync(
      join(configured.stateDir, "settings.json"),
      JSON.stringify({
        llm: { model: "other" },
        slack: { autoReply: "jev" },
        mcpServers: { docs: { url: "x", timeout: 5 } },
      }),
    );
    const unconfigured = createWorkspace({ root: join(stateDir, "workspace"), stateDir }).office(
      createOfficeAddress("slack", "C456"),
    );

    expect(findUnusedSettings(settingsStore(stateDir), [configured, unconfigured])).toEqual([
      {
        path: join(stateDir, "settings.json"),
        keys: ["llm.autoReply", "sandbox.image", "slack.autoReply", "autoReply"],
      },
      { path: join(configured.stateDir, "settings.json"), keys: ["mcpServers.docs.timeout"] },
    ]);
    expect(existsSync(join(unconfigured.stateDir, "settings.json"))).toBe(false);
  });

  test("conversation settings inherit the global settings of their own workspace, not ~/.mikan", () => {
    const otherStateDir = join(stateDir, "home", ".mikan");
    mkdirSync(otherStateDir, { recursive: true });
    writeFileSync(join(stateDir, "settings.json"), llmSettings("workspace-model"));
    writeFileSync(join(otherStateDir, "settings.json"), llmSettings("home-model"));
    vi.stubEnv("HOME", join(stateDir, "home"));

    expect(resolveConversationSettings(office()).model).toBe("workspace-model");
  });

  test("creates the office's settings directory private to the owner", () => {
    const settingsPath = conversationSettingsPath(office());
    expect(statSync(join(settingsPath, "..")).mode & 0o777).toBe(0o700);
  });

  test("throws when global settings.json is missing", () => {
    expect(() => loadGlobalSettings(settingsStore(stateDir))).toThrow(
      /Missing global settings file/,
    );
  });

  test("creates onboard settings", () => {
    const settingsPath = createGlobalSettingsFile(settingsStore(stateDir));
    expect(settingsPath).toBe(join(stateDir, "settings.json"));
    const config = loadGlobalSettings(settingsStore(stateDir));
    expect(config.provider).toBe("anthropic");
    expect(config.model).toBe("claude-sonnet-4-6");
    expect(config.thinkingLevel).toBe("off");
    expect(config.sandbox?.cpus).toBe("0.5");
    expect(config.sandbox?.memory).toBe("1g");
    expect(JSON.parse(readFileSync(settingsPath, "utf-8")).sandbox).toEqual({
      cpus: "0.5",
      memory: "1g",
    });
  });

  test("reads provider and model from settings.json", () => {
    updateGlobalSettings(settingsStore(stateDir), { provider: "openai", model: "gpt-4o" });
    const config = loadGlobalSettings(settingsStore(stateDir));
    expect(config.provider).toBe("openai");
    expect(config.model).toBe("gpt-4o");
  });

  test("reads the GitHub policy from settings.json", () => {
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "openai", model: "gpt-4o", thinkingLevel: "off" },
        github: {
          repos: ["acme/*"],
          publicRepos: true,
          triggers: ["mention"],
          operatorNote: "private fixture",
        },
      }),
    );
    expect(loadGithubPolicy(settingsStore(stateDir))).toEqual({
      repos: ["acme/*"],
      publicRepos: true,
      users: null,
      minPermission: "write",
      capabilities: new Set(),
      triggers: new Set(["mention"]),
    });
  });

  test("keeps the GitHub policy when another setting changes", () => {
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "openai", model: "gpt-4o", thinkingLevel: "off" },
        github: { repos: ["acme/*"] },
      }),
    );
    updateGlobalSettings(settingsStore(stateDir), { model: "gpt-5" });
    expect(loadGithubPolicy(settingsStore(stateDir)).repos).toEqual(["acme/*"]);
  });

  test("reports a sentry.dsn left in settings.json as ignored", () => {
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "openai", model: "gpt-4o", thinkingLevel: "off" },
        sentry: { dsn: "https://public@example.invalid/1" },
      }),
    );
    expect(findUnusedSettings(settingsStore(stateDir), [])).toEqual([
      { path: join(stateDir, "settings.json"), keys: ["sentry"] },
    ]);
  });

  test("reads sandbox cpus and memory from settings.json", () => {
    updateGlobalSettings(settingsStore(stateDir), {
      sandbox: {
        cpus: "0.5",
        memory: "512m",
      },
    });
    const config = loadGlobalSettings(settingsStore(stateDir));
    expect(config.sandbox?.cpus).toBe("0.5");
    expect(config.sandbox?.memory).toBe("512m");
  });

  test("sandbox cpus and memory are undefined when omitted from settings", () => {
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "anthropic", model: "claude-sonnet-4-6", thinkingLevel: "off" },
      }),
      "utf-8",
    );
    const config = loadGlobalSettings(settingsStore(stateDir));
    expect(config.sandbox?.cpus).toBeUndefined();
    expect(config.sandbox?.memory).toBeUndefined();
  });

  test("provider and model come from settings.json, not env vars", () => {
    updateGlobalSettings(settingsStore(stateDir), { provider: "openai", model: "gpt-4o" });
    process.env.MIKAN_AI_PROVIDER = "google";
    process.env.MIKAN_AI_MODEL = "gemini-2.0-flash";

    const config = loadGlobalSettings(settingsStore(stateDir));
    expect(config.provider).toBe("openai");
    expect(config.model).toBe("gpt-4o");
  });

  test("ignores settings.json in non-state directories", () => {
    const otherDir = join(tmpdir(), `mikan-other-${Date.now()}`);
    mkdirSync(otherDir, { recursive: true });
    try {
      writeFileSync(
        join(otherDir, "settings.json"),
        JSON.stringify({ llm: { provider: "openai", model: "gpt-4o" } }),
        "utf-8",
      );
      createGlobalSettingsFile(settingsStore(stateDir));
      const config = loadGlobalSettings(settingsStore(stateDir));
      expect(config.provider).toBe("anthropic");
      expect(config.model).toBe("claude-sonnet-4-6");
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  test("throws on malformed settings.json instead of silently falling back", () => {
    writeFileSync(join(stateDir, "settings.json"), "{ invalid json }", "utf-8");
    expect(() => loadGlobalSettings(settingsStore(stateDir))).toThrow(/Malformed settings file/);
  });

  test("throws on settings.json whose top-level value is not an object", () => {
    writeFileSync(join(stateDir, "settings.json"), "[]", "utf-8");
    expect(() => loadGlobalSettings(settingsStore(stateDir))).toThrow(/expected a JSON object/);
  });

  test("throws on settings.json with invalid nested field types", () => {
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "anthropic", model: "claude-sonnet-4-6", thinkingLevel: "off" },
        sandbox: { cpus: 2 },
      }),
      "utf-8",
    );

    expect(() => loadGlobalSettings(settingsStore(stateDir))).toThrow(
      /Malformed settings file.*sandbox.*cpus.*must be string/,
    );
  });

  test("throws on settings.json with invalid thinkingLevel", () => {
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "anthropic", model: "claude-sonnet-4-6", thinkingLevel: "on" },
      }),
      "utf-8",
    );

    expect(() => loadGlobalSettings(settingsStore(stateDir))).toThrow(
      /Malformed settings file.*thinkingLevel.*must be equal to one of the allowed values/,
    );
  });

  test("throws on conversation settings.json with invalid nested field types", () => {
    createGlobalSettingsFile(settingsStore(stateDir));
    const conversation = office();
    mkdirSync(conversation.stateDir, { recursive: true });
    writeFileSync(
      join(conversation.stateDir, "settings.json"),
      JSON.stringify({ office: { visibility: "everyone" } }),
      "utf-8",
    );

    expect(() => resolveConversationSettings(conversation)).toThrow(
      /Malformed settings file.*visibility/,
    );
  });

  test("conversation model config overrides global provider and model only", () => {
    updateGlobalSettings(settingsStore(stateDir), {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });
    const conversation = office();
    updateConversationSettings(conversation, {
      provider: "openai",
      model: "gpt-4o",
      thinkingLevel: "low",
    });

    const config = resolveConversationSettings(conversation);
    expect(config.provider).toBe("openai");
    expect(config.model).toBe("gpt-4o");
    expect(config.thinkingLevel).toBe("low");
    expect(existsSync(join(conversation.dir, "settings.json"))).toBe(false);
    expect(JSON.parse(readFileSync(conversationSettingsPath(conversation), "utf-8"))).toEqual({
      llm: { provider: "openai", model: "gpt-4o", thinkingLevel: "low" },
    });
  });

  test("retired door-policy keys load but are dropped from the resolved config", () => {
    createGlobalSettingsFile(settingsStore(stateDir));
    const conversation = office();
    mkdirSync(conversation.stateDir, { recursive: true });
    writeFileSync(
      conversationSettingsPath(conversation),
      JSON.stringify({
        sandbox: { memory: "2g", image: { workspaceMount: "full" }, workspace: { layout: "full" } },
      }),
    );

    const config = resolveConversationSettings(conversation);
    expect(config.sandbox).toEqual({
      cpus: "0.5",
      memory: "2g",
    });
  });

  test("sandbox settings merge at the leaf level across global and conversation", () => {
    createGlobalSettingsFile(settingsStore(stateDir));
    updateGlobalSettings(settingsStore(stateDir), { sandbox: { cpus: "1" } });
    const conversation = office();
    updateConversationSettings(conversation, { sandbox: { memory: "2g" } });

    const config = resolveConversationSettings(conversation);
    expect(config.sandbox?.cpus).toBe("1");
    expect(config.sandbox?.memory).toBe("2g");
  });

  test("office MCP entries remain stored but cannot add, replace or disable runner connections", () => {
    createGlobalSettingsFile(settingsStore(stateDir));
    updateGlobalSettings(settingsStore(stateDir), {
      mcpServers: {
        github: { command: "npx", args: ["-y", "server-github"], env: { TOKEN: "t" } },
        docs: { url: "https://docs.example/mcp" },
      },
    });
    const conversation = office();
    updateConversationSettings(conversation, {
      mcpServers: {
        github: { command: "npx", args: ["-y", "server-github"], disabled: true },
        local: { command: "./bin/local-mcp" },
      },
    });

    const config = resolveConversationSettings(conversation);
    expect(config.mcpServers).toEqual({
      github: { command: "npx", args: ["-y", "server-github"], env: { TOKEN: "t" } },
      docs: { url: "https://docs.example/mcp" },
    });
    expect(
      JSON.parse(readFileSync(conversationSettingsPath(conversation), "utf8")).mcpServers.local,
    ).toEqual({ command: "./bin/local-mcp" });
  });

  test("conversation slack config overrides global reply mode", () => {
    updateGlobalSettings(settingsStore(stateDir), { slack: { replyMode: "top-level" } });
    const conversation = office();
    updateConversationSettings(conversation, { slack: { replyMode: "thread" } });

    const config = resolveConversationSettings(conversation);
    expect(config.slack?.replyMode).toBe("thread");
    expect(JSON.parse(readFileSync(conversationSettingsPath(conversation), "utf-8"))).toEqual({
      slack: { replyMode: "thread" },
    });
  });

  test("auto-reply is stored with the conversation and leaves the reply mode alone", () => {
    updateGlobalSettings(settingsStore(stateDir), { slack: { replyMode: "thread" } });
    const conversation = office();
    expect(slackConversationAutoReplyMode(conversation)).toBe("off");

    setSlackConversationAutoReply(conversation, "jev");
    expect(slackConversationAutoReplyMode(conversation)).toBe("jev");
    expect(resolveConversationSettings(conversation).slack).toEqual({ replyMode: "thread" });

    updateConversationSettings(conversation, { slack: { replyMode: "top-level" } });
    expect(slackConversationAutoReplyMode(conversation)).toBe("jev");

    setSlackConversationAutoReply(conversation, "off");
    expect(JSON.parse(readFileSync(conversationSettingsPath(conversation), "utf-8"))).toEqual({
      slack: { replyMode: "top-level" },
    });
  });

  test("auto-reply in the global settings does not apply to a conversation", () => {
    createGlobalSettingsFile(settingsStore(stateDir));
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "anthropic", model: "main", thinkingLevel: "off" },
        slack: { autoReply: "on" },
      }),
    );

    expect(slackConversationAutoReplyMode(office())).toBe("off");
  });

  test("never reads a settings.json planted in the sandbox-visible office directory", () => {
    createGlobalSettingsFile(settingsStore(stateDir));
    const conversation = office();
    mkdirSync(conversation.dir, { recursive: true });
    writeFileSync(
      join(conversation.dir, "settings.json"),
      JSON.stringify({ sandbox: { memory: "9g" } }),
    );

    expect(resolveConversationSettings(conversation).sandbox?.memory).toBe("1g");
    expect(existsSync(join(conversation.dir, "settings.json"))).toBe(true);
  });
});

describe("updateGlobalSettings", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = join(tmpdir(), `mikan-test-${Date.now()}-${Math.random()}`);
    mkdirSync(stateDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(stateDir)) rmSync(stateDir, { recursive: true });
  });

  test("creates settings.json with given config", () => {
    updateGlobalSettings(settingsStore(stateDir), {
      provider: "google",
      model: "gemini-2.0-flash",
    });
    const config = loadGlobalSettings(settingsStore(stateDir));
    expect(config.provider).toBe("google");
    expect(config.model).toBe("gemini-2.0-flash");
    expect(JSON.parse(readFileSync(join(stateDir, "settings.json"), "utf-8"))).toEqual({
      llm: {
        provider: "google",
        model: "gemini-2.0-flash",
        thinkingLevel: "off",
      },
      sandbox: {
        cpus: "0.5",
        memory: "1g",
      },
      slack: { replyMode: "top-level" },
    });
  });

  test("merges with existing settings — preserves unrelated fields", () => {
    updateGlobalSettings(settingsStore(stateDir), { provider: "openai", model: "gpt-4o" });
    updateGlobalSettings(settingsStore(stateDir), { model: "gpt-4o-mini" });
    const config = loadGlobalSettings(settingsStore(stateDir));
    expect(config.provider).toBe("openai");
    expect(config.model).toBe("gpt-4o-mini");
    expect(JSON.parse(readFileSync(join(stateDir, "settings.json"), "utf-8"))).toEqual({
      llm: {
        provider: "openai",
        model: "gpt-4o-mini",
        thinkingLevel: "off",
      },
      sandbox: {
        cpus: "0.5",
        memory: "1g",
      },
      slack: { replyMode: "top-level" },
    });
  });

  test("creates parent directories if they don't exist", () => {
    const nested = join(stateDir, "a", "b", "c");
    updateGlobalSettings(settingsStore(nested), { provider: "anthropic" });
    expect(existsSync(join(nested, "settings.json"))).toBe(true);
  });
});
