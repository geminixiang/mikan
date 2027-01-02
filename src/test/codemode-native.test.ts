import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Api, Context, Model, MutableModels } from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Type } from "typebox";
import { MikanAgentSession } from "../harness/session.js";
import { MikanModels } from "../harness/models.js";
import { createSandboxTools } from "../harness/tools/pi-tools.js";
import { withSecretRedaction } from "../harness/tools/secret-redaction.js";
import { createOfficeAddress } from "../office/index.js";
import type { Office } from "../office/types.js";
import { SessionStore } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";
import { privateReceiptFixture } from "./fixtures/vault-private-receipt.js";
import { admittedWorkTools } from "../runtime/live-receipts.js";
import { jobLease } from "../sandbox/job-lease.js";
import { runTestTool } from "./tool-api.js";

let dir: string;
let secretBefore: string | undefined;
const SECRET = "sk-codemode-sentinel-0123456789";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mikan-codemode-native-"));
  secretBefore = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = SECRET;
});
afterEach(() => {
  if (secretBefore === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = secretBefore;
  rmSync(dir, { recursive: true, force: true });
});

const KEY = "C123:1.000001";

function setup() {
  const models = MikanModels.create({ modelsJsonPath: join(dir, "models.json") });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  const model = faux.getModel() as Model<Api>;
  const office: Office = createWorkspace({
    root: join(dir, "workspace"),
    stateDir: join(dir, "state"),
  }).office(createOfficeAddress("slack", "C123"));
  const env = new NodeExecutionEnv({ cwd: dir });
  const wrap = (store: SessionStore, tools: ToolRegistration[]) =>
    new MikanAgentSession({
      model,
      models,
      sessionStore: store,
      tools,
      toolContext: { env: () => env },
      thinkingLevel: "off",
      systemPrompt: "prompt",
      settings: { compaction: { enabled: false } },
    });
  return { faux, office, wrap };
}

const script = (code: string) =>
  fauxAssistantMessage(fauxToolCall("codemode", { label: "Script", code }), {
    stopReason: "toolUse",
  });

const lastToolResult = (context: Context) =>
  JSON.stringify(context.messages.findLast((message) => message.role === "toolResult"));

test.each(["create", "start", "kill"])(
  "the model sees a safe private job failure when the engine rejects %s",
  async (failure) => {
    const env = setup(),
      store = await SessionStore.open(env.office, KEY);
    const receipt = await privateReceiptFixture(dir);
    const occurrence = {},
      id = "a".repeat(64),
      operations: string[] = [];
    let task = 1,
      seen = "";
    const marker = "oct_SYNTHETIC_ENGINE_ONLY",
      detail = "private engine fixture stderr";
    const fail = () => {
      throw Object.assign(new Error(`${detail}: ${marker}`, { cause: marker }), { stderr: marker });
    };
    let finish!: (result: { stdout: string }) => void;
    const waiting = new Promise<{ stdout: string }>((resolve) => {
      finish = resolve;
    });
    const pack = admittedWorkTools(
      receipt.journal,
      {
        currentTask: () => task,
        currentOccurrence: () => occurrence,
        onInvocationEnd() {},
        proof: async () => ({
          occurrence,
          workId: receipt.actual.workId,
          instance: "fixture",
          conversation: 1,
        }),
        wrap: (t) => t,
      },
      (_projection, registration) =>
        jobLease({
          ...registration,
          createFromProjection: async () => {
            operations.push("create");
            if (failure === "create") fail();
            return { stdout: id };
          },
          engine: async ([op]) => {
            operations.push(op!);
            if (op === failure) fail();
            if (op === "wait") return waiting;
            return { stdout: "" };
          },
        }),
    );
    try {
      await receipt.close(async (_text, run) => {
        run.attachEngine("fixture", 1);
        const tools = pack(run);
        let call = 'tools.start_job({command:"synthetic suite"})';
        if (failure === "kill") {
          const result = await runTestTool(
            tools.find((t) => t.name === "start_job")!,
            { command: "synthetic suite" },
          );
          const ref = result.content[0];
          if (ref?.type !== "text") throw Error("Missing job handle");
          task++;
          call = `tools.stop_job({handle:${JSON.stringify(ref.text)}})`;
        }
        env.faux.setResponses([
          script(`try { text(await ${call}) } catch(e) { text(String(e)) }`),
          (context) => {
            seen = lastToolResult(context);
            return fauxAssistantMessage("done");
          },
        ]);
        await env.wrap(store, tools).prompt("Run the fixture action");
        return "done";
      });
      expect(operations.filter((op) => op === failure)).toHaveLength(1);
      expect(seen).toContain(
        failure === "kill"
          ? "The job engine did not confirm the stop request. The job may still be running."
          : "Job start was not confirmed. Do not repeat the command until you know whether it ran.",
      );
      for (const raw of [detail, marker, "Stop requested"]) expect(seen).not.toContain(raw);
    } finally {
      finish({ stdout: "0" });
      await store.close();
    }
  },
);

test.each(["safe", "default"])("restart of a nested call (%s replay)", async (replay) => {
  const env = setup();
  let lookups = 0;
  let release: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    release = resolve;
  });
  let restarted = false;
  let attempts = 0;
  const lookup: ToolRegistration = {
    name: "lookup",
    description: "Looks something up",
    parameters: Type.Object({}),
    execute: async () => {
      lookups += 1;
      return { output: [{ type: "text", text: `looked up ${lookups}` }], details: undefined };
    },
  };
  const wait: ToolRegistration = {
    name: "wait",
    description: "Waits for an external job",
    parameters: Type.Object({}),
    replay: replay === "safe" ? "safe" : undefined,
    execute: async (_params, _api, { abortSignal: signal }) => {
      attempts++;
      if (restarted) return { output: [{ type: "text" as const, text: "job done" }], details: {} };
      release?.();
      await new Promise((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      );
      return { output: [{ type: "text" as const, text: "never" }], details: {} };
    },
  };
  const store = await SessionStore.open(env.office, KEY);
  env.faux.setResponses([script("text(await tools.lookup({})); text(await tools.wait({}));")]);
  const run = env
    .wrap(store, [lookup, wait])
    .prompt("go")
    .catch(() => undefined);
  await started;
  await store.close();
  await run;

  restarted = true;
  expect(await SessionStore.continueInterrupted(env.office)).toEqual([KEY]);
  const reopened = await SessionStore.open(env.office, KEY);
  let seen = "";
  env.faux.setResponses([
    (context) => {
      seen = lastToolResult(context);
      return fauxAssistantMessage("done");
    },
  ]);
  await env.wrap(reopened, [lookup, wait]).continueInterrupted();
  await reopened.close();

  expect(lookups).toBe(1);
  expect(attempts).toBe(replay === "safe" ? 2 : 1);
  if (replay === "safe") {
    expect(seen).toContain("looked up 1");
    expect(seen).toContain("job done");
  } else {
    expect(seen).toContain("may have partially run");
    expect(seen).not.toContain("job done");
  }
});

