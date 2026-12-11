import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { InMemoryAdminTokenStore } from "../adapters/web/admin/portal.js";
import { startWebServer } from "../adapters/web/server.js";
import { InMemoryLinkTokenStore } from "../adapters/web/login/portal.js";
import { FileVaultManager } from "../vault/index.js";
import { createWorkspace } from "../office/index.js";
import { createGlobalSettingsFile } from "../settings/index.js";

function useDefaultSharedVault(stateDir: string, name: string): void {
  const path = join(stateDir, "settings.json");
  const settings = JSON.parse(readFileSync(path, "utf-8")) as { sandbox?: object };
  writeFileSync(
    path,
    JSON.stringify({ ...settings, sandbox: { ...settings.sandbox, defaultSharedVault: name } }),
  );
}

async function waitForListening(server: Server): Promise<void> {
  if (server.listening) return;
  await new Promise<void>((resolve) => server.once("listening", resolve));
}

function baseUrl(server: Server): string {
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Link server did not expose a TCP address");
  }
  return `http://127.0.0.1:${address.port}`;
}

function startTestWebServer(
  port: number,
  linkTokenStore: InMemoryLinkTokenStore,
  vaultManager: FileVaultManager,
  notify: Parameters<typeof startWebServer>[0]["notify"],
  sessionViewTokenStore?: Parameters<typeof startWebServer>[0]["sessionViewTokenStore"],
  sessionViewInteractive?: Parameters<typeof startWebServer>[0]["sessionViewInteractive"],
  adminOptions?: Parameters<typeof startWebServer>[0]["adminOptions"],
): Server {
  return startWebServer({
    port,
    host: "127.0.0.1",
    linkTokenStore,
    vaultManager,
    notify,
    sessionViewTokenStore,
    sessionViewInteractive,
    adminOptions,
  });
}

