import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { MessagingBot, ConversationResponder, SenderAuthority } from "../types.js";
import { MikanModels } from "../harness/models.js";
import { AdminCommandHandler } from "../adapters/commands/admin.js";
import { AutoReplyCommandHandler } from "../adapters/commands/auto-reply.js";
import { conversationSettingsPath, slackConversationAutoReplyMode } from "../settings/index.js";
import { dispatchCommand } from "../adapters/commands/registry.js";
import { COMMAND_MANIFEST } from "../adapters/commands/manifest.js";
import { LoginCommandHandler, parseLoginCommand } from "../adapters/commands/login.js";
import { ModelCommandHandler } from "../adapters/commands/model.js";
import { NewCommandHandler } from "../adapters/commands/new.js";
import { SessionViewCommandHandler } from "../adapters/commands/session-view.js";
import { DesktopCommandHandler } from "../adapters/commands/desktop.js";
import { OfficeDesktop } from "../sandbox/desktop.js";
import { createDesktopOpener } from "../harness/desktop.js";
import { createOfficeAddress, createWorkspace, officeKey } from "../office/index.js";
import type {
  CommandContext,
  CommandHandler,
  CommandServices,
} from "../adapters/commands/types.js";
import { SessionStore } from "../sessions/session-store.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import type { VaultManager } from "../vault/types.js";
import { loginEnv, loginKey, personalCredential } from "../vault/personal-credentials.js";

const GITHUB = personalCredential((entry) => entry.id === "github")!;

interface RecordingResponseCtx extends ConversationResponder {
  responses: string[];
}

function fakeResponseCtx(): RecordingResponseCtx {
  const responses: string[] = [];
  return {
    responses,
    respond: vi.fn(async (text: string) => {
      responses.push(text);
    }),
    replaceResponse: vi.fn(async () => {}),
    respondDiagnostic: vi.fn(async (text: string) => {
      responses.push(text);
    }),
    setTyping: vi.fn(async () => {}),
    setWorking: vi.fn(async () => {}),
    uploadFile: vi.fn(async () => {}),
    deleteResponse: vi.fn(async () => {}),
  } as RecordingResponseCtx;
}

function fakeMessagingBot(overrides: Partial<MessagingBot> = {}): MessagingBot {
  return {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    postMessage: vi.fn(async () => "ts-1"),
    updateMessage: vi.fn(async () => {}),
    enqueueEvent: vi.fn(() => true),
    conversationKindOf: () => "shared",
    getMessagingInfo: vi.fn(() => ({
      name: "slack",
      formattingGuide: "",
      channels: [],
      users: [],
    })),
    ...overrides,
  };
}

function fakeVaultManager(): VaultManager & { entries: Set<string> } {
  const entries = new Set<string>();
  return {
    entries,
    hasEntry: (key) => entries.has(key),
    canWrite: () => true,
    resolve: () => undefined,
    isEnabled: () => true,
    upsertEnv: (key) => {
      entries.add(key);
    },
    deleteEnvKey: () => false,
    upsertFile: (key) => {
      entries.add(key);
    },
    listSharedVaults: () => [],
    deleteSharedVault: () => false,
    copySharedVaultTo: () => ({ filesCopied: 0, envKeysCopied: 0 }),
  };
}

interface RecordedLinkToken {
  platform: string;
  platformUserId: string;
  conversationId: string;
  vaultId: string;
  providerId: string;
  ownVault: boolean;
}

function fakeLinkTokenStore() {
  const created: RecordedLinkToken[] = [];
  return {
    created,
    create(input: RecordedLinkToken) {
      created.push(input);
      return { token: "tok-link" };
    },
  };
}

function fakeSessionViewTokenStore() {
  const created: { sessionKey: string }[] = [];
  return {
    created,
    create(options: { sessionKey: string }) {
      created.push({ sessionKey: options.sessionKey });
      return { token: "tok-sv" };
    },
  };
}

