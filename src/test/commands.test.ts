import { boundCommandSettings } from "../office/command-settings.js";
import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { MessagingBot, ConversationResponder } from "../runtime/types.js";
import type { Person } from "../identity/types.js";
import { identityFixture } from "./identity-fixture.js";
import { createWorkspace } from "./workspace-fixture.js";

const people = identityFixture();
import { MikanModels } from "../harness/models.js";
import { AdminCommandHandler } from "../adapters/commands/admin.js";
import { AutoReplyCommandHandler } from "../adapters/commands/auto-reply.js";
import { conversationSettingsPath, slackConversationAutoReplyMode } from "../settings/index.js";
import { dispatchCommand } from "../adapters/commands/registry.js";
import { COMMAND_MANIFEST } from "../adapters/commands/manifest.js";
import { LoginCommandHandler } from "../adapters/commands/login.js";
import { ModelCommandHandler } from "../adapters/commands/model.js";
import { NewCommandHandler } from "../adapters/commands/new.js";
import { SessionViewCommandHandler } from "../adapters/commands/session-view.js";
import { DesktopCommandHandler } from "../adapters/commands/desktop.js";
import { OfficeDesktop } from "../sandbox/desktop.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { createOfficeAddress, officeKey } from "../office/index.js";
import type {
  CommandContext,
  CommandHandler,
  CommandServices,
} from "../adapters/commands/types.js";
import { SessionStore } from "../sessions/session-store.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";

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

function testWorkspace(root: string) {
  return createWorkspace({ root, stateDir: join(root, "state") });
}