test("a script reads bash's exit code and output, with secrets redacted", async () => {
  const env = setup();
  const store = await SessionStore.open(env.office, KEY);
  let seen = "";
  env.faux.setResponses([
    script(
      'const run = await tools.bash({ command: "echo $OPENROUTER_API_KEY; exit 3" }); text(`exit ${run.exitCode}: ${run.output}`);',
    ),
    (context) => {
      seen = lastToolResult(context);
      return fauxAssistantMessage("done");
    },
  ]);
  await env.wrap(store, createSandboxTools().map(withSecretRedaction)).prompt("run it");
  await store.close();

  expect(seen).toContain("exit 3: [SECRET:OPENROUTER_API_KEY]");
  expect(seen).not.toContain(SECRET);
});

test("a script's successful nested call reports success to the run's progress", async () => {
  const env = setup();
  const lookup: ToolRegistration = {
    name: "lookup",
    description: "Looks something up",
    parameters: Type.Object({}),
    execute: async () => ({ output: [{ type: "text", text: "found" }], details: undefined }),
  };
  const store = await SessionStore.open(env.office, KEY);
  env.faux.setResponses([script("text(await tools.lookup({}));"), fauxAssistantMessage("done")]);
  const session = env.wrap(store, [lookup]);
  const ends: Array<{ name: string; isError: boolean }> = [];
  session.subscribe((event) => {
    if (event.type === "tool_execution_end")
      ends.push({ name: event.toolName, isError: event.isError });
  });
  await session.prompt("look it up");
  await store.close();

  expect(ends).toEqual([
    { name: "lookup", isError: false },
    { name: "codemode", isError: false },
  ]);
});
