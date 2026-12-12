import { issueTestLink } from "./fixtures/host-links.js";
import { bindInspectSession } from "../runtime/session-inspection.js";
import { createOfficeAddress } from "../office/index.js";
import type { Office, Workspace } from "../office/types.js";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { SessionStore } from "../sessions/session-store.js";
import {
  handleSessionViewRequest,
  InMemorySessionViewTokenStore,
  parseUserBody,
} from "../adapters/web/session-view/portal.js";
import { commandForms, matchCommand } from "../adapters/commands/manifest.js";
import { loadSessionViewModel } from "../adapters/web/session-view/portal.js";
import { createWorkspace } from "./workspace-fixture.js";

let workspaceDir: string;
let workspace: Workspace;
let office: Office;
let conversationDir: string;
let nextTimestamp = 1;

beforeEach(() => {
  nextTimestamp = 1;
  workspaceDir = join(
    tmpdir(),
    `session-view-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  workspace = createWorkspace({ root: workspaceDir, stateDir: join(workspaceDir, "state") });
  office = workspace.office(createOfficeAddress("slack", "D123"));
  conversationDir = office.dir;
  mkdirSync(conversationDir, { recursive: true });
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

function makeUserMessage(text: string): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: nextTimestamp++,
  };
}

function makeAssistantMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: nextTimestamp++,
  };
}

describe("session view command grammar", () => {
  const SESSION_VIEW_COMMANDS = commandForms("session");

  test("recognizes supported commands", () => {
    expect(matchCommand("session", SESSION_VIEW_COMMANDS)?.command).toBe("session");
    expect(matchCommand("/session", SESSION_VIEW_COMMANDS)?.command).toBe("/session");
    expect(matchCommand("/pi-session now", SESSION_VIEW_COMMANDS)?.command).toBe("/pi-session");
  });

  test("ignores unrelated text", () => {
    expect(matchCommand("hello there", SESSION_VIEW_COMMANDS)).toBeNull();
  });
});

async function requestSessionPage(
  tokenStore: InMemorySessionViewTokenStore,
  token: string,
  sessionKey: string,
  inspectPage?: (html: string) => void,
): Promise<number> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    await handleSessionViewRequest(req, res, url, tokenStore);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test server address");
    const params = new URLSearchParams({ token, session: sessionKey });
    const response = await fetch(`http://127.0.0.1:${address.port}/session?${params}`);
    if (inspectPage) inspectPage(await response.text());
    return response.status;
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

function viewToken(tokenStore: InMemorySessionViewTokenStore, sessionKey = "D123") {
  return tokenStore.create({
    platform: "slack",
    platformUserId: "U1",
    conversationId: "D123",
    sessionKey,
    office,
  });
}

describe("session view selection", () => {
  test("can select the active session without claiming its writer lease", async () => {
    const activeSession = await SessionStore.open(office, "D123");
    await activeSession.appendMessage(makeUserMessage("active"));
    const tokenStore = new InMemorySessionViewTokenStore(issueTestLink, (verify) =>
      bindInspectSession(SessionStore.connectVerifiedViewers(verify)),
    );
    const token = viewToken(tokenStore);

    try {
      expect(await requestSessionPage(tokenStore, token.token, "D123")).toBe(200);
    } finally {
      await activeSession.close();
    }
  });

  test("the initial page renders only lines authorized by the verified session token", async () => {
    const session = await SessionStore.open(office, "D123");
    await session.appendCustomEntry("internal", { note: "host-only-journal-marker" });
    await session.appendMessage(makeUserMessage("display this line"));
    await session.close();
    const store = new InMemorySessionViewTokenStore(issueTestLink, (verify) =>
      bindInspectSession(SessionStore.connectVerifiedViewers(verify)),
    );
    expect(
      await requestSessionPage(store, viewToken(store).token, "D123", (html) => {
        expect(html).toContain("display this line");
        expect(html.includes("host-only-journal-marker")).toBe(false);
      }),
    ).toBe(200);
  });
  test("a sibling session needs its own token even in the same office", async () => {
    await (await SessionStore.open(office, "D123")).close();
    await (await SessionStore.open(office, "D123:1000.0001")).close();
    const tokenStore = new InMemorySessionViewTokenStore(issueTestLink, (verify) =>
      bindInspectSession(SessionStore.connectVerifiedViewers(verify)),
    );
    const token = viewToken(tokenStore);

    const sibling = viewToken(tokenStore, "D123:1000.0001");
    expect(await requestSessionPage(tokenStore, token.token, "D123:1000.0001")).toBe(400);
    expect(await requestSessionPage(tokenStore, sibling.token, "D123")).toBe(400);
    expect(await requestSessionPage(tokenStore, sibling.token, "D123:1000.0001")).toBe(200);
    expect(tokenStore.peek(token.token)).not.toHaveProperty("office");
  });

  test("the verified link grants only bounded public transcript lines from its original instance", async () => {
    const session = await SessionStore.open(office, "D123"),
      sibling = await SessionStore.open(office, "D123:1000.0001");
    try {
      await sibling.appendMessage(makeUserMessage("foreign"));
      await session.appendCustomEntry("internal", { secret: "hidden" });
      await session.appendMessage(makeUserMessage("one"));
      await session.appendMessage({
        ...makeAssistantMessage(""),
        content: [
          { type: "thinking", thinking: "private" },
          { type: "text", text: "two" },
        ],
      });
      const store = new InMemorySessionViewTokenStore(issueTestLink, (verify) =>
          bindInspectSession(SessionStore.connectVerifiedViewers(verify)),
        ),
        token = viewToken(store);
      const { inspectSession } = store.peek(token.token)!;
      expect(await inspectSession({ offset: 1, limit: 1 })).toEqual([
        { kind: "assistant", text: "two" },
      ]);
      await expect(
        Reflect.apply(inspectSession, null, [
          { offset: 0, limit: 1, sessionKey: "D123:1000.0001" },
        ]),
      ).rejects.toThrow();
      await expect(
        Reflect.apply(inspectSession, null, [{ offset: 0, limit: 1 }, office]),
      ).rejects.toThrow();
      await session.reset();
      await session.appendMessage(makeUserMessage("replacement"));
      await expect(inspectSession({ offset: 0, limit: 10 })).rejects.toThrow();
      const fresh = viewToken(store);
      expect(await fresh.inspectSession({ offset: 0, limit: 10 })).toEqual([
        { kind: "user", text: "replacement" },
      ]);
      store.consume(fresh.token);
      await expect(fresh.inspectSession({ offset: 0, limit: 10 })).rejects.toThrow();
    } finally {
      await sibling.close();
      await session.close();
    }
  });
  test("reset revokes the old link even when the session key is reused", async () => {
    const session = await SessionStore.open(office, "D123");
    const tokens = new InMemorySessionViewTokenStore(issueTestLink, (verify) =>
      bindInspectSession(SessionStore.connectVerifiedViewers(verify)),
    );
    try {
      const old = viewToken(tokens);
      expect(await old.current()).toBe(true);
      await session.reset();
      for (const invalid of [old.token, "invalid-link-canary"]) {
        expect(
          await requestSessionPage(tokens, invalid, "D123", (html) => {
            expect(html).toContain("/pi-session");
            expect(html).not.toContain(invalid);
            expect(html).not.toContain("?token=");
          }),
        ).toBe(400);
      }
      const fresh = viewToken(tokens);
      expect(await requestSessionPage(tokens, fresh.token, "D123")).toBe(200);
    } finally {
      await session.close();
    }
  });
  test("rejects a session the office does not have", async () => {
    await (await SessionStore.open(office, "D123")).close();
    const tokenStore = new InMemorySessionViewTokenStore(issueTestLink, (verify) =>
      bindInspectSession(SessionStore.connectVerifiedViewers(verify)),
    );
    const token = viewToken(tokenStore);

    expect(await requestSessionPage(tokenStore, token.token, "C999:1000.0001")).toBe(400);
  });
});

describe("loadSessionViewModel", () => {
  test("maps session entries into a readable timeline", async () => {
    const sessionManager = await SessionStore.open(office, "D123");
    await sessionManager.appendMessage(makeUserMessage("請幫我看一下測試結果"));
    await sessionManager.appendMessage(makeAssistantMessage("好的，我正在查看。"));
    await sessionManager.close();

    const store = new InMemorySessionViewTokenStore(issueTestLink, (verify) =>
      bindInspectSession(SessionStore.connectVerifiedViewers(verify)),
    );
    const model = await loadSessionViewModel(viewToken(store));

    expect(model.title).toContain("Session");
    expect(model.items.map((item) => item.title)).toEqual(["User", "Assistant"]);
    expect(model.items[0]?.body).toContain("請幫我看一下測試結果");
    expect(model.items[1]?.body).toContain("好的，我正在查看");
    expect(model).not.toHaveProperty("threads");
  });

  test("preserves assistant content block order", async () => {
    const sessionManager = await SessionStore.open(office, "D123");
    await sessionManager.appendMessage({
      ...makeAssistantMessage(""),
      content: [
        { type: "text", text: "before" },
        { type: "toolCall", id: "call-1", name: "search", arguments: { q: "raw" } },
        { type: "text", text: "after" },
      ],
    });
    await sessionManager.close();

    const store = new InMemorySessionViewTokenStore(issueTestLink, (verify) =>
      bindInspectSession(SessionStore.connectVerifiedViewers(verify)),
    );
    const model = await loadSessionViewModel(viewToken(store));
    expect(model.items[0]?.body).toBe("before\nafter");
  });
});

describe("parseUserBody", () => {
  test("strips in-thread markers from timestamped user messages", () => {
    expect(
      parseUserBody(
        "[2026-04-29 00:11:10+08:00] [geminixiang] [in-thread:1777386320.800769]: hello from thread",
      ),
    ).toEqual({
      timestamp: "2026-04-29 00:11:10+08:00",
      username: "geminixiang",
      threadTs: "1777386320.800769",
      header: "[2026-04-29 00:11:10+08:00] [geminixiang] [in-thread:1777386320.800769]",
      content: "hello from thread",
    });
  });

  test("parses thread markers from non-timestamped user messages", () => {
    expect(parseUserBody("[alice] [in-thread:M1]: discord thread reply")).toEqual({
      timestamp: null,
      username: "alice",
      threadTs: "M1",
      header: "[alice] [in-thread:M1]",
      content: "discord thread reply",
    });
  });

  test("returns null threadTs for top-level user messages", () => {
    expect(parseUserBody("[alice]: top level")).toEqual({
      timestamp: null,
      username: "alice",
      threadTs: null,
      header: "[alice]",
      content: "top level",
    });
  });
});
