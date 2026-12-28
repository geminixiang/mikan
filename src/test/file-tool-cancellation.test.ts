import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { MikanAgentSession } from "../harness/session.js";
import { MikanModels } from "../harness/models.js";
import { createMikanTools } from "../harness/tools/index.js";
import { createEventTool } from "../harness/tools/event.js";
import { createOfficeAddress } from "../office/index.js";
import { SessionStore } from "../sessions/session-store.js";

vi.mock("node:fs/promises", { spy: true });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mikan-file-tool-cancellation-"));
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(fs.writeFile).mockReset();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test.each(["attach", "generate_image"] as const)(
  "%s does not start file delivery after the Pi deadline cancels the invocation",
  async (name) => {
    const env = new NodeExecutionEnv({ cwd: dir });
    const filePending = deferred();
    const finishFileOperation = deferred();
    const callArguments: Record<string, string> =
      name === "attach" ? { path: "report.txt" } : { prompt: "test image" };
    if (name === "attach") {
      writeFileSync(join(dir, "report.txt"), "synthetic report");
      const open = env.openBinaryReader.bind(env);
      vi.spyOn(env, "openBinaryReader").mockImplementation(async (...args) => {
        const result = await open(...args);
        if (result.ok) {
          const close = result.value.close.bind(result.value);
          vi.spyOn(result.value, "close").mockImplementation(async (context) => {
            const closed = await close(context);
            filePending.resolve();
            await finishFileOperation.promise;
            return closed;
          });
        }
        return result;
      });
    } else {
      const actual = await vi.importActual<typeof fs>("node:fs/promises");
      vi.mocked(fs.writeFile).mockImplementation(async (path, content, options) => {
        await actual.writeFile(path, content, options);
        if (typeof path !== "string" || !path.startsWith(join(dir, "generated-"))) return;
        filePending.resolve();
        await finishFileOperation.promise;
      });
    }
    const models = MikanModels.create({ modelsJsonPath: join(dir, "models.json") });
    const faux = fauxProvider();
    (models.models as MutableModels).setProvider(faux.provider);
    const model = models.resolve("faux", "faux-1");
    const address = createOfficeAddress("slack", "C1");
    const toolContext = { env: () => env };
    const { tools, bindRun } = createMikanTools(
      toolContext,
      createEventTool({
        address,
        create: vi.fn(),
        list: vi.fn(),
        read: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
      }),
      {},
      undefined,
      {
        model: { ...model, baseUrl: "https://example.com/v1" },
        getApiKey: async () => "test-token",
        outputDir: dir,
        fetch: async () =>
          Response.json({
            data: [{ b64_json: Buffer.from("synthetic image").toString("base64") }],
          }),
      },
    );
    const attachBytes = vi.fn(async () => {});
    const attachmentRefused = vi.fn();
    bindRun({
      message: { address, sessionKey: "C1", conversationKind: "shared", userId: "U1" },
      platformName: "slack",
      responder: {
        attachBytes,
        attachmentRefused,
        respond: vi.fn(),
        respondDiagnostic: vi.fn(),
        replaceResponse: vi.fn(),
      },
      runtimeWorkspaceRoot: dir,
    });
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`Missing ${name}`);
    let toolSignal: AbortSignal | undefined;
    const store = await SessionStore.inMemory();
    const session = new MikanAgentSession({
      model,
      models,
      sessionStore: store,
      toolContext,
      thinkingLevel: "off",
      tools: [
        {
          ...tool,
          execute: (input, api, context) => {
            toolSignal = context.abortSignal;
            return tool.execute(input, api, context);
          },
        },
      ],
    });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall(name, { label: "Share", ...callArguments }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]);
    const run = session.prompt("Send the report", { budget: { maxDurationMs: 100 } });
    try {
      await Promise.race([
        filePending.promise,
        run.then(() => {
          throw new Error(`${name} ended before reaching the file operation`);
        }),
      ]);
      await vi.advanceTimersByTimeAsync(100);
      expect(toolSignal?.aborted).toBe(true);
      expect(attachBytes).not.toHaveBeenCalled();
      finishFileOperation.resolve();
      await run;
      expect(session.getLastRunStats().status).toBe("aborted");
      expect(attachBytes).not.toHaveBeenCalled();
      expect(attachmentRefused).not.toHaveBeenCalled();
    } finally {
      finishFileOperation.resolve();
      await run.finally(() => store.close());
    }
  },
);
