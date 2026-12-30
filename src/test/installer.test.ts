import { expect, test, vi } from "vitest";
import { sweepInstallers } from "../sandbox/installer.js";

test("startup removes only containers whose labels name this workspace's installer", async () => {
  const labels: Record<string, string> = {
    ["1".repeat(64)]: "token-1\towner-1",
    ["2".repeat(64)]: "token-2\towner-2",
    ["3".repeat(64)]: "\towner-1",
  };
  const removed: string[] = [];
  const run = vi.fn(async (args: string[]) => {
    if (args[0] === "ps") return { stdout: Object.keys(labels).join("\n") + "\nnot-an-id\n" };
    if (args[0] === "inspect") return { stdout: labels[args.at(-1)!] + "\n" };
    if (args[0] === "rm") removed.push(args.at(-1)!);
    return { stdout: "" };
  });
  expect(await sweepInstallers(run, "owner-1")).toBe(1);
  expect(removed).toEqual(["1".repeat(64)]);
  expect(run.mock.calls[0]?.[0]).toEqual(
    expect.arrayContaining(["label=mikan.installer", "label=mikan.workspace=owner-1"]),
  );
  expect(await sweepInstallers(vi.fn().mockRejectedValue(Error("engine down")), "owner-1")).toBe(0);
});
