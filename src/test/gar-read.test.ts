import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { cloudReadTools } from "../runtime/live-receipts.js";
import { personalToolInvocations } from "../sessions/session-store.js";
import { privateReceiptFixture } from "./fixtures/vault-private-receipt.js";
import { runTestTool } from "./tool-api.js";

const name = "projects/acme-lab/locations/us-central1/repositories/tools";
const result = { name, format: "NPM" } as const;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "gar-dm-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const state = { generation: "one", peer: "one", instance: "test" };
  const fx = await privateReceiptFixture(root, "Which type of repository?", {
    peer: () => state.peer,
  });
  const run = fx.actual;
  expect(run.attachEngine("test", 1)).toBe(true);
  const invocation = personalToolInvocations();
  const engine = {
    ...invocation,
    proof: async () => {
      const occurrence = invocation.currentOccurrence();
      return (
        occurrence && { occurrence, workId: run.workId, instance: state.instance, conversation: 1 }
      );
    },
  };
  const vault = {
    cloudReads: true,
    cloudAccount: () =>
      state.generation ? { generation: state.generation, computerReads: false } : undefined,
    readCloudRepository: vi.fn(async () => result),
  };
  const tools = () => cloudReadTools(run, fx.journal, engine, vault);
  const tool = tools()[0];
  if (!tool) throw Error("Expected repository tool");
  const call = (args: unknown = { name }, signal?: AbortSignal) =>
    runTestTool(tool, args, { signal });
  return { fx, tools, vault, state, tool, call };
}

test("a linked live Slack DM reads one named repository without an install", async () => {
  const { fx, tool, call, vault, tools, state } = await setup();
  expect(tool.name).toBe("describe_gar_repository");
  expect((await call()).content).toEqual([{ type: "text", text: JSON.stringify(result) }]);
  expect(vault.readCloudRepository).toHaveBeenCalledTimes(1);
  vault.cloudReads = false;
  expect(tools()).toEqual([]);
  vault.cloudReads = true;
  state.generation = "";
  expect(tools()).toEqual([]);
  await fx.close();
  expect(tools()).toEqual([]);
  await expect(call()).rejects.toThrow();
});

test("malformed paths, forged parameters, stale peer, task and account do not dispatch", async () => {
  const { call, vault, state } = await setup();
  for (const args of [
    { name: name + "?alt=json" },
    { name: name + "/files" },
    { name: name + "/../tools" },
    { name: name.replace("tools", "other%2Ftools") },
    { name, owner: "someone" },
    { name: 1 },
  ]) {
    await expect(call(args)).rejects.toThrow();
  }
  await expect(call({ name }, AbortSignal.abort())).rejects.toThrow();
  for (const field of ["peer", "instance", "generation"] as const) {
    const original = state[field];
    state[field] = "different";
    await expect(call()).rejects.toThrow();
    state[field] = original;
  }
  expect(vault.readCloudRepository).not.toHaveBeenCalled();
});

test.each(["generation", "peer", "stop"] as const)(
  "do not return a read after a change to %s",
  async (field) => {
    const { state, call, vault } = await setup();
    const controller = new AbortController();
    vault.readCloudRepository.mockImplementationOnce(async () => {
      if (field === "stop") controller.abort();
      else state[field] = "different";
      return result;
    });
    await expect(call({ name }, controller.signal)).rejects.toThrow();
    expect(vault.readCloudRepository).toHaveBeenCalledTimes(1);
  },
);

test("a denied read gives guidance without repeating an issuer's error details", async () => {
  const { call, vault } = await setup();
  vault.readCloudRepository.mockRejectedValueOnce(Error("private provider detail"));
  await expect(call()).rejects.toThrow(
    /^Could not read the repository\. Check the resource name, operator approval and Google IAM access\.$/,
  );
  expect(vault.readCloudRepository).toHaveBeenCalledOnce();
});
