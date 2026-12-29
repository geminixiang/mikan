import * as log from "../log.js";
import { publicTo } from "./public-fixture.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Collection, type Guild } from "discord.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Workspace } from "../office/types.js";
import { DiscordMessagingBot } from "../adapters/discord/bot.js";
import type { DiscordClient } from "../adapters/discord/types.js";
import { GithubMessagingBot } from "../adapters/github/bot.js";
import type { GithubApi } from "../adapters/github/types.js";
import { SlackMessagingBot } from "../adapters/slack/bot.js";
import type { SlackSocketConnection } from "../adapters/slack/types.js";
import { TelegramMessagingBot } from "../adapters/telegram/bot.js";
import type { TelegramClient } from "../adapters/telegram/types.js";
import { MessagingEventQueue, MessagingIntakeTracker } from "../adapters/shared.js";
import type { MessagingEventHandler } from "../runtime/types.js";
import { createWorkspace, slackReceiptJournal } from "./workspace-fixture.js";

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const unexpectedCall = async (): Promise<never> => {
  throw new Error("unexpected platform client call");
};

function fakeHandler(): MessagingEventHandler {
  return {
    isRunning: () => false,
    getRunningSessions: () => [],
    handleEvent: vi.fn(async () => {}),
    handleStop: vi.fn(async () => {}),
    forceStop: vi.fn(),
  };
}

function fakeSlackSocket(
  disconnect: SlackSocketConnection["disconnect"] = async () => {},
): SlackSocketConnection {
  return { on: () => undefined, start: async () => {}, disconnect };
}

function fakeDiscordClient(destroy: DiscordClient["destroy"] = async () => {}): DiscordClient {
  return {
    channels: { fetch: unexpectedCall },
    users: { fetch: unexpectedCall },
    guilds: { cache: new Collection<string, Guild>() },
    once: () => undefined,
    on: () => undefined,
    login: unexpectedCall,
    destroy,
  };
}

function fakeTelegramClient(stop: TelegramClient["stop"] = async () => {}): TelegramClient {
  return {
    api: {
      getMe: unexpectedCall,
      setMyCommands: unexpectedCall,
      setMessageReaction: unexpectedCall,
      editMessageText: unexpectedCall,
      editMessageReplyMarkup: unexpectedCall,
      answerCallbackQuery: unexpectedCall,
      sendRichMessage: unexpectedCall,
      sendMessage: unexpectedCall,
      deleteMessage: unexpectedCall,
      sendChatAction: unexpectedCall,
      sendDocument: unexpectedCall,
      getFile: unexpectedCall,
    },
    catch: () => {},
    start: async () => {},
    stop,
    command: () => undefined,
    on: () => undefined,
  };
}

function fakeGithubApi(overrides: Partial<GithubApi> = {}): GithubApi {
  return {
    getAuthenticatedUser: unexpectedCall,
    getRepository: unexpectedCall,
    getCollaboratorPermission: unexpectedCall,
    createPullRequest: unexpectedCall,
    getPullRequest: unexpectedCall,
    listPullRequestFiles: unexpectedCall,
    listPullRequestReviews: unexpectedCall,
    listIssueComments: unexpectedCall,
    listIssues: unexpectedCall,
    findOpenPullRequestByBranch: unexpectedCall,
    getCombinedStatus: unexpectedCall,
    listWorkflowRuns: unexpectedCall,
    listWorkflowJobs: unexpectedCall,
    getJobLog: unexpectedCall,
    listPullReviewComments: unexpectedCall,
    getIssue: unexpectedCall,
    addIssueLabels: unexpectedCall,
    removeIssueLabel: unexpectedCall,
    addIssueAssignees: unexpectedCall,
    removeIssueAssignees: unexpectedCall,
    updateIssueState: unexpectedCall,
    createIssueComment: unexpectedCall,
    updateIssueComment: unexpectedCall,
    deleteIssueComment: unexpectedCall,
    createCommentReaction: unexpectedCall,
    replyToReviewComment: unexpectedCall,
    createReviewCommentReaction: unexpectedCall,
    createIssueReaction: unexpectedCall,
    ...overrides,
  };
}

let root: string;
let workspace: Workspace;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mikan-platform-stop-"));
  workspace = createWorkspace({ root, stateDir: join(root, "state") });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function slackBot(socket: SlackSocketConnection = fakeSlackSocket()): SlackMessagingBot {
  return new SlackMessagingBot(fakeHandler(), {
    connectPublic: publicTo(fakeHandler()),
    appToken: "xapp-test",
    botToken: "xoxb-test",
    receiptJournal: slackReceiptJournal(workspace.stateDir),
    socket,
  });
}

