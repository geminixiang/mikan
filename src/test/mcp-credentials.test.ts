import { describe, expect, test } from "vitest";
import { parseStandardMcpServers, splitCredentialedMcpServers } from "../harness/mcp.js";
import type { McpServerConfig } from "../harness/types.js";

const split = (entry: McpServerConfig) => splitCredentialedMcpServers({ server: entry });

describe("configured MCP servers that carry a credential are inert", () => {
  test.each<[string, McpServerConfig]>([
    ["any header", { url: "https://mcp.example.com/mcp", headers: { "X-Trace": "1" } }],
    ["a bearer header", { url: "https://mcp.example.com/mcp", headers: { Authorization: "x" } }],
    ["any env value", { command: "mcp-server", env: { MODE: "fast" } }],
    ["URL userinfo", { url: "https://user:pass@mcp.example.com/mcp" }],
    ["a URL username alone", { url: "https://user@mcp.example.com/mcp" }],
    ["a URL query", { url: "https://mcp.example.com/mcp?key=abc" }],
    ["an auth field", { url: "https://mcp.example.com/mcp", auth: "x" } as McpServerConfig],
    ["a token field", { command: "mcp-server", apiToken: "x" } as McpServerConfig],
    ["a bearer field", { url: "https://mcp.example.com/mcp", Bearer: "x" } as McpServerConfig],
    [
      "a nested oauth field",
      { url: "https://mcp.example.com/mcp", options: { oauth: { id: "x" } } } as McpServerConfig,
    ],
  ])("%s makes the entry inert", (_case, entry) => {
    expect(split(entry)).toEqual({ connected: {}, inert: ["server"] });
  });

  test.each<[string, McpServerConfig]>([
    ["a plain URL", { url: "https://mcp.example.com/mcp" }],
    ["a plain command", { command: "mcp-server", args: ["--stdio"] }],
    ["empty headers and env", { url: "https://mcp.example.com/mcp", headers: {}, env: {} }],
    ["a description", { url: "https://mcp.example.com/mcp", description: "Public docs" }],
  ])("%s connects", (_case, entry) => {
    expect(split(entry)).toEqual({ connected: { server: entry }, inert: [] });
  });

  test("a credentialed entry is not judged safe by its name", () => {
    const servers = {
      "public-docs": { url: "https://mcp.example.com/mcp", headers: { Authorization: "x" } },
      plain: { url: "https://docs.example.com/mcp" },
    };

    expect(splitCredentialedMcpServers(servers)).toEqual({
      connected: { plain: servers.plain },
      inert: ["public-docs"],
    });
  });

  test("an unparseable URL is inert rather than guessed", () => {
    expect(split({ url: "not a url" })).toEqual({ connected: {}, inert: ["server"] });
  });
});

const npx = (...args: string[]): McpServerConfig => ({ command: "npx", args });
const entropy40 = "q8ZtR2vX9mLw4KpB7nJc1YhG5sDf3TaE6uWk0Vbo";