function fakeProvisioner() {
  const provisioner = new DockerContainerManager("ubuntu:24.04");
  const remove = vi.spyOn(provisioner, "remove").mockResolvedValue();
  return { provisioner, remove };
}

function testWorkspace(root: string) {
  return createWorkspace({ root, stateDir: join(root, "state") });
}

interface BuildContextArgs {
  commandText: string;
  privateConversation?: boolean;
  directConversation?: boolean;
  authority?: SenderAuthority;
  conversationId?: string;
  vaultConversationId?: string;
  bot?: MessagingBot;
  services?: Partial<CommandServices>;
  platform?: "slack" | "discord" | "telegram";
}

function buildContext(args: BuildContextArgs): CommandContext & {
  responder: RecordingResponseCtx;
} {
  const responder = fakeResponseCtx();
  const services: CommandServices = {
    workspace: testWorkspace("/tmp/no-such-working-dir"),
    runtime: {
      handleNewCommand: vi.fn(),
      handleCompactCommand: vi.fn().mockResolvedValue({ compacted: false }),
      refreshConversation: vi.fn().mockReturnValue(true),
    },
    vaultManager: fakeVaultManager(),
    linkTokenStore: fakeLinkTokenStore(),
    sessionViewTokenStore: fakeSessionViewTokenStore(),
    adminTokenStore: { create: () => ({ token: "tok-admin" }) },
    portalBaseUrl: "https://portal.example",
    ...args.services,
  };
  return {
    bot: args.bot ?? fakeMessagingBot(),
    responder,
    platform: args.platform ?? "slack",
    address: createOfficeAddress(args.platform ?? "slack", args.conversationId ?? "C123"),
    platformUserId: "U123",
    conversationId: args.conversationId ?? "C123",
    vaultConversationId: args.vaultConversationId,
    sessionKey: args.conversationId ?? "C123",
    commandText: args.commandText,
    privateConversation: args.privateConversation ?? false,
    directConversation: args.directConversation ?? args.privateConversation ?? false,
    authority: "authority" in args ? args.authority : "own_message",
    messagingInfo: {
      name: args.platform ?? "slack",
      formattingGuide: "",
      channels: [],
      users: [],
    },
    services,
  };
}

describe("COMMAND_MANIFEST platform registration budgets", () => {
  test("descriptions fit Discord's 100-character limits", () => {
    for (const entry of COMMAND_MANIFEST) {
      expect(entry.description.length, `${entry.name} description`).toBeLessThanOrEqual(100);
      if (entry.arg) {
        expect(entry.arg.description.length, `${entry.name} arg description`).toBeLessThanOrEqual(
          100,
        );
      }
      if (entry.telegramMenu?.description) {
        expect(
          entry.telegramMenu.description.length,
          `${entry.name} telegram description`,
        ).toBeLessThanOrEqual(100);
      }
    }
  });
});

describe("dispatchCommand", () => {
  test("returns false when no handler accepts the command", async () => {
    const a: CommandHandler = { tryHandle: vi.fn(async () => false) };
    const b: CommandHandler = { tryHandle: vi.fn(async () => false) };
    const ctx = buildContext({ commandText: "hello" });

    const handled = await dispatchCommand([a, b], ctx);

    expect(handled).toBe(false);
    expect(a.tryHandle).toHaveBeenCalledOnce();
    expect(b.tryHandle).toHaveBeenCalledOnce();
  });

  test("short-circuits on the first handler that accepts", async () => {
    const a: CommandHandler = { tryHandle: vi.fn(async () => true) };
    const b: CommandHandler = { tryHandle: vi.fn(async () => true) };
    const ctx = buildContext({ commandText: "/login" });

    const handled = await dispatchCommand([a, b], ctx);

    expect(handled).toBe(true);
    expect(a.tryHandle).toHaveBeenCalledOnce();
    expect(b.tryHandle).not.toHaveBeenCalled();
  });

  test("falls through to the next handler when the first declines", async () => {
    const a: CommandHandler = { tryHandle: vi.fn(async () => false) };
    const b: CommandHandler = { tryHandle: vi.fn(async () => true) };
    const ctx = buildContext({ commandText: "/session" });

    const handled = await dispatchCommand([a, b], ctx);

    expect(handled).toBe(true);
    expect(a.tryHandle).toHaveBeenCalledOnce();
    expect(b.tryHandle).toHaveBeenCalledOnce();
  });
});

