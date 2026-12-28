import { describe, expect, test, vi } from "vitest";
import { createAttachTool } from "../harness/tools/attach.js";
import { callableTool, TEST_CONTEXT } from "./tool-api.js";

describe("attach tool", () => {
  test("passes relative paths through for runtime workspace resolution", async () => {
    const { tool, setUploadFunction } = createAttachTool();
    const upload = vi.fn(async () => {});
    setUploadFunction(upload);

    await callableTool(tool).execute(
      "call-1",
      { label: "share report", path: "gpt-5-mini.md" },
      undefined,
      undefined,
    );

    expect(upload).toHaveBeenCalledWith("gpt-5-mini.md", "gpt-5-mini.md", 1, TEST_CONTEXT);
  });

  test("appends the file extension to a custom title that lacks it", async () => {
    const { tool, setUploadFunction } = createAttachTool();
    const upload = vi.fn(async () => {});
    setUploadFunction(upload);

    await callableTool(tool).execute(
      "call-1",
      { label: "share", path: "reports/summary.pdf", title: "Q3 Report" },
      undefined,
      undefined,
    );

    expect(upload).toHaveBeenCalledWith("reports/summary.pdf", "Q3 Report.pdf", 1, TEST_CONTEXT);
  });

  test("keeps a custom title that already carries the extension", async () => {
    const { tool, setUploadFunction } = createAttachTool();
    const upload = vi.fn(async () => {});
    setUploadFunction(upload);

    await callableTool(tool).execute(
      "call-1",
      { label: "share", path: "summary.pdf", title: "Q3.pdf" },
      undefined,
      undefined,
    );

    expect(upload).toHaveBeenCalledWith("summary.pdf", "Q3.pdf", 1, TEST_CONTEXT);
  });

  test("throws when no upload function is configured", async () => {
    const { tool } = createAttachTool();

    await expect(
      callableTool(tool).execute(
        "call-1",
        { label: "share", path: "file.txt" },
        undefined,
        undefined,
      ),
    ).rejects.toThrow("Upload function not configured");
  });
});
