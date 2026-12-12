import { describe, expect, test, vi } from "vitest";
import { createSandboxTool } from "../harness/tools/sandbox.js";
import { callableTool } from "./tool-api.js";

describe("createSandboxTool", () => {
  test("serializes state-changing limit operations", () => {
    const { tool } = createSandboxTool({});

    expect(tool.executionMode).toBe("sequential");
  });

  test("sets limits for the current image sandbox conversation", async () => {
    const setLimits = vi.fn().mockResolvedValue({
      limits: { cpus: "2", memory: "4g" },
    });
    const { tool } = createSandboxTool({
      resourceController: {
        getLimitStatus: vi.fn(),
        setLimits,
      },
    });

    const result = await callableTool(tool).execute("tool-call", {
      label: "test",
      action: "set",
      cpus: "2",
      memory: "4g",
    });

    expect(setLimits).toHaveBeenCalledWith({
      cpus: "2",
      memory: "4g",
    });
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("CPU 2 / Memory 4g"),
    });
  });

  test("reports status for the current image sandbox conversation", async () => {
    const getLimitStatus = vi.fn().mockReturnValue({
      limits: { cpus: "0.5", memory: "1g" },
    });
    const { tool } = createSandboxTool({
      resourceController: {
        getLimitStatus,
        setLimits: vi.fn(),
      },
    });

    const result = await callableTool(tool).execute("tool-call", {
      label: "test",
      action: "status",
    });

    expect(getLimitStatus).toHaveBeenCalledWith();
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("CPU 0.5 / Memory 1g"),
    });
  });

  test("sets limits for the current image-mode conversation", async () => {
    const setLimits = vi.fn().mockResolvedValue({
      limits: { cpus: "2", memory: "4g" },
    });
    const { tool } = createSandboxTool({
      resourceController: {
        getLimitStatus: vi.fn(),
        setLimits,
      },
    });

    await callableTool(tool).execute("tool-call", {
      label: "test",
      action: "set",
      cpus: "2",
      memory: "4g",
    });

    expect(setLimits).toHaveBeenCalledWith({
      cpus: "2",
      memory: "4g",
    });
  });

  test("requires a bound resource lease", async () => {
    const { tool } = createSandboxTool({});
    await expect(
      callableTool(tool).execute("call", { label: "status", action: "status" }),
    ).rejects.toThrow("Sandbox limits are not configured");
  });

  test("rejects limit values containing shell metacharacters", async () => {
    const setLimits = vi.fn();
    const { tool } = createSandboxTool({
      resourceController: {
        getLimitStatus: vi.fn(),
        setLimits,
      },
    });

    await expect(
      callableTool(tool).execute("tool-call", {
        label: "test",
        action: "set",
        memory: "1g; rm -rf /",
      }),
    ).rejects.toThrow(/must not contain whitespace or shell metacharacters/);
    expect(setLimits).not.toHaveBeenCalled();
  });

  test("rejects set without limits", async () => {
    const { tool } = createSandboxTool({
      resourceController: {
        getLimitStatus: vi.fn(),
        setLimits: vi.fn(),
      },
    });

    await expect(
      callableTool(tool).execute("tool-call", { label: "test", action: "set" }),
    ).rejects.toThrow("action=set requires cpus and/or memory");
  });
});
