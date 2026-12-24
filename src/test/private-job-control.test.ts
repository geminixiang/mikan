import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { admittedWorkTools } from "../runtime/live-receipts.js";
import { jobLease } from "../sandbox/job-lease.js";
import { privateReceiptFixture } from "./fixtures/vault-private-receipt.js";
import { runTestTool } from "./tool-api.js";

test.each(["exited", "session replaced", "restart unknown", "kill failed"])(
  "the original handle only controls a running job from a current turn in the same DM: %s",
  async (end) => {
    const dir = mkdtempSync(join(tmpdir(), "mikan-job-control-"));
    let reassigned = false,
      beforePeerReply: (() => Promise<void>) | undefined;
    const f = await privateReceiptFixture(dir, "probe", {
      peer: async (channel) => {
        await beforePeerReply?.();
        return reassigned || channel === "dm-two" ? "two" : "one";
      },
    });
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    let exit!: (output: { stdout: string }) => void;
    const id = "a".repeat(64),
      occurrence = {},
      exited = new Promise<{ stdout: string }>((resolve) => {
        exit = resolve;
      });
    const killError = Object.assign(
      new Error("Unknown job handle", { cause: "fixture-private-stderr" }),
      { stderr: "fixture-private-stderr" },
    );
    const engine = vi.fn(async ([op]: readonly string[]) => {
      if (op === "kill" && end === "kill failed") throw killError;
      return op === "wait" ? exited : { stdout: "" };
    });
    let run = f.actual,
      step = 0,
      instance = "first-engine";
    let conversation = 1;
    const bind = (journal: typeof f.journal) =>
      admittedWorkTools(
        journal,
        {
          currentTask: () => step,
          currentOccurrence: () => occurrence,
          onInvocationEnd() {},
          proof: async () => ({ occurrence, workId: run.workId, instance, conversation }),
          wrap: (tool) => tool,
        },
        (_projection, registration) =>
          jobLease({ ...registration, engine, createFromProjection: async () => ({ stdout: id }) }),
      );
    const tools = bind(f.journal);
    const first = tools(run);
    let handle = "",
      action: () => Promise<void>;
    async function invoke(name: string, args: Record<string, string>, pack = tools(run)) {
      step++;
      const { content } = await runTestTool(
        pack.find((t) => t.name === name)!,
        args,
      );
      const part = content[0];
      if (part?.type !== "text") throw Error("Missing job response");
      return part.text;
    }
    action = async () => {
      const pack = tools(run);
      const start = pack.find((t) => t.name === "start_job")?.description;
      expect(start).toMatch(/handle.*not.*output/i);
      expect(start).toMatch(/existing.*per.run report/i);
      expect(start).toMatch(/workspace.relative path/i);
      expect(start).toMatch(/verify which report.*never infer it from completion order alone/i);
      expect(pack.find((t) => t.name === "stop_job")?.description).toMatch(/not.*exit/i);
      handle = await invoke("start_job", { command: "test suite" });
    };
    let failure: unknown;
    await f.close(async (_text, current) => {
      run = current;
      try {
        expect(current.attachEngine(instance, 1)).toBe(true);
        await action();
      } catch (error) {
        failure = error;
      }
      return "done";
    });
    if (failure) throw failure;
    expect(handle).toMatch(/^[\w-]{24}$/);
    async function turn(user: "one" | "two", check: () => Promise<void>) {
      action = check;
      await f.another(user);
      await f.close();
      if (failure) throw failure;
    }
    const stop = () => invoke("stop_job", { handle });
    const denials: string[][] = [];
    async function compareForeignScopes(firstSequence: number) {
      async function compare() {
        const pair: string[] = [];
        for (const ref of [handle, "x".repeat(24)]) {
          try {
            pair.push(await invoke("stop_job", { handle: ref }));
          } catch (error) {
            pair.push(String(error));
          }
        }
        denials.push(pair);
      }
      await turn("two", compare);
      for (const route of [{ installation: "acme-other" }, { office: "dm-one-alt" }]) {
        const side = await privateReceiptFixture(dir, "side", {
          ...route,
          journal: f.journal,
          firstSequence,
        });
        await side.close(async (_text, current) => {
          run = current;
          current.attachEngine(instance, 1);
          await compare();
          return "done";
        });
      }
    }
    if (end === "exited") await compareForeignScopes(60);
    await turn("one", async () => {
      conversation = 2;
      try {
        await expect(stop()).rejects.toThrow();
      } finally {
        conversation = 1;
      }
    });
    await turn("two", async () => {
      await expect(stop()).rejects.toThrow();
    });
    await turn("one", async () => {
      await expect(invoke("stop_job", { handle }, first)).rejects.toThrow();
      expect(tools({ ...run })).toEqual([]);
    });
    await turn("one", async () => {
      reassigned = true;
      try {
        await expect(stop()).rejects.toThrow(/^Unknown job handle$/);
      } finally {
        reassigned = false;
      }
    });
    if (end === "session replaced") {
      await turn("one", async () => {
        let entered!: () => void, release!: () => void;
        const waiting = new Promise<void>((r) => {
          entered = r;
        });
        const gate = new Promise<void>((r) => {
          release = r;
        });
        beforePeerReply = () => {
          entered();
          return gate;
        };
        const stopping = stop();
        try {
          await waiting;
          const db = new DatabaseSync(join(dir, "receipt.sqlite"));
          try {
            expect(
              db
                .prepare("UPDATE sessions SET instance='replacement' WHERE instance=?")
                .run(run.sessionInstanceId).changes,
            ).toBe(1);
          } finally {
            db.close();
          }
        } finally {
          beforePeerReply = undefined;
          release();
        }
        await expect(stopping).rejects.toThrow(/^Unknown job handle$/);
      });
      instance = "replacement";
    }
    if (end === "restart unknown") {
      await f.restart();
      await expect(invoke("stop_job", { handle }, first)).rejects.toThrow();
      const reopened = await privateReceiptFixture(dir, "after restart", { firstSequence: 100 });
      const recoveredTools = bind(reopened.journal);
      let outcome: unknown;
      await reopened.close(async (_text, current) => {
        run = current;
        current.attachEngine(instance, 1);
        try {
          outcome = await invoke("stop_job", { handle }, recoveredTools(current));
        } catch (error) {
          outcome = error;
        }
        return "done";
      });
      expect(outcome).toBeInstanceOf(Error);
      expect(String(outcome)).toContain("Unknown job handle");
    } else
      await turn("one", async () => {
        if (end === "exited") expect(await stop()).toBe("Stop requested");
        else if (end === "kill failed") {
          const response = stop();
          await expect(response).rejects.toThrow(
            /^The job engine did not confirm the stop request\. The job may still be running\.$/,
          );
          await expect(response).rejects.not.toBe(killError);
          await expect(response).rejects.not.toHaveProperty("cause");
          await expect(response).rejects.not.toHaveProperty("stderr");
        } else await expect(stop()).rejects.toThrow();
      });
    const kills = () => engine.mock.calls.filter(([[op]]) => op === "kill");
    const expected = end === "exited" || end === "kill failed" ? [[["kill", id]]] : [];
    expect(kills()).toEqual(expected);
    expect(engine).not.toHaveBeenCalledWith(["rm", "-f", id]);
    const db = new DatabaseSync(join(dir, "receipt.sqlite"), { readOnly: true });
    onTestFinished(() => db.close());
    const recorded = () => db.prepare("SELECT outcome FROM personal_jobs").get()?.outcome;
    if (end !== "restart unknown") expect(recorded()).toBeNull();
    exit({ stdout: "137" });
    await vi.waitFor(() => expect(engine).toHaveBeenCalledWith(["rm", "-f", id]));
    if (end === "exited") {
      expect(JSON.parse(String(recorded()))).toEqual({ status: "exited", exitCode: 137 });
      await compareForeignScopes(80);
      expect(denials).toEqual(
        Array.from({ length: 6 }, () => ["Error: Unknown job handle", "Error: Unknown job handle"]),
      );
      await turn("one", async () => {
        await expect(stop()).rejects.toThrow("Unknown job handle");
      });
    } else if (end === "restart unknown")
      expect(JSON.parse(String(recorded()))).toEqual({ status: "unknown" });
    expect(kills()).toEqual(expected);
  },
);