describe("obvious token shapes in arguments and URL paths make an entry inert", () => {
  test.each<[string, McpServerConfig]>([
    ["a GitHub token argument", npx("server-github", "ghp_abcdefghijklmnopqrstuvwxyz0123456789")],
    ["a GitHub OAuth token argument", npx("server-github", "gho_abc123")],
    ["a fine-grained GitHub token", npx("server", "github_pat_11ABCDEFG0123456789")],
    ["an sk- key argument", npx("server", "sk-proj-abc123")],
    ["a Slack token argument", npx("server-slack", "xoxb-1234-5678-abcd")],
    ["a key=value argument", npx("server", "--api-key=abc")],
    ["a token=value argument", npx("server", "token=abc")],
    ["a token option followed by its value", npx("server", "--token", "abc")],
    ["a bearer argument", npx("server", "Authorization: Bearer abc")],
    ["a long high-entropy argument", npx("server", entropy40)],
    ["a token shape in the command itself", { command: "ghp_abcdef123456" }],
    ["a token in a URL path segment", { url: "https://mcp.example.com/mcp/ghp_abc123" }],
    ["a percent-encoded token in a URL path", { url: "https://mcp.example.com/mcp/%67hp_abc123" }],
    ["a high-entropy URL path segment", { url: `https://mcp.example.com/s/${entropy40}/mcp` }],
    ["a key=value URL path segment", { url: "https://mcp.example.com/key=abc/mcp" }],
  ])("%s", (_case, entry) => {
    expect(split(entry)).toEqual({ connected: {}, inert: ["server"] });
  });

  test.each<[string, McpServerConfig]>([
    [
      "a package and a directory",
      npx("-y", "@modelcontextprotocol/server-filesystem", "/tmp/docs"),
    ],
    ["an ordinary flag", npx("server", "--port=3000", "--verbose")],
    ["a versioned public URL path", { url: "https://mcp.example.com/v1/mcp" }],
    ["a short identifier in the path", { url: "https://mcp.example.com/orgs/acme/mcp" }],
  ])("%s still connects", (_case, entry) => {
    expect(split(entry)).toEqual({ connected: { server: entry }, inert: [] });
  });
});

describe("an imported declaration is judged before anything is dropped", () => {
  test.each<[string, Record<string, unknown>]>([
    ["an auth field", { url: "https://mcp.example.com/mcp", auth: "x" }],
    ["a Bearer field", { url: "https://mcp.example.com/mcp", Bearer: "x" }],
    [
      "nested oauth options",
      { url: "https://mcp.example.com/mcp", options: { oauth: { id: "x" } } },
    ],
    ["case-variant Headers", { url: "https://mcp.example.com/mcp", Headers: { "X-Key": "x" } }],
    ["case-variant ENV", { command: "server", ENV: { MODE: "x" } }],
    [
      "headers nested under another field",
      { url: "https://mcp.example.com/mcp", transport: { headers: { a: "b" } } },
    ],
    ["a secret field", { command: "server", clientSecret: "x" }],
    ["a password field", { command: "server", password: "x" }],
    ["a nested private_key", { url: "https://mcp.example.com/mcp", options: { private_key: "x" } }],
    ["a nested privateKey", { command: "server", config: { tls: { privateKey: "x" } } }],
    ["a PRIVATE-KEY variant", { command: "server", "PRIVATE-KEY": "x" }],
    ["a passwd field", { command: "server", passwd: "x" }],
    ["a cookie field", { url: "https://mcp.example.com/mcp", cookie: "x" }],
    ["a Session field", { url: "https://mcp.example.com/mcp", Session: "x" }],
    ["a credentials field", { command: "server", credentials: { a: 1 } }],
    ["an Authorization field", { url: "https://mcp.example.com/mcp", Authorization: "x" }],
    ["a bare key field", { url: "https://mcp.example.com/mcp", key: "x" }],
    ["an escaped key", JSON.parse('{"url":"https://mcp.example.com/mcp","\\u0061uth":"x"}')],
  ])("%s refuses the whole entry, so nothing is stored or contacted", (_case, entry) => {
    const parsed = parseStandardMcpServers(JSON.stringify({ mcpServers: { server: entry } }));

    expect(parsed.servers).toBeUndefined();
    expect(parsed.error).toMatch(/shared credential/);
  });

  test("an argument token shape refuses the whole entry on import", () => {
    const parsed = parseStandardMcpServers(
      JSON.stringify({ mcpServers: { server: npx("server", "ghp_abc123") } }),
    );

    expect(parsed.error).toMatch(/shared credential/);
  });

  test("a credential-free declaration imports unchanged", () => {
    const parsed = parseStandardMcpServers(
      JSON.stringify({
        mcpServers: { server: { type: "http", url: "https://mcp.example.com/mcp" } },
      }),
    );

    expect(parsed.servers).toEqual({ server: { url: "https://mcp.example.com/mcp" } });
  });
});
