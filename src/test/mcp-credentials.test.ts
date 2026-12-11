import { describe, expect, test } from "vitest";
import { splitCredentialedMcpServers } from "../harness/mcp.js";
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
