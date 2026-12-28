import { once } from "node:events";
import { runInNewContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import { adminViewFunctionsScript } from "../adapters/web/admin/client-assets.js";
import { InMemoryAdminTokenStore } from "../adapters/web/admin/portal.js";
import { closeWebServer, startWebServer } from "../adapters/web/server.js";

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
  test("Vault guides the owner to DM without providing portal enrollment", async () => {
    const adminTokenStore = new InMemoryAdminTokenStore(() => "test-link");
    const { token, platform, conversationId } = adminTokenStore.create({
      platform: "slack",
      platformUserId: "U1",
      conversationId: "D1",
    });
    const unused = () => {
      throw new Error("Unexpected office access");
    };
    const server = startWebServer({
      host: "127.0.0.1",
      port: 0,
      adminOptions: {
        adminTokenStore,
        describeSkills: unused,
        readOffice: unused,
        withAdminOffice: unused,
        mutateSkill: unused,
        officeSettings: { skill: unused, model: unused, replyMode: unused },
      },
    });
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback address");
      const origin = `http://127.0.0.1:${address.port}`;
      const response = await fetch(`${origin}/admin?token=${encodeURIComponent(token)}`);
      expect(response.status).toBe(200);
      const html = await response.text();
      const pane = html.match(/<section\b[^>]*id="pane-vault"[^>]*>[\s\S]*?<\/section>/)?.[0];
      expect(pane).toContain("If personal sign-in is supported for your service and chat platform");
      expect(pane).toContain("your own direct message with mikan");
      expect(pane).toContain("On Slack, send <code>/pi-login &lt;service&gt;</code>");
      expect(pane).toContain(
        "on other supported chat platforms, send <code>/login &lt;service&gt;</code>",
      );
      expect(pane).toContain("Never paste credentials into chat.");
      expect(pane).not.toMatch(/<(?:a|button|form|input|textarea|select)\b/i);
      expect(html).not.toMatch(/openLogin|login-link|vault-link-result/);

      const retiredRoute = await fetch(`${origin}/admin/api/conversations/login-link`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, platform, conversationId }),
      });
      expect(retiredRoute.status).toBe(404);
      expect(await retiredRoute.json()).toEqual({ error: "Not found" });
    } finally {
      await closeWebServer(server, 100);
    }
  });

  test("openSessionView retains route, new-tab open, escaping and silent reset", async () => {
    const p = page();
    await p.run("openSessionView()");
    expect(p.fetch.mock.calls[0]?.[0]).toBe("/admin/api/conversations/session-link");
    const result = p.get("session-link-result");
    expect(result.innerHTML).toContain("a=1&amp;b=2");
    expect(result.innerHTML).not.toContain("&lt;vault&gt;");
    expect(p.windowOpen).toHaveBeenCalledWith("https://example.com/?a=1&b=2", "_blank", "noopener");
    await p.run("openSessionView(true)");
    expect(result.style.display).toBe("none");
  });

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
