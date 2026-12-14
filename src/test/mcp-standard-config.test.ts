import { expect, it } from "vitest";
import { isValidMcpServerName } from "../harness/mcp.js";

it("requires MCP server names to begin with a letter", () => {
  expect(isValidMcpServerName("browserless")).toBe(true);
  expect(isValidMcpServerName("1abc")).toBe(false);
});