describe("link server", () => {
  const servers: Server[] = [];
  const dirs: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalGitHubClientId = process.env.GITHUB_OAUTH_CLIENT_ID;
  const originalGitHubClientSecret = process.env.GITHUB_OAUTH_CLIENT_SECRET;
  const originalAnthropicApiKey = process.env.ANTHROPIC_API_KEY;

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalGitHubClientId === undefined) {
      delete process.env.GITHUB_OAUTH_CLIENT_ID;
    } else {
      process.env.GITHUB_OAUTH_CLIENT_ID = originalGitHubClientId;
    }
    if (originalGitHubClientSecret === undefined) {
      delete process.env.GITHUB_OAUTH_CLIENT_SECRET;
    } else {
      process.env.GITHUB_OAUTH_CLIENT_SECRET = originalGitHubClientSecret;
    }
    if (originalAnthropicApiKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = originalAnthropicApiKey;
    }

    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
          }),
      ),
    );

    for (const dir of dirs.splice(0)) {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("/link shows stored secret names and mounted files, but not secret values", async () => {
    const stateDir = join(tmpdir(), `mikan-link-server-${Date.now()}-${Math.random()}`);
    dirs.push(stateDir);

    const vaultManager = new FileVaultManager(stateDir);
    vaultManager.upsertEnv("vault-u123", {
      OPENAI_API_KEY: "sk-secret-value",
      GH_TOKEN: "ghp-secret-value",
    });
    vaultManager.upsertFile(
      "vault-u123",
      "gws.json",
      '{\n  "type": "authorized_user"\n}\n',
      "/root/.config/gws/credentials.json",
    );

    const tokenStore = new InMemoryLinkTokenStore();
    const token = tokenStore.create({
      platform: "telegram",
      platformUserId: "U123",
      conversationId: "123",
      vaultId: "vault-u123",
      providerId: "",
      ownVault: false,
    });
    const server = startTestWebServer(0, tokenStore, vaultManager, async () => {});
    servers.push(server);
    await waitForListening(server);

    const response = await originalFetch(`${baseUrl(server)}/link?token=${token.token}`);
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("Currently stored");
    expect(html).toContain("OPENAI_API_KEY");
    expect(html).toContain("GH_TOKEN");
    expect(html).toContain("/root/.config/gws/credentials.json");
    expect(html).not.toContain("sk-secret-value");
    expect(html).not.toContain("ghp-secret-value");
  });

  test("/admin/api/models lists configured models", async () => {
    process.env.ANTHROPIC_API_KEY = "test-anthropic-key";

    const stateDir = join(tmpdir(), `mikan-link-server-${Date.now()}-${Math.random()}`);
    dirs.push(stateDir);

    const vaultManager = new FileVaultManager(stateDir);
    const tokenStore = new InMemoryLinkTokenStore();
    const adminTokenStore = new InMemoryAdminTokenStore();
    const adminToken = adminTokenStore.create({
      platform: "telegram",
      platformUserId: "U-admin",
      conversationId: "123",
    });
    const server = startTestWebServer(
      0,
      tokenStore,
      vaultManager,
      async () => {},
      undefined,
      undefined,
      {
        adminTokenStore,
        workspace: createWorkspace({ root: join(stateDir, "workspace"), stateDir }),
      },
    );
    servers.push(server);
    await waitForListening(server);

    const response = await originalFetch(
      `${baseUrl(server)}/admin/api/models?token=${adminToken.token}`,
    );
    const body = (await response.json()) as {
      models: Array<{ provider: string; id: string; name: string }>;
    };

    expect(response.status).toBe(200);
    expect(body.models.some((model) => model.provider === "anthropic")).toBe(true);
  });

  test("/api/oauth/start returns an OAuth redirect URL for GitHub", async () => {
    const stateDir = join(tmpdir(), `mikan-link-server-${Date.now()}-${Math.random()}`);
    dirs.push(stateDir);

    process.env.GITHUB_OAUTH_CLIENT_ID = "github-client-id";
    process.env.GITHUB_OAUTH_CLIENT_SECRET = "github-client-secret";

    const vaultManager = new FileVaultManager(stateDir);

    const tokenStore = new InMemoryLinkTokenStore();
    const token = tokenStore.create({
      platform: "telegram",
      platformUserId: "U234",
      conversationId: "234",
      vaultId: "vault-u234",
      providerId: "",
      ownVault: true,
    });
    const server = startTestWebServer(0, tokenStore, vaultManager, async () => {});
    servers.push(server);
    await waitForListening(server);

    const response = await originalFetch(`${baseUrl(server)}/api/oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl(server),
      },
      body: JSON.stringify({ token: token.token, serviceId: "github" }),
    });
    const body = (await response.json()) as { redirectUrl: string };
    const redirectUrl = new URL(body.redirectUrl);

    expect(response.status).toBe(200);
    expect(redirectUrl.origin).toBe("https://github.com");
    expect(redirectUrl.pathname).toBe("/login/oauth/authorize");
    expect(redirectUrl.searchParams.get("client_id")).toBe("github-client-id");
    expect(redirectUrl.searchParams.get("redirect_uri")).toBe(`${baseUrl(server)}/oauth/callback`);
    expect(redirectUrl.searchParams.get("scope")).toContain("repo");
    expect(redirectUrl.searchParams.get("state")).toBeTruthy();
    expect(redirectUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(redirectUrl.searchParams.get("code_challenge")).toBeTruthy();
  });

  test("OAuth callback stores GitHub tokens in the vault", async () => {
    const stateDir = join(tmpdir(), `mikan-link-server-${Date.now()}-${Math.random()}`);
    dirs.push(stateDir);

    process.env.GITHUB_OAUTH_CLIENT_ID = "github-client-id";
    process.env.GITHUB_OAUTH_CLIENT_SECRET = "github-client-secret";

    const vaultManager = new FileVaultManager(stateDir);

    const tokenStore = new InMemoryLinkTokenStore();
    const token = tokenStore.create({
      platform: "telegram",
      platformUserId: "U345",
      conversationId: "345",
      vaultId: "vault-u345",
      providerId: "",
      ownVault: true,
    });
    const notify = vi.fn().mockResolvedValue(undefined);
    const server = startTestWebServer(0, tokenStore, vaultManager, notify);
    servers.push(server);
    await waitForListening(server);

    const startResponse = await originalFetch(`${baseUrl(server)}/api/oauth/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl(server),
      },
      body: JSON.stringify({ token: token.token, serviceId: "github" }),
    });
    const startBody = (await startResponse.json()) as { redirectUrl: string };
    const redirectUrl = new URL(startBody.redirectUrl);
    const state = redirectUrl.searchParams.get("state");

    expect(state).toBeTruthy();

    const tokenExchangeFetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => "application/json" },
      text: async () =>
        JSON.stringify({
          access_token: "gho_test_access_token",
          refresh_token: "ghr_test_refresh_token",
        }),
    });
    globalThis.fetch = tokenExchangeFetch as typeof fetch;

    const callbackResponse = await originalFetch(
      `${baseUrl(server)}/oauth/callback?state=${state}&code=test-code`,
    );
    const callbackHtml = await callbackResponse.text();

    expect(callbackResponse.status).toBe(200);
    expect(callbackHtml).toContain("GitHub OAuth connected successfully.");
    expect(vaultManager.resolve("vault-u345")?.env).toMatchObject({
      GITHUB_OAUTH_ACCESS_TOKEN: "gho_test_access_token",
      GH_TOKEN: "gho_test_access_token",
      GITHUB_OAUTH_REFRESH_TOKEN: "ghr_test_refresh_token",
    });
    expect(notify).toHaveBeenCalledWith(
      "telegram",
      "345",
      expect.stringContaining("GitHub OAuth stored"),
    );
    expect(tokenExchangeFetch).toHaveBeenCalledWith(
      "https://github.com/login/oauth/access_token",
      expect.objectContaining({ method: "POST" }),
    );
  });

  test("/link shows built-in preset cards and provider-specific env guidance", async () => {
    const stateDir = join(tmpdir(), `mikan-link-server-${Date.now()}-${Math.random()}`);
    dirs.push(stateDir);

    const vaultManager = new FileVaultManager(stateDir);

    const tokenStore = new InMemoryLinkTokenStore();
    const token = tokenStore.create({
      platform: "telegram",
      platformUserId: "U777",
      conversationId: "777",
      vaultId: "vault-u777",
      providerId: "",
      ownVault: false,
    });
    const server = startTestWebServer(0, tokenStore, vaultManager, async () => {});
    servers.push(server);
    await waitForListening(server);

    const response = await originalFetch(`${baseUrl(server)}/link?token=${token.token}`);
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("Cloudflare / Wrangler");
    expect(html).toContain("OpenAI");
    expect(html).toContain("Anthropic");
    expect(html).toContain("Gemini");
    expect(html).toContain("OpenRouter");
    expect(html).toContain("Vercel");
    expect(html).toContain("Sentry");
    expect(html).toContain("CLOUDFLARE_API_TOKEN");
    expect(html).toContain("GOOGLE_API_KEY");
    expect(html).not.toContain("GITHUB_TOKEN");
    expect(html).toContain("VERCEL_PROJECT_ID");
    expect(html).toContain("SENTRY_AUTH_TOKEN");
    expect(html).toContain("Do not use the Global API Key.");
  });

  test("/api/link/complete stores Sentry env values and writes sentry-cli config", async () => {
    const stateDir = join(tmpdir(), `mikan-link-server-${Date.now()}-${Math.random()}`);
    dirs.push(stateDir);

    const vaultManager = new FileVaultManager(stateDir);

    const tokenStore = new InMemoryLinkTokenStore();
    const token = tokenStore.create({
      platform: "telegram",
      platformUserId: "U889",
      conversationId: "889",
      vaultId: "vault-u889",
      providerId: "",
      ownVault: false,
    });
    const notify = vi.fn().mockResolvedValue(undefined);
    const server = startTestWebServer(0, tokenStore, vaultManager, notify);
    servers.push(server);
    await waitForListening(server);

    const response = await originalFetch(`${baseUrl(server)}/api/link/complete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl(server),
      },
      body: JSON.stringify({
        token: token.token,
        mode: "api_key",
        env: {
          SENTRY_AUTH_TOKEN: "sntrys_test-token",
          SENTRY_ORG: "example-org",
          SENTRY_PROJECT: "mikan",
        },
      }),
    });
    const body = (await response.json()) as { message: string };

    expect(response.status).toBe(200);
    expect(body.message).toContain("/root/.sentryclirc");
    expect(vaultManager.resolve("vault-u889")?.env).toMatchObject({
      SENTRY_AUTH_TOKEN: "sntrys_test-token",
      SENTRY_ORG: "example-org",
      SENTRY_PROJECT: "mikan",
    });
    expect(vaultManager.resolve("vault-u889")?.mounts).toContainEqual({
      source: join(stateDir, "vaults", "vault-u889", ".sentryclirc"),
      target: "/root/.sentryclirc",
    });
    expect(readFileSync(join(stateDir, "vaults", "vault-u889", ".sentryclirc"), "utf-8")).toBe(
      `[auth]\ntoken=sntrys_test-token\n\n[defaults]\norg = example-org\nproject = mikan\n`,
    );
    expect(notify).toHaveBeenCalledWith(
      "telegram",
      "889",
      expect.stringContaining("/root/.sentryclirc"),
    );
  });

  test("links cannot change the default shared profile, including links issued before it became the default", async () => {
    const stateDir = join(tmpdir(), `mikan-link-server-${Date.now()}-${Math.random()}`);
    dirs.push(stateDir);
    createGlobalSettingsFile(stateDir);
    const vaultManager = new FileVaultManager(stateDir);
    vaultManager.upsertEnv("shared/team", { GH_TOKEN: "shared-read-only" });
    const tokenStore = new InMemoryLinkTokenStore();
    const link = (vaultId: string) =>
      tokenStore.create({
        platform: "telegram",
        platformUserId: `U-${vaultId}`,
        conversationId: "891",
        vaultId,
        providerId: "",
        ownVault: false,
      });
    const toDefault = link("shared/team");
    const toOther = link("shared/other");
    useDefaultSharedVault(stateDir, "team");
    const adminTokenStore = new InMemoryAdminTokenStore();
    const adminToken = adminTokenStore.create({
      platform: "telegram",
      platformUserId: "U-admin",
      conversationId: "891",
    });
    const server = startTestWebServer(
      0,
      tokenStore,
      vaultManager,
      async () => {},
      undefined,
      undefined,
      {
        adminTokenStore,
        workspace: createWorkspace({ root: join(stateDir, "workspace"), stateDir }),
      },
    );
    servers.push(server);
    await waitForListening(server);
    const post = (path: string, body: object, origin = baseUrl(server)) =>
      originalFetch(`${baseUrl(server)}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify(body),
      });

    const redeemDefault = await post("/api/link/complete", {
      token: toDefault.token,
      mode: "api_key",
      env: { SENTRY_ORG: "replaced" },
    });
    const redeemOther = await post("/api/link/complete", {
      token: toOther.token,
      mode: "api_key",
      env: { SENTRY_ORG: "other-profile" },
    });
    process.env.MIKAN_LINK_URL = "https://portal.example.com";
    const adminDefault = await post(
      "/admin/api/conversations/login-link",
      { token: adminToken.token, sharedVault: "team" },
      "https://portal.example.com",
    );
    const adminOther = await post(
      "/admin/api/conversations/login-link",
      { token: adminToken.token, sharedVault: "other" },
      "https://portal.example.com",
    );
    delete process.env.MIKAN_LINK_URL;

    expect(await redeemDefault.json()).toMatchObject({
      error: expect.stringContaining("read-only"),
    });
    expect(redeemDefault.status).toBe(403);
    expect(vaultManager.resolve("shared/team")?.env).toEqual({ GH_TOKEN: "shared-read-only" });
    expect(redeemOther.status).toBe(200);
    expect(await adminDefault.json()).toMatchObject({
      error: expect.stringContaining("read-only"),
    });
    expect(adminDefault.status).toBe(403);
    expect(adminOther.status).toBe(200);
  });

  test.each(["GH_TOKEN", "GITHUB_TOKEN", "GITHUB_OAUTH_ACCESS_TOKEN", "GITHUB_LOGIN"])(
    "a link refuses to store %s, which only GitHub sign-in through /login in a DM writes",
    async (envKey) => {
      const stateDir = join(tmpdir(), `mikan-link-server-${Date.now()}-${Math.random()}`);
      dirs.push(stateDir);
      const vaultManager = new FileVaultManager(stateDir);
      const tokenStore = new InMemoryLinkTokenStore();
      const token = tokenStore.create({
        platform: "telegram",
        platformUserId: "U892",
        conversationId: "892",
        vaultId: "vault-u892",
        providerId: "",
        ownVault: true,
      });
      const server = startTestWebServer(0, tokenStore, vaultManager, async () => {});
      servers.push(server);
      await waitForListening(server);

      const response = await originalFetch(`${baseUrl(server)}/api/link/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: baseUrl(server) },
        body: JSON.stringify({ token: token.token, mode: "api_key", env: { [envKey]: "value" } }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining("/login in a direct message"),
      });
      expect(vaultManager.resolve("vault-u892")).toBeUndefined();
    },
  );

  test("a link cannot write the GitHub login marker itself", async () => {
    const stateDir = join(tmpdir(), `mikan-link-server-${Date.now()}-${Math.random()}`);
    dirs.push(stateDir);
    const vaultManager = new FileVaultManager(stateDir);
    vaultManager.upsertEnv("vault-u890", { GH_TOKEN: "shared-read-only" });
    const tokenStore = new InMemoryLinkTokenStore();
    const token = tokenStore.create({
      platform: "telegram",
      platformUserId: "U890",
      conversationId: "890",
      vaultId: "vault-u890",
      providerId: "",
      ownVault: true,
    });
    const server = startTestWebServer(0, tokenStore, vaultManager, async () => {});
    servers.push(server);
    await waitForListening(server);
    const forged = `telegram/U890#${createHash("sha256").update("shared-read-only").digest("hex").slice(0, 16)}`;

    const response = await originalFetch(`${baseUrl(server)}/api/link/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: baseUrl(server) },
      body: JSON.stringify({ token: token.token, mode: "api_key", env: { GITHUB_LOGIN: forged } }),
    });

    expect(response.status).toBe(400);
    expect(vaultManager.resolve("vault-u890")?.env).not.toHaveProperty("GITHUB_LOGIN");
  });

  test("/api/link/complete stores multiple environment values from a preset payload", async () => {
    const stateDir = join(tmpdir(), `mikan-link-server-${Date.now()}-${Math.random()}`);
    dirs.push(stateDir);

    const vaultManager = new FileVaultManager(stateDir);

    const tokenStore = new InMemoryLinkTokenStore();
    const token = tokenStore.create({
      platform: "telegram",
      platformUserId: "U888",
      conversationId: "888",
      vaultId: "vault-u888",
      providerId: "",
      ownVault: false,
    });
    const notify = vi.fn().mockResolvedValue(undefined);
    const server = startTestWebServer(0, tokenStore, vaultManager, notify);
    servers.push(server);
    await waitForListening(server);

    const response = await originalFetch(`${baseUrl(server)}/api/link/complete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl(server),
      },
      body: JSON.stringify({
        token: token.token,
        mode: "api_key",
        env: {
          GEMINI_API_KEY: "AIza-test-gemini-key",
          GOOGLE_API_KEY: "AIza-test-gemini-key",
        },
      }),
    });
    const body = (await response.json()) as { message: string };

    expect(response.status).toBe(200);
    expect(body.message).toContain("2 secrets stored successfully in vault");
    expect(vaultManager.resolve("vault-u888")?.env).toMatchObject({
      GEMINI_API_KEY: "AIza-test-gemini-key",
      GOOGLE_API_KEY: "AIza-test-gemini-key",
    });
    expect(notify).toHaveBeenCalledWith(
      "telegram",
      "888",
      expect.stringContaining("GEMINI_API_KEY"),
    );
  });

  test("/link shows an empty-state message when the vault has no secrets yet", async () => {
    const stateDir = join(tmpdir(), `mikan-link-server-${Date.now()}-${Math.random()}`);
    dirs.push(stateDir);

    const vaultManager = new FileVaultManager(stateDir);

    const tokenStore = new InMemoryLinkTokenStore();
    const token = tokenStore.create({
      platform: "telegram",
      platformUserId: "U999",
      conversationId: "999",
      vaultId: "vault-u999",
      providerId: "",
      ownVault: false,
    });
    const server = startTestWebServer(0, tokenStore, vaultManager, async () => {});
    servers.push(server);
    await waitForListening(server);

    const response = await originalFetch(`${baseUrl(server)}/link?token=${token.token}`);
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("No secrets are stored in this vault yet.");
  });
});