interface BuildContextArgs {
  commandText: string;
  privateConversation?: boolean;
  directConversation?: boolean;
  verifiedMessage?: boolean;
  owner?: Person;
  conversationId?: string;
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
      handleCompactCommand: vi.fn().mockResolvedValue({ compacted: false }),
      refreshConversation: vi.fn().mockReturnValue(true),
    },
    sessionViewTokenStore: fakeSessionViewTokenStore(),
    adminTokenStore: { create: () => ({ token: "tok-admin" }) },
    portalBaseUrl: "https://portal.example",
    ...args.services,
  };
  const address = createOfficeAddress(args.platform ?? "slack", args.conversationId ?? "C123");
  const [command, ...tokens] = args.commandText.trim().split(/\s+/);
  services.settings = boundCommandSettings(
    services.workspace.office(address),
    {
      family: command?.includes("model") ? "model" : "autoreply",
      args: tokens,
      registered: () => true,
      refresh: () => services.runtime?.refreshConversation(address) ?? false,
    },
    () => {},
  );
  return {
    bot: args.bot ?? fakeMessagingBot(),
    responder,
    platform: args.platform ?? "slack",
    address: createOfficeAddress(args.platform ?? "slack", args.conversationId ?? "C123"),
    platformUserId: "U123",
    conversationId: args.conversationId ?? "C123",
    sessionKey: args.conversationId ?? "C123",
    commandText: args.commandText,
    privateConversation: args.privateConversation ?? false,
    directConversation: args.directConversation ?? args.privateConversation ?? false,
    verifiedMessage: args.verifiedMessage ?? true,
    owner:
      "owner" in args
        ? args.owner
        : (args.directConversation ?? args.privateConversation)
          ? people.person(args.platform ?? "slack", "U123")
          : undefined,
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

  test("the command grant rejects another registered selection and cannot apply twice", () => {
    const dir = mkdtempSync(join(tmpdir(), "mikan-model-grant-"));
    try {
      const workspace = testWorkspace(dir),
        office = workspace.office(createOfficeAddress("slack", "C123"));
      const refresh = vi.fn(() => true);
      const grant = boundCommandSettings(
        office,
        { family: "model", args: ["acme/selected"], registered: () => true, refresh },
        () => {},
      );
      expect(() => grant.applyModel("acme", "other")).toThrow("admitted model");
      expect(refresh).not.toHaveBeenCalled();
      expect(grant.applyModel("acme", "selected")).toBe(true);
      expect(() => grant.applyModel("acme", "selected")).toThrow("already applied");
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
  test("an unbound handler context cannot select an office by supplying a workspace and address", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mikan-settings-scope-"));
    try {
      const workspace = testWorkspace(dir);
      const ctx = buildContext({ commandText: "/pi-auto-reply on", services: { workspace } });
      Reflect.deleteProperty(ctx.services, "settings");
      await new AutoReplyCommandHandler().tryHandle(ctx);
      expect(slackConversationAutoReplyMode(workspace.office(ctx.address))).toBe("off");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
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
      verifiedMessage: false,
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

describe("LoginCommandHandler on the ordinary path", () => {
  const handler = new LoginCommandHandler();
  const UNAVAILABLE = "Personal accounts are unavailable on this installation right now.";

  test("declines unrelated commands", async () => {
    expect(await handler.tryHandle(buildContext({ commandText: "hello" }))).toBe(false);
  });

  test.each([
    [
      "a link or button",
      { verifiedMessage: false, owner: undefined },
      "only works when you send it in the chat app",
    ],
    ["a channel", { directConversation: false }, "私訊"],
  ])("refuses a login from %s and offers no link", async (_case, overrides, reply) => {
    const ctx = buildContext({
      commandText: "/login openai",
      privateConversation: true,
      ...overrides,
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(ctx.responder.responses.join("\n")).toContain(reply);
    expect(ctx.responder.responses.join("\n")).not.toMatch(/https?:/);
  });

  test.each(["/login", "/login openai", "/pi-login forget github"])(
    "%j reaching the ordinary path is unavailable: enrollment runs only in C1's live intake",
    async (commandText) => {
      const ctx = buildContext({ commandText, privateConversation: true, conversationId: "D123" });

      expect(await handler.tryHandle(ctx)).toBe(true);
      expect(ctx.responder.responses.join("\n")).toContain(UNAVAILABLE);
      expect(ctx.responder.responses.join("\n")).not.toMatch(/https?:/);
    },
  );

  test("a legacy forget leaves stored legacy files untouched", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "mikan-login-forget-"));
    try {
      const env = join(stateDir, "vaults", "slack-d123", "env");
      mkdirSync(join(stateDir, "vaults", "slack-d123"), { recursive: true });
      writeFileSync(env, "GH_TOKEN=legacy\n");
      const ctx = buildContext({
        commandText: "/pi-login forget github",
        privateConversation: true,
        conversationId: "D123",
      });

      await handler.tryHandle(ctx);

      expect(readFileSync(env, "utf8")).toBe("GH_TOKEN=legacy\n");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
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
    expect(ctx.responder.responses[0]).toContain("verified conversation occurrence");
  });

  test("rejects unadmitted private session resets", async () => {
    const ctx = buildContext({
      commandText: "/new",
      privateConversation: true,
      conversationId: "D123",
    });

    expect(await handler.tryHandle(ctx)).toBe(true);
    expect(ctx.responder.responses[0]).toContain("verified conversation occurrence");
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
    const created: string[] = [];
    const desktopExecFile = vi.fn(async (_file: string, args: string[]) => desktopExec(args));
    const workspace = testWorkspace(mkdtempSync(join(tmpdir(), "desktop-cmd-")));
    const resolver = new ActorExecutionResolver(provisioner);
    const desktop = new OfficeDesktop(
      { engine: "docker", retain: () => () => {}, isRunning: () => running },
      { execFile: desktopExecFile },
    );
    return {
      provision,
      created,
      desktopExecFile,
      services: {
        workspace,
        start: async (target: Parameters<typeof resolver.prepare>[0]) => {
          const key = await resolver.prepare(target);
          const status = await desktop.start(key);
          if (status !== "ready") return status;
          created.push(key);
          return { token: "tok-desktop" };
        },
      },
    };
  }

  test("declines unrelated commands", async () => {
    expect(await handler.tryHandle(buildContext({ commandText: "/session" }))).toBe(false);
  });

  test("desktop command can call only its prebound launch, without selectors", async () => {
    const d = desktopServices(async () => ({ stdout: "" }));
    const openDesktop = vi.fn(async () => ({ token: "from-admitted-launch" }));
    const ctx = buildContext({
      commandText: "/pi-desktop",
      privateConversation: true,
      services: { ...d.services, openDesktop },
    });
    await handler.tryHandle(ctx);
    expect(openDesktop.mock.calls).toEqual([[]]);
    expect(ctx.responder.responses.join("\n")).toContain("/desktop?token=from-admitted-launch");
    expect(d.created).toEqual([]);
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

    expect(
      await withAdmittedProjection(services.workspace, ctx.address, (projection) =>
        handler.tryHandle({
          ...ctx,
          services: {
            ...ctx.services,
            openDesktop: () => services.start({ address: ctx.address, projection }),
          },
        }),
      ),
    ).toBe(true);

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
    expect(created).toEqual([key]);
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

    expect(
      await withAdmittedProjection(services.workspace, ctx.address, (projection) =>
        handler.tryHandle({
          ...ctx,
          services: {
            ...ctx.services,
            openDesktop: () => services.start({ address: ctx.address, projection }),
          },
        }),
      ),
    ).toBe(true);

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

    expect(
      await withAdmittedProjection(services.workspace, ctx.address, (projection) =>
        handler.tryHandle({
          ...ctx,
          services: {
            ...ctx.services,
            openDesktop: () => services.start({ address: ctx.address, projection }),
          },
        }),
      ),
    ).toBe(true);

    expect(ctx.responder.responses.join("\n")).toMatch(/could not start/);
  });

  test("a server without a desktop opener says the desktop is not configured", async () => {
    const ctx = buildContext({ commandText: "/pi-desktop", privateConversation: true });

    expect(await handler.tryHandle(ctx)).toBe(true);

    expect(ctx.responder.responses.join("\n")).toMatch(/not configured on the server/);
  });
});
