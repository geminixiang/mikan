import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createReadTool,
  createWriteTool,
  createEditTool,
  createBashTool,
} from "@earendil-works/pi-durable/tools";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  validateToolArguments,
  type Api,
  type JsonObject,
  type Model,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { createSandboxTools } from "../harness/tools/pi-tools.js";
import { runTestTool } from "./tool-api.js";
import { MikanAgentSession } from "../harness/session.js";
import { MikanModels } from "../harness/models.js";
import { SessionStore } from "../sessions/session-store.js";
import * as log from "../log.js";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function solidBmp(width: number, height: number): Buffer {
  const rowBytes = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowBytes * height;
  const file = Buffer.alloc(54 + pixelBytes);
  file.fill(0x80, 54);
  file.write("BM", 0, "ascii");
  file.writeUInt32LE(file.length, 2);
  file.writeUInt32LE(54, 10);
  file.writeUInt32LE(40, 14);
  file.writeInt32LE(width, 18);
  file.writeInt32LE(height, 22);
  file.writeUInt16LE(1, 26);
  file.writeUInt16LE(24, 28);
  file.writeUInt32LE(0, 30);
  file.writeUInt32LE(pixelBytes, 34);
  return file;
}

describe("sandbox tools", () => {
  let dir: string;
  let env: ExecutionEnv;
  let tools: ToolRegistration[];

  const tool = (name: string): ToolRegistration => {
    const found = tools.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`missing tool ${name}`);
    return found;
  };

  const run = async (name: string, params: JsonObject) => {
    const candidate = tool(name);
    const validated = validateToolArguments(candidate, {
      type: "toolCall",
      id: "call-1",
      name,
      arguments: params,
    });
    return runTestTool(candidate, validated, { env });
  };

  beforeEach(() => {
    dir = join(tmpdir(), `mikan-sandbox-tools-${Date.now()}-${Math.random()}`);
    mkdirSync(dir, { recursive: true });
    env = new NodeExecutionEnv({ cwd: dir });
    tools = createSandboxTools();
  });

  afterEach(() => {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  });

  test("exposes the four tools and mikan's label parameter", () => {
    expect(tools.map((candidate) => candidate.name).toSorted()).toEqual([
      "bash",
      "edit",
      "read",
      "write",
    ]);
    for (const candidate of tools) {
      const properties = (candidate.parameters as { properties?: Record<string, unknown> })
        .properties;
      expect(properties).toHaveProperty("label");
    }
  });

  test("preserves native schemas when adding an optional label", () => {
    for (const native of [
      createReadTool(),
      createWriteTool(),
      createEditTool(),
      createBashTool(),
    ]) {
      const { properties, ...schema } = tool(native.name).parameters as {
        properties: Record<string, unknown>;
      };
      const { properties: nativeProperties, ...nativeSchema } = native.parameters;
      expect(schema).toEqual(nativeSchema);
      expect(properties).toEqual(expect.objectContaining(nativeProperties));
    }
  });

  test("rejects native tools without an explicit execution env", async () => {
    await expect(runTestTool(tool("read"), { path: "README.md" })).rejects.toThrow(
      "requires an execution env",
    );
  });

  test("read shrinks and converts an image the model could not take as it is", async () => {
    const path = join(dir, "wide.bmp");
    writeFileSync(path, solidBmp(2400, 10));

    const read = await run("read", { path, label: "look at the image" });

    expect(JSON.stringify(read.diagnostics)).not.toContain("unsupported_image");
    expect(read.isError).toBeFalsy();
    expect(read.content).toEqual([
      expect.objectContaining({
        type: "image",
        mimeType: expect.stringMatching(/^image\/(png|jpeg)$/),
      }),
    ]);
    expect(JSON.stringify(read.diagnostics)).toContain("Resized from 2400x10");
  });

  test("write then read round-trips content", async () => {
    const path = join(dir, "notes.txt");
    const written = await run("write", { path, content: "hello 橘子", label: "write notes" });
    expect(textOf(written as never)).toContain("Successfully");
    expect(readFileSync(path, "utf-8")).toBe("hello 橘子");

    const read = await run("read", { path, label: "read notes" });
    expect(textOf(read as never)).toContain("hello 橘子");
  });

  test("edit replaces unique text and reports a diff", async () => {
    const path = join(dir, "app.ts");
    writeFileSync(path, "const a = 1;\nconst b = 2;\n");

    const result = await run("edit", {
      path,
      label: "bump a",
      edits: [{ oldText: "const a = 1;", newText: "const a = 42;" }],
    });

    expect(readFileSync(path, "utf-8")).toBe("const a = 42;\nconst b = 2;\n");
    expect((result as { details?: { diff?: string } }).details?.diff).toBeTruthy();
  });

  test("edit applies multiple non-overlapping edits", async () => {
    const path = join(dir, "app.ts");
    writeFileSync(path, "one\ntwo\nthree\n");

    await run("edit", {
      path,
      label: "two edits",
      edits: [
        { oldText: "one", newText: "1" },
        { oldText: "three", newText: "3" },
      ],
    });

    expect(readFileSync(path, "utf-8")).toBe("1\ntwo\n3\n");
  });

  test("edit preserves CRLF line endings", async () => {
    const path = join(dir, "win.txt");
    writeFileSync(path, "alpha\r\nbeta\r\ngamma\r\n");

    await run("edit", {
      path,
      label: "edit crlf",
      edits: [{ oldText: "beta", newText: "BETA" }],
    });

    expect(readFileSync(path, "utf-8")).toBe("alpha\r\nBETA\r\ngamma\r\n");
  });

  test("edit rejects a non-unique oldText", async () => {
    const path = join(dir, "dup.txt");
    writeFileSync(path, "foo\nfoo\n");

    await expect(
      run("edit", { path, label: "dup", edits: [{ oldText: "foo", newText: "bar" }] }),
    ).rejects.toThrow(/occurrences/);
  });

  test("bash's working directory is the runtime workspace root, not mikan's own process cwd", async () => {
    const result = await run("bash", { command: "pwd", label: "where am I" });
    const { realpathSync } = await import("node:fs");
    expect(textOf(result as never).trim()).toBe(realpathSync(dir));
  });

  test("bash runs a command and returns its output", async () => {
    const result = await run("bash", { command: "echo hello-from-bash", label: "say hi" });
    expect(textOf(result as never)).toContain("hello-from-bash");
  });

  test("read and bash accept native minimal arguments without label or optional fields", async () => {
    const path = join(dir, "minimal.txt");
    writeFileSync(path, "minimal read");
    expect(textOf(await run("read", { path }))).toContain("minimal read");
    expect(textOf(await run("bash", { command: "printf minimal-bash" }))).toContain("minimal-bash");
  });

  test("bash reports a non-zero exit as an error result with its exit code", async () => {
    const result = await run("bash", { command: "exit 7", label: "fail" });

    expect(result.isError).toBe(true);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "exit_code", message: expect.stringContaining("7") }),
    );
  });
});

test("bash keeps the durable tool contract when a session runs it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mikan-sandbox-contract-"));
  const warn = vi.spyOn(log, "logWarning").mockImplementation(() => {});
  try {
    const models = MikanModels.create({ modelsJsonPath: join(dir, "models.json") });
    const faux = fauxProvider();
    (models.models as MutableModels).setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("bash", { command: "echo hi", label: "echo" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]);
    const env = new NodeExecutionEnv({ cwd: dir });
    const store = await SessionStore.inMemory();
    const session = new MikanAgentSession({
      model: faux.getModel() as Model<Api>,
      models,
      sessionStore: store,
      tools: createSandboxTools(),
      toolContext: { env: () => env, jobEnv: () => env },
      thinkingLevel: "off",
      systemPrompt: "prompt",
    });

    await session.prompt("run it");
    await store.close();

    const reports = warn.mock.calls.filter(([message]) => message === "Durable harness report");
    expect(reports).toEqual([]);
  } finally {
    warn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
