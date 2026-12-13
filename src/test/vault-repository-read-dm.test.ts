import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { privateReceiptFixture } from "./fixtures/vault-private-receipt.js";
import metadata from "./fixtures/open-connector/github-pr-files-metadata.json";
import { personalActionKernel } from "../runtime/live-receipts.js";
import { repositoryReads } from "../vault/repository-reads.js";
import { runTestTool } from "./tool-api.js";

vi.mock("../runtime/pinned-action-inputs.js", () => ({
  pinnedActionInputs: {
    "github.list_pull_request_files": {
      type: "object",
      properties: { number: { type: "integer" } },
      required: ["number"],
    },
  },
}));

test.each([
  "src/a.ts",
  "src/ghp_SYNTHETIC_CANARY.ts",
  "src/build_ghp_SYNTHETIC_CANARY.ts",
  "src/build_sk-proj-SYNTHETIC_ONLY.ts",
  "src/buildeyJSYNTHETIC.payload.signature.ts",
  ("a".repeat(247) + "/ghp_SYNTHETIC_CANARY.ts").slice(0, 256),
  "a".repeat(248) + "/ghp_SYNTHETIC_CANARY.ts",
])("admitted DM receives only the safe file result (%#)", async (filename) => {
  const dir = mkdtempSync(join(tmpdir(), "mikan-files-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const receipt = await privateReceiptFixture(dir);
  const run = receipt.actual;
  run.attachEngine("engine", 1);
  const occurrence = {};
  const kernel = personalActionKernel(receipt.journal, {
    currentOccurrence: () => occurrence,
    currentTask: () => 1,
    wrap: (t) => t,
    onInvocationEnd() {},
    proof: async () => ({ occurrence, workId: run.workId, instance: "engine", conversation: 1 }),
  });
  const label = "github.list_pull_request_files";
  let calls = 0;
  kernel.installPrivateSelection(async (admission) => ({
    labels: [label],
    boundActions: [
      {
        label,
        grantGeneration: "fixture",
        invoke: async (effect) => {
          const claim = kernel.claimEffect(effect, admission.work, label, "fixture");
          if (!claim) throw Error("No receipt claim");
          const read = repositoryReads("acme", "demo", "a".repeat(40)).changes(
            { success: true, data: metadata },
            claim.input,
          );
          calls++;
          return {
            outcome: "ok",
            text: JSON.stringify(read.project({ files: [{ filename, status: "added" }] })),
          };
        },
      },
    ],
  }));
  const tool = kernel.tools(run).find((t) => t.name === "personal_github_list_pull_request_files")!;
  const result = await runTestTool(tool, { number: 1 });
  const modelText = result.content[0]?.type === "text" ? result.content[0].text : "";
  await receipt.close(modelText.startsWith("{") ? modelText : "Files read successfully");
  expect(calls).toBe(1);
  const expected =
    filename === "src/a.ts"
      ? '{"files":[{"path":"src/a.ts","status":"added"}]}'
      : "I couldn't confirm whether the action completed. Do not repeat it until you've checked the provider state.";
  expect(receipt.messages).toEqual([{ channel: "dm-one", text: expected }]);
  expect(modelText).toBe(expected);
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true }))
    if (entry.isFile())
      for (const prefix of ["ghp_", "sk-proj-SYNTHETIC", "eyJSYNTHETIC"])
        expect(readFileSync(join(entry.parentPath, entry.name)).includes(prefix)).toBe(false);
});