function discordBot(client: DiscordClient = fakeDiscordClient()): DiscordMessagingBot {
  return new DiscordMessagingBot(fakeHandler(), {
    connectPublic: publicTo(fakeHandler()),
    token: "discord-test",
    client,
  });
}

function telegramBot(client: TelegramClient = fakeTelegramClient()): TelegramMessagingBot {
  return new TelegramMessagingBot(fakeHandler(), {
    connectPublic: publicTo(fakeHandler()),
    token: "telegram-test",
    client,
  });
}

function githubBot(client: GithubApi = fakeGithubApi()): GithubMessagingBot {
  return new GithubMessagingBot(
    fakeHandler(),
    {
      connectPublic: publicTo(fakeHandler()),
      token: "agent-token",
      policy: {
        repos: ["octo/widgets"],
        publicRepos: false,
        users: null,
        minPermission: "write",
        triggers: new Set(),
        capabilities: new Set(),
      },
    },
    client,
  );
}

test.each([slackBot, discordBot, telegramBot, githubBot])(
  "%s does not hand a raw chat writer to consumers",
  (create) => {
    expect(create()).not.toHaveProperty("logToFile");
  },
);

describe("MessagingIntakeTracker.close", () => {
  test("logs only the fixed reason and keeps accepting after intake failures", async ({
    onTestFinished,
  }) => {
    const warning = vi.spyOn(log, "logWarning").mockImplementation(() => {});
    onTestFinished(() => warning.mockRestore());
    const intake = new MessagingIntakeTracker("Slack");
    const fail = () => {
      throw new Error("synthetic-private-detail");
    };
    await intake.run(fail);
    await intake.run(async () => fail());
    const next = vi.fn();
    await intake.run(next);
    await intake.close();
    expect(next).toHaveBeenCalledOnce();
    expect(warning.mock.calls).toEqual([["Slack intake failed"], ["Slack intake failed"]]);
  });
  test("rejects new callbacks and waits for active intake", async () => {
    const gate = createDeferred();
    const calls: string[] = [];
    const intake = new MessagingIntakeTracker("Telegram");
    const active = intake.run(async () => {
      calls.push("active");
      await gate.promise;
    });

    const closing = intake.close();
    await intake.run(() => {
      calls.push("late");
    });
    await Promise.resolve();
    expect(calls).toEqual(["active"]);

    gate.resolve();
    await Promise.all([active, closing]);
  });
});

describe("MessagingEventQueue.close", () => {
  test("rejects new work and waits for accepted work to drain", async () => {
    const gate = createDeferred();
    const calls: string[] = [];
    const queue = new MessagingEventQueue("test");
    queue.enqueue(async () => {
      calls.push("first");
      await gate.promise;
    });
    queue.enqueue(async () => {
      calls.push("second");
    });

    const closing = queue.close();
    queue.enqueue(async () => {
      calls.push("late");
    });
    await Promise.resolve();
    expect(calls).toEqual(["first"]);

    gate.resolve();
    await closing;
    expect(calls).toEqual(["first", "second"]);
  });
});

describe("platform stop intake", () => {
  test("disconnects Slack Socket Mode", async () => {
    const disconnect = vi.fn(async () => {});
    const bot = slackBot(fakeSlackSocket(disconnect));

    await bot.stop();

    expect(disconnect).toHaveBeenCalledOnce();
  });

  test("waits for the Discord client to finish disconnecting", async () => {
    const disconnected = vi.fn();
    const bot = discordBot(
      fakeDiscordClient(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        disconnected();
      }),
    );

    await bot.stop();

    expect(disconnected).toHaveBeenCalledOnce();
  });

  test("stops Telegram polling", async () => {
    const stop = vi.fn(async () => {});
    const bot = telegramBot(fakeTelegramClient(stop));

    await bot.stop();

    expect(stop).toHaveBeenCalledOnce();
  });
});

describe("each adapter tells direct conversations from shared ones by its own IDs", () => {
  test("Slack: a D-prefixed conversation is direct", () => {
    expect(slackBot().conversationKindOf("D123")).toBe("direct");
    expect(slackBot().conversationKindOf("C123")).toBe("shared");
  });

  test("Telegram: a negative chat ID is shared", () => {
    expect(telegramBot().conversationKindOf("-100123")).toBe("shared");
    expect(telegramBot().conversationKindOf("123")).toBe("direct");
  });

  test("Discord: a synthetic DM ID is direct", () => {
    expect(discordBot().conversationKindOf("DM123")).toBe("direct");
    expect(discordBot().conversationKindOf("123")).toBe("shared");
  });

  test("GitHub: every conversation is shared", () => {
    expect(githubBot().conversationKindOf()).toBe("shared");
  });
});
