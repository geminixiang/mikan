import { runInNewContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import { adminViewFunctionsScript } from "../adapters/web/admin/client-assets.js";

function page() {
  const nodes = new Map<
    string,
    {
      style: Record<string, string>;
      innerHTML: string;
      textContent: string;
      className: string;
      src: string;
      removeAttribute: ReturnType<typeof vi.fn>;
      addEventListener: ReturnType<typeof vi.fn>;
    }
  >();
  const get = (id: string) => {
    if (!nodes.has(id))
      nodes.set(id, {
        style: {},
        innerHTML: "",
        textContent: "",
        className: "",
        src: "",
        removeAttribute: vi.fn(),
        addEventListener: vi.fn(),
      });
    return nodes.get(id)!;
  };
  const fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ url: "https://example.com/?a=1&b=2", vaultId: "<vault>", events: [] }),
  });
  const windowOpen = vi.fn();
  const context = {
    defaultConversationKey: "slack:C1",
    adminToken: "secret",
    document: { getElementById: get, addEventListener: vi.fn(), querySelectorAll: () => [] },
    fetch,
    window: { open: windowOpen },
  };
  runInNewContext(adminViewFunctionsScript, context);
  return {
    get,
    fetch,
    windowOpen,
    run: (code: string) => runInNewContext(code, context),
  };
}

describe("admin embedded UI shared flows", () => {
  test("renders office settings, never installation defaults", () => {
    const html = page().run(
      "renderSettings({thinkingLevel:'high',slack:{replyMode:'thread'},globalProvider:'operator-only'})",
    );
    expect(html).toContain('<option value="high" selected>high</option>');
    expect(html).toContain('<option value="thread" selected>thread</option>');
    expect(html).not.toContain("operator-only");
  });
  test("visibility card offers the hide switch only to public Slack channels", () => {
    const p = page();
    const render = (fields: string) =>
      p.run(
        `renderSettings({ thinkingLevel: 'high', slack: { replyMode: 'thread' }, autoReplyRules: [], ${fields} })`,
      ) as string;

    const publicChannel = render(
      "officeVisibility: 'public', officeVisibilitySource: 'platform', officeVisibilityOverride: undefined",
    );
    expect(publicChannel).toContain('<input type="checkbox" id="m-visibility">');
    expect(publicChannel).toContain("<strong>Shared</strong>");
    expect(publicChannel).toContain("saveVisibility(this)");

    const dm = render(
      "officeVisibility: 'private', officeVisibilitySource: 'platform', officeVisibilityOverride: undefined",
    );
    expect(dm).not.toContain('id="m-visibility"');
    expect(dm).toContain(
      "a DM, a private channel, or a conversation on a platform other than Slack",
    );
    expect(dm).not.toContain("saveVisibility(this)");

    const unknown = render(
      "officeVisibility: 'private', officeVisibilitySource: 'unknown', officeVisibilityOverride: undefined",
    );
    expect(unknown).not.toContain('id="m-visibility"');
    expect(unknown).toContain("treated as hidden");
  });

  test("saveVisibility maps the hide switch onto the visibility setting", async () => {
    const p = page();
    (p.get("m-visibility") as { checked?: boolean }).checked = true;
    await p.run("saveVisibility(document.getElementById('button'))");
    expect(p.fetch.mock.calls[0]?.[0]).toBe("/admin/api/conversations/visibility");
    const body = JSON.parse(p.fetch.mock.calls[0]?.[1]?.body as string);
    expect(body.visibility).toBe("private");
  });

  test("settings load only the token conversation, without installation discovery", async () => {
    const p = page();
    await p.run("loadSettings()");
    expect(p.fetch.mock.calls.map((call) => call[0])).toEqual([
      "/admin/api/conversation-state?conversationId=C1&platform=slack&token=secret",
    ]);
    for (const name of [
      "loadMcpServers",
      "loadGlobalSettings",
      "loadAllConversations",
      "setActiveConversation",
    ])
      expect(p.run("typeof " + name)).toBe("undefined");
  });
  test.each([
    ["openLogin", "vault", "login"],
    ["openSessionView", "session", "session"],
  ])(
    "%s retains route, new-tab open, escaping and silent reset",
    async (action, resultId, kind) => {
      const p = page();
      await p.run(`${action}()`);
      expect(p.fetch.mock.calls[0]?.[0]).toBe(`/admin/api/conversations/${kind}-link`);
      const result = p.get(`${resultId}-link-result`);
      expect(result.innerHTML).toContain("a=1&amp;b=2");
      expect(result.innerHTML.includes("&lt;vault&gt;")).toBe(kind === "login");
      expect(p.windowOpen).toHaveBeenCalledWith(
        "https://example.com/?a=1&b=2",
        "_blank",
        "noopener",
      );
      await p.run(`${action}(true)`);
      expect(result.style.display).toBe("none");
    },
  );

  test.each(["loadConversationEvents"])(
    "%s retains scope and delete permissions",
    async (action) => {
      const p = page();
      p.fetch.mockResolvedValue({
        ok: true,
        json: async () => ({ events: [{ name: "test", text: "<event>" }] }),
      });
      await p.run(`${action}()`);
      const conversation = action === "loadConversationEvents";
      expect(String(p.fetch.mock.calls[0]?.[0]).includes("conversationId=C1")).toBe(conversation);
      const html = p.get(conversation ? "events-content" : "global-events-content").innerHTML;
      expect(html).toContain("&lt;event&gt;");
      expect(html.includes('data-admin-action="delete-event"')).toBe(conversation);
    },
  );

  test("conversation settings retain scope, token and success callback", async () => {
    const p = page();
    await p.run(
      "saveConversationSetting(document.getElementById('button'), document.getElementById('result'), 'visibility', { visibility: 'private' }, 'Save visibility', () => { document.getElementById('callback').textContent = 'called'; })",
    );
    expect(p.fetch.mock.calls[0]?.[0]).toBe("/admin/api/conversations/visibility");
    expect(JSON.parse(p.fetch.mock.calls[0]?.[1].body)).toEqual({
      token: "secret",
      platform: "slack",
      conversationId: "C1",
      visibility: "private",
    });
    expect(p.get("result").textContent).toBe("Saved ✓");
    expect(p.get("callback").textContent).toBe("called");
    expect(p.get("button").textContent).toBe("Save visibility");
  });

  test("setting failure restores button and exposes error without a success callback", async () => {
    const p = page();
    p.fetch.mockRejectedValue(new Error("denied"));
    await p.run(
      "saveSetting(document.getElementById('button'), document.getElementById('result'), 'settings/slack', { replyMode: 'thread' }, 'Save Slack', () => { throw new Error('unexpected callback'); })",
    );
    expect(p.get("result").textContent).toBe("denied");
    expect(p.get("result").className).toBe("inline-result err");
    expect(p.get("button").textContent).toBe("Save Slack");
  });
});