describe("ModelCommandHandler", () => {
  const handler = new ModelCommandHandler(
    MikanModels.create({ modelsJsonPath: "/nonexistent/models.json" }),
  );

  test("prefers a registered colon model ID before validating its suffix", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mikan-model-command-test-"));
    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { recursive: true });
    const modelsPath = join(dir, "models.json");
    writeFileSync(
      modelsPath,
      JSON.stringify({
        providers: {
          provider: {
            api: "openai-completions",
            apiKey: "test",
            models: [{ id: "model:2026-01" }],
          },
        },
      }),
    );

    try {
      const commandHandler = new ModelCommandHandler(
        MikanModels.create({
          modelsJsonPath: modelsPath,
        }),
      );
      const ctx = buildContext({
        commandText: "/model provider/model:2026-01",
        services: { workspace: testWorkspace(dir) },
      });

      expect(await commandHandler.tryHandle(ctx)).toBe(true);
      expect(ctx.responder.responses[0]).toContain("Switched: `provider/model:2026-01`");
      expect(ctx.responder.responses[0]).not.toContain("未知的 thinking level");
      expect(ctx.services.runtime?.refreshConversation).toHaveBeenCalledWith(
        createOfficeAddress("slack", "C123"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ["/model foo", "無效的模型參數"],
    ["/model provider/", "無效的模型參數"],
    ["/model provider/model:unknown", "未知的 thinking level"],
    ["/model openai/gpt:bogus", "未知的 thinking level"],
  ])("rejects invalid model input: %s", async (commandText, expectedMessage) => {
    const ctx = buildContext({ commandText });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(ctx.responder.responses[0]).toContain(expectedMessage);
    expect(ctx.responder.responses[0]).not.toContain("Current:");
    expect(ctx.responder.responses[0]).not.toContain("Switched:");
  });
});

describe("AutoReplyCommandHandler", () => {
  test("cycles through on, jev, and off for the current conversation", async () => {
    const root = mkdtempSync(join(tmpdir(), "mikan-auto-reply-command-"));
    try {
      const workspace = testWorkspace(root);
      const handler = new AutoReplyCommandHandler();
      const on = buildContext({ commandText: "/pi-auto-reply on", services: { workspace } });
      const office = workspace.office(on.address);

      const stored = () => JSON.parse(readFileSync(conversationSettingsPath(office), "utf-8"));

      expect(await handler.tryHandle(on)).toBe(true);
      expect(slackConversationAutoReplyMode(office)).toBe("on");
      expect(stored()).toEqual({ slack: { autoReply: "on" } });

      const jev = buildContext({ commandText: "/pi-auto-reply jev", services: { workspace } });
      expect(await handler.tryHandle(jev)).toBe(true);
      expect(slackConversationAutoReplyMode(office)).toBe("jev");

      const off = buildContext({ commandText: "/pi-auto-reply off", services: { workspace } });
      expect(await handler.tryHandle(off)).toBe(true);
      expect(slackConversationAutoReplyMode(office)).toBe("off");
      expect(stored()).toEqual({});
      expect(existsSync(office.dir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("accepts only on, off, or jev", async () => {
    const handler = new AutoReplyCommandHandler();
    const ctx = buildContext({ commandText: "/pi-auto-reply status" });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(ctx.responder.responses.join("\n")).toContain("<on|off|jev>");
  });
});

describe("AdminCommandHandler", () => {
  const handler = new AdminCommandHandler();

  test("requires slash form", async () => {
    const ctx = buildContext({ commandText: "admin" });
    expect(await handler.tryHandle(ctx)).toBe(false);
  });

  test("refuses /admin sent through a link or button", async () => {
    const create = vi.fn(() => ({ token: "tok-admin" }));
    const ctx = buildContext({
      commandText: "/admin",
      privateConversation: true,
      authority: undefined,
      services: { adminTokenStore: { create } },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(create).not.toHaveBeenCalled();
  });

  test("does not expose an admin link in shared conversations without private replies", async () => {
    const create = vi.fn(() => ({ token: "tok-admin" }));
    const ctx = buildContext({
      commandText: "/admin",
      platform: "telegram",
      services: { adminTokenStore: { create } },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(create).not.toHaveBeenCalled();
    expect(ctx.responder.responses.join("\n")).toContain("direct conversation");
  });
});

describe("LoginCommandHandler", () => {
  const handler = new LoginCommandHandler();

  test("parses login commands only", () => {
    expect(parseLoginCommand("/login")).toEqual({ action: "setup" });
    expect(parseLoginCommand("login")).toBeNull();
    expect(parseLoginCommand("/login github_oauth")).toEqual({ action: "setup" });
    expect(parseLoginCommand("/pi-login github")).toEqual({ action: "setup" });
    expect(parseLoginCommand("/pi-login shared create team-tools")).toEqual({
      action: "shared_create",
      name: "team-tools",
    });
    expect(parseLoginCommand("/pi-login shared update team-tools")).toEqual({
      action: "shared_update",
      name: "team-tools",
    });
    expect(parseLoginCommand("/pi-login shared delete team-tools")).toEqual({
      action: "shared_delete",
      name: "team-tools",
    });
    expect(parseLoginCommand("/pi-login shared list")).toEqual({ action: "shared_list" });
    expect(parseLoginCommand("/pi-login copy team-tools")).toEqual({
      action: "copy_shared",
      name: "team-tools",
    });
    expect(parseLoginCommand("/pi-login forget github")).toEqual({
      action: "forget",
      credential: "github",
    });
    expect(parseLoginCommand("/pi-login forget")).toBeNull();
    expect(parseLoginCommand("help")).toBeNull();
  });

  test("refuses a login sent through a link or button, which is not the person's own message", async () => {
    const linkTokenStore = fakeLinkTokenStore();
    const ctx = buildContext({
      commandText: "/login",
      privateConversation: true,
      authority: undefined,
      services: { linkTokenStore },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(linkTokenStore.created).toHaveLength(0);
    expect(ctx.responder.responses[0]).toContain("only works when you send it in the chat app");
  });

  test("issues no setup link for the default shared profile", async () => {
    const linkTokenStore = fakeLinkTokenStore();
    const vaultManager = fakeVaultManager();
    vaultManager.canWrite = (key) => key !== "shared/team";
    const ctx = buildContext({
      commandText: "/pi-login shared update team",
      privateConversation: true,
      services: { linkTokenStore, vaultManager },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(linkTokenStore.created).toHaveLength(0);
    expect(ctx.responder.responses[0]).toContain("read-only");
  });

  test("forget github removes the sender's whole GitHub login from their DM vault in one write", async () => {
    vi.stubEnv("GITHUB_OAUTH_CLIENT_SECRET", "oauth-client-secret");
    const vaultManager = fakeVaultManager();
    const dmKey = officeKey(createOfficeAddress("slack", "D123"));
    vaultManager.resolve = vi.fn(() => ({
      mounts: [],
      env: {
        GH_TOKEN: "personal-token",
        GITHUB_OAUTH_ACCESS_TOKEN: "personal-token",
        JINA_API_KEY: "kept",
        ...loginEnv(GITHUB, loginKey(GITHUB, "oauth-client-secret")!, {
          owner: "slack/U123",
          vaultKey: dmKey,
          token: "personal-token",
        }),
      },
    }));
    const upsertEnv = vi.fn();
    vaultManager.upsertEnv = upsertEnv;
    const ctx = buildContext({
      commandText: "/pi-login forget github",
      privateConversation: true,
      conversationId: "D123",
      services: { vaultManager },
    });

    try {
      expect(await handler.tryHandle(ctx)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(upsertEnv).toHaveBeenCalledTimes(1);
    expect(upsertEnv).toHaveBeenCalledWith(dmKey, {}, GITHUB.envKeys);
    expect(ctx.responder.responses[0]).toContain("no longer acts as you");
  });

  test("forget github leaves a vault alone when it holds no verified login of the sender", async () => {
    const vaultManager = fakeVaultManager();
    vaultManager.resolve = vi.fn(() => ({ mounts: [], env: { GH_TOKEN: "shared-read-only" } }));
    const upsertEnv = vi.fn();
    vaultManager.upsertEnv = upsertEnv;
    const ctx = buildContext({
      commandText: "/pi-login forget github",
      privateConversation: true,
      conversationId: "D123",
      services: { vaultManager },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(upsertEnv).not.toHaveBeenCalled();
    expect(ctx.responder.responses[0]).toContain("No GitHub account is linked");
  });

  test("declines unrelated commands", async () => {
    const ctx = buildContext({ commandText: "hello" });
    expect(await handler.tryHandle(ctx)).toBe(false);
  });

  test("rejects in non-private conversations without creating a token", async () => {
    const linkTokenStore = fakeLinkTokenStore();
    const ctx = buildContext({
      commandText: "/login",
      privateConversation: false,
      services: { linkTokenStore },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(linkTokenStore.created).toHaveLength(0);
    expect(ctx.responder.responses[0]).toContain("私訊");
  });

  test("refuses a slash command in a channel, whose reply is private but whose vault is the channel's", async () => {
    const linkTokenStore = fakeLinkTokenStore();
    const ctx = buildContext({
      commandText: "/pi-login",
      privateConversation: true,
      directConversation: false,
      services: { linkTokenStore },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(linkTokenStore.created).toHaveLength(0);
    expect(ctx.responder.responses[0]).toContain("私訊");
  });

  test("reports missing portalBaseUrl", async () => {
    const linkTokenStore = fakeLinkTokenStore();
    const ctx = buildContext({
      commandText: "/login",
      privateConversation: true,
      services: { linkTokenStore, portalBaseUrl: undefined },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(linkTokenStore.created).toHaveLength(0);
    expect(ctx.responder.responses[0]).toContain("MIKAN_LINK_URL");
  });

  test("creates a link token and replies with the portal URL", async () => {
    const linkTokenStore = fakeLinkTokenStore();
    const ctx = buildContext({
      commandText: "/login",
      privateConversation: true,
      services: { linkTokenStore },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(linkTokenStore.created).toEqual([
      {
        platform: "slack",
        platformUserId: "U123",
        conversationId: "C123",
        vaultId: officeKey(createOfficeAddress("slack", "C123")),
        providerId: "",
        ownVault: true,
      },
    ]);
    expect(ctx.responder.responses[0]).toContain("https://portal.example/link?token=tok-link");
  });

  test("creates a link token for shared profile setup", async () => {
    const linkTokenStore = fakeLinkTokenStore();
    const ctx = buildContext({
      commandText: "/pi-login shared create team-tools",
      privateConversation: true,
      services: { linkTokenStore },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(linkTokenStore.created).toEqual([
      {
        platform: "slack",
        platformUserId: "U123",
        conversationId: "C123",
        vaultId: "shared/team-tools",
        providerId: "",
        ownVault: false,
      },
    ]);
    expect(ctx.responder.responses[0]).toContain("shared login profile (team-tools)");
  });

  test("lists and deletes shared login profiles", async () => {
    const vaultManager = fakeVaultManager();
    vaultManager.listSharedVaults = vi.fn(() => ["team-tools"]);
    vaultManager.deleteSharedVault = vi.fn(() => true);

    const listCtx = buildContext({
      commandText: "/pi-login shared list",
      privateConversation: true,
      services: { vaultManager },
    });
    expect(await handler.tryHandle(listCtx)).toBe(true);
    expect(listCtx.responder.responses[0]).toContain("team-tools");

    const deleteCtx = buildContext({
      commandText: "/pi-login shared delete team-tools",
      privateConversation: true,
      services: { vaultManager },
    });
    expect(await handler.tryHandle(deleteCtx)).toBe(true);
    expect(vaultManager.deleteSharedVault).toHaveBeenCalledWith("team-tools");
  });

  test("copies shared login profile into the conversation vault", async () => {
    const vaultManager = fakeVaultManager();
    vaultManager.copySharedVaultTo = vi.fn(() => ({ envKeysCopied: 2, filesCopied: 1 }));
    const { provisioner, remove } = fakeProvisioner();
    const ctx = buildContext({
      commandText: "/pi-login copy team-tools",
      privateConversation: true,
      services: {
        vaultManager,
        provisioner,
      },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(vaultManager.copySharedVaultTo).toHaveBeenCalledWith(
      "team-tools",
      officeKey(createOfficeAddress("slack", "C123")),
    );
    expect(ctx.services.runtime?.refreshConversation).toHaveBeenCalledWith(
      createOfficeAddress("slack", "C123"),
    );
    expect(remove).toHaveBeenCalledWith(officeKey(createOfficeAddress("slack", "C123")));
    expect(ctx.responder.responses[0]).toContain("Copied shared login profile `team-tools`");
    expect(ctx.responder.responses[0]).toContain("GitHub keys are not copied");
    expect(ctx.responder.responses[0]).toContain("/login in a direct message");
    expect(ctx.responder.responses[0]).toContain("will be recreated with the copied env");
  });

  test("does not restart an image sandbox while the target conversation is running", async () => {
    const vaultManager = fakeVaultManager();
    vaultManager.copySharedVaultTo = vi.fn(() => ({ envKeysCopied: 2, filesCopied: 1 }));
    const { provisioner, remove } = fakeProvisioner();
    const ctx = buildContext({
      commandText: "/pi-login copy team-tools",
      privateConversation: true,
      services: {
        vaultManager,
        provisioner,
        runtime: {
          handleNewCommand: vi.fn(),
          handleCompactCommand: vi.fn().mockResolvedValue({ compacted: false }),
          refreshConversation: vi.fn().mockReturnValue(false),
        },
      },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    expect(ctx.services.runtime?.refreshConversation).toHaveBeenCalledWith(
      createOfficeAddress("slack", "C123"),
    );
    expect(ctx.responder.responses[0]).toContain("currently running");
  });

  test("uses vaultConversationId for vault routing when reply channel differs", async () => {
    const linkTokenStore = fakeLinkTokenStore();
    const vaultManager = fakeVaultManager();
    const ctx = buildContext({
      commandText: "/login",
      privateConversation: true,
      conversationId: "D123",
      vaultConversationId: "C123",
      services: {
        linkTokenStore,
        vaultManager,
      },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(linkTokenStore.created).toEqual([
      {
        platform: "slack",
        platformUserId: "U123",
        conversationId: "D123",
        vaultId: officeKey(createOfficeAddress("slack", "C123")),
        providerId: "",
        ownVault: false,
      },
    ]);
    expect(vaultManager.entries.size).toBe(0);
  });
});

describe("SessionViewCommandHandler", () => {
  const handler = new SessionViewCommandHandler();
  let workingDir: string;

  beforeEach(() => {
    workingDir = join(
      tmpdir(),
      `cmd-session-view-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(workingDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(workingDir, { recursive: true, force: true });
  });

  test("declines unrelated commands", async () => {
    const ctx = buildContext({ commandText: "hello" });
    expect(await handler.tryHandle(ctx)).toBe(false);
  });

  test("uses bot.postPrivate for shared conversations when available", async () => {
    const conversationId = "C123";
    const conversationDir = join(
      workingDir,
      officeKey(createOfficeAddress("slack", conversationId)),
    );
    mkdirSync(conversationDir, { recursive: true });
    await (
      await SessionStore.open(
        testWorkspace(workingDir).office(createOfficeAddress("slack", conversationId)),
        conversationId,
      )
    ).close();

    const postPrivate = vi.fn(
      async (_conversationId: string, _userId: string, _text: string) => {},
    );
    const bot = fakeMessagingBot({ postPrivate });
    const sessionViewTokenStore = fakeSessionViewTokenStore();
    const ctx = buildContext({
      commandText: "/session",
      privateConversation: false,
      bot,
      services: { workspace: testWorkspace(workingDir), sessionViewTokenStore },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(postPrivate).toHaveBeenCalledOnce();
    expect(postPrivate).toHaveBeenCalledWith(
      "C123",
      "U123",
      expect.stringContaining("/session?token=tok-sv"),
    );
    expect(sessionViewTokenStore.created).toHaveLength(1);
  });

  test("rejects shared conversations on platforms without postPrivate", async () => {
    const bot = fakeMessagingBot();
    delete (bot as { postPrivate?: unknown }).postPrivate;
    const sessionViewTokenStore = fakeSessionViewTokenStore();
    const ctx = buildContext({
      commandText: "/session",
      privateConversation: false,
      bot,
      services: { workspace: testWorkspace(workingDir), sessionViewTokenStore },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(sessionViewTokenStore.created).toHaveLength(0);
    expect(ctx.responder.responses[0]).toContain("私訊");
  });

  test("reports a conversation without a session", async () => {
    const sessionViewTokenStore = fakeSessionViewTokenStore();
    const ctx = buildContext({
      commandText: "/session",
      privateConversation: true,
      services: { workspace: testWorkspace(workingDir), sessionViewTokenStore },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(sessionViewTokenStore.created).toHaveLength(0);
    expect(ctx.responder.responses[0]).toContain("還沒有可查看的 session");
  });

  test("creates a token and replies with the portal URL in private conversations", async () => {
    const conversationId = "C123";
    const conversationDir = join(
      workingDir,
      officeKey(createOfficeAddress("slack", conversationId)),
    );
    mkdirSync(conversationDir, { recursive: true });
    await (
      await SessionStore.open(
        testWorkspace(workingDir).office(createOfficeAddress("slack", conversationId)),
        conversationId,
      )
    ).close();

    const sessionViewTokenStore = fakeSessionViewTokenStore();
    const ctx = buildContext({
      commandText: "/session",
      privateConversation: true,
      services: { workspace: testWorkspace(workingDir), sessionViewTokenStore },
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(sessionViewTokenStore.created).toEqual([{ sessionKey: conversationId }]);
    expect(ctx.responder.responses[0]).toContain("https://portal.example/session?token=tok-sv");
  });
});

describe("NewCommandHandler", () => {
  const handler = new NewCommandHandler();

  test("declines unrelated commands and bare forms", async () => {
    const ctx = buildContext({ commandText: "hello" });
    expect(await handler.tryHandle(ctx)).toBe(false);

    const bareCtx = buildContext({ commandText: "new", privateConversation: true });
    expect(await handler.tryHandle(bareCtx)).toBe(false);
  });

  test("rejects shared conversations", async () => {
    const ctx = buildContext({
      commandText: "/new",
      privateConversation: false,
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(ctx.responder.responses[0]).toContain("只能在與機器人的私訊");
    expect(ctx.services.runtime?.handleNewCommand).not.toHaveBeenCalled();
  });

  test("resets the active private session", async () => {
    const ctx = buildContext({
      commandText: "/new",
      privateConversation: true,
      conversationId: "D123",
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(ctx.services.runtime?.handleNewCommand).toHaveBeenCalledWith({
      bot: ctx.bot,
      message: expect.objectContaining({ sessionKey: "D123", userId: "U123" }),
    });
  });
});

describe("DesktopCommandHandler", () => {
  const handler = new DesktopCommandHandler();

  function desktopServices(
    desktopExec: (args: string[]) => Promise<{ stdout: string }>,
    running = true,
  ) {
    const provisioner = new DockerContainerManager("ghcr.io/example/sandbox:1", {
      engine: "docker",
    });
    const provision = vi
      .spyOn(provisioner, "provision")
      .mockImplementation(async (key: string) => DockerContainerManager.containerName(key));
    const created: { platformUserId: string; office: string }[] = [];
    const desktopExecFile = vi.fn(async (_file: string, args: string[]) => desktopExec(args));
    const workspace = testWorkspace(mkdtempSync(join(tmpdir(), "desktop-cmd-")));
    return {
      provision,
      created,
      desktopExecFile,
      services: {
        workspace,
        provisioner,
        openDesktop: createDesktopOpener({
          vaultManager: fakeVaultManager(),
          provisioner,
          workspace,
          desktop: new OfficeDesktop(
            { engine: "docker", retain: () => () => {}, isRunning: () => running },
            { execFile: desktopExecFile },
          ),
        }),
        desktopTokenStore: {
          create(options: { platformUserId: string; office: { key: string } }) {
            created.push({ platformUserId: options.platformUserId, office: options.office.key });
            return { token: "tok-desktop" };
          },
        },
      },
    };
  }

  test("declines unrelated commands", async () => {
    expect(await handler.tryHandle(buildContext({ commandText: "/session" }))).toBe(false);
  });

  test("readies the office sandbox, starts its desktop, and sends a private link", async () => {
    const { services, provision, created, desktopExecFile } = desktopServices(async () => ({
      stdout: "",
    }));
    const ctx = buildContext({
      commandText: "/pi-desktop",
      conversationId: "D123",
      privateConversation: true,
      services,
    });

    expect(await handler.tryHandle(ctx)).toBe(true);

    const key = officeKey(createOfficeAddress("slack", "D123"));
    expect(provision).toHaveBeenCalledWith(
      key,
      expect.objectContaining({ conversationId: "D123" }),
    );
    expect(desktopExecFile).toHaveBeenCalledWith("docker", [
      "exec",
      DockerContainerManager.containerName(key),
      "mikan-desktop",
      "start",
    ]);
    expect(created).toEqual([{ platformUserId: "U123", office: key }]);
    expect(ctx.responder.responses.join("\n")).toContain(
      "https://portal.example/desktop?token=tok-desktop",
    );
  });

  test("a sandbox still running an image without the desktop gets an explanation, not a link", async () => {
    const { services, created } = desktopServices(async () => {
      throw Object.assign(new Error("exec failed"), {
        stderr: 'exec: "mikan-desktop": executable file not found in $PATH',
      });
    });
    const ctx = buildContext({ commandText: "/pi-desktop", privateConversation: true, services });

    expect(await handler.tryHandle(ctx)).toBe(true);

    expect(created).toEqual([]);
    expect(ctx.responder.responses.join("\n")).toMatch(/older sandbox image/);
  });

  test("a shared conversation without private replies never gets a link", async () => {
    const { services, created, provision } = desktopServices(async () => ({ stdout: "" }));
    const ctx = buildContext({
      commandText: "/desktop",
      platform: "telegram",
      privateConversation: false,
      services,
    });

    expect(await handler.tryHandle(ctx)).toBe(true);

    expect(created).toEqual([]);
    expect(provision).not.toHaveBeenCalled();
    expect(ctx.responder.responses.join("\n")).toMatch(/direct message/);
  });

  test("a sandbox that is not running is reported as such, not as an old image", async () => {
    const { services } = desktopServices(async () => ({ stdout: "" }), false);
    const ctx = buildContext({ commandText: "/pi-desktop", privateConversation: true, services });

    expect(await handler.tryHandle(ctx)).toBe(true);

    expect(ctx.responder.responses.join("\n")).toMatch(/could not start/);
  });

  test("a server without a desktop opener says the desktop is not configured", async () => {
    const ctx = buildContext({ commandText: "/pi-desktop", privateConversation: true });

    expect(await handler.tryHandle(ctx)).toBe(true);

    expect(ctx.responder.responses.join("\n")).toMatch(/not configured on the server/);
  });
});
