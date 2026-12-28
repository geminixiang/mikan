import { expect, test, vi } from "vitest";
import { ok } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createBashTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { readEnv } from "../env-manifest.js";
import { withSecretRedaction } from "../harness/tools/secret-redaction.js";
import { isRecord } from "../unknown-values.js";
import { runTestTool } from "./tool-api.js";

vi.mock(import("../env-manifest.js"), async (original) => ({
  ...(await original()),
  readEnv: vi.fn(),
}));

const MIB = 1024 * 1024;
const WINDOW = { maxBytes: 50 * 1024, maxLines: 2000, minIntervalMs: 100, bytesPerSecond: 100_000 };

async function nestedBash(raw: string, secret?: string) {
  vi.mocked(readEnv).mockImplementation((name) =>
    name === "OPENROUTER_API_KEY" ? secret : undefined,
  );
  const spillPath = "/fixture/shell-output.txt";
  const env = new NodeExecutionEnv({ cwd: "/fixture" });
  const bytes = Buffer.from(raw);
  vi.spyOn(env, "exec").mockImplementation(async (_command, options, context) => {
    options?.onOutput?.(raw.slice(0, MIB / 2), context, { stream: "stdout" });
    options?.onOutput?.(raw.slice(MIB / 2), context, { stream: "stdout" });
    return ok({ exitCode: 0, spillPath });
  });
  const openSpill = vi.spyOn(env, "openBinaryReader").mockResolvedValue(
    ok({
      info: async () =>
        ok({
          name: "shell-output.txt",
          path: spillPath,
          kind: "file",
          size: bytes.length,
          mtimeMs: 0,
        }),
      read: async (offset, length) => ok(bytes.subarray(offset, offset + length)),
      scanLines: async () => {
        throw new Error("Shell output does not scan lines");
      },
      close: async () => {},
    }),
  );
  const tool = withSecretRedaction(createBashTool());
  const result = await runTestTool(
    {
      execute: (args, api, context) =>
        tool.execute(
          args,
          {
            ...api,
            caller: "tools",
            outputWindow: WINDOW,
            retainedOutput: () => {
              const { text } = api.retainedOutput();
              return {
                text: text.slice(-WINDOW.maxBytes),
                truncated: text.length > WINDOW.maxBytes,
              };
            },
          },
          context,
        ),
    },
    { command: "fixture" },
    { env },
  );
  const value = result.structuredOutput;
  if (!isRecord(value) || typeof value.output !== "string") {
    throw new Error("Missing shell structured output");
  }
  return {
    output: value.output,
    truncated: value.truncated,
    spillReads: openSpill.mock.calls.length,
  };
}

test("redacted nested bash does not expose a fragment cut from the raw spill", async () => {
  const fragment = "fixture-only-fragment";
  const sentinel = `${fragment}-sentinel-suffix`;
  const prefix = ".".repeat(MIB / 2 - fragment.length);
  const raw = `${prefix}${sentinel}${".".repeat(MIB / 2)}${sentinel}`;
  const result = await nestedBash(raw, sentinel);

  expect(result.output.includes(fragment)).toBe(false);
  expect(result.output.endsWith("[SECRET:OPENROUTER_API_KEY]")).toBe(true);
  expect(result.spillReads).toBe(0);
  expect(result.truncated).toBe(true);
});

test("nested bash without a redaction transform retains a full MiB of output", async () => {
  const result = await nestedBash(`fixture-head${".".repeat(MIB - "fixture-head".length)}`);

  expect(result.output.startsWith("fixture-head")).toBe(true);
  expect(result.output.length).toBe(MIB);
  expect(result.spillReads).toBe(1);
  expect(result.truncated).toBe(false);
});

test("a nested file subject redacts its path without modifying the write arguments", () => {
  const marker = "fixture-subject-marker";
  vi.mocked(readEnv).mockImplementation((name) =>
    name === "OPENROUTER_API_KEY" ? marker : undefined,
  );
  const args = { path: `work/${marker}/notes.md`, content: "example" };
  const write = withSecretRedaction(createWriteTool());
  expect(write.subject?.(args)).toEqual({ path: "work/[SECRET:OPENROUTER_API_KEY]/notes.md" });
  expect(args.path).toBe(`work/${marker}/notes.md`);
});
