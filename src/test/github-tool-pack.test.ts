import { describe, expect, test, vi } from "vitest";
import { createGithubToolPack } from "../adapters/github/tool-pack.js";
import { githubIssueToolScopes } from "../adapters/github/issue-tools.js";
import type { GithubCapability, PlatformGithubOps } from "../adapters/github/types.js";
import { callableTool } from "./tool-api.js";

function mockOps(): PlatformGithubOps {
  return {
    createPullRequest: vi.fn().mockResolvedValue({ number: 1, url: "https://example/pr/1" }),
    getChecks: vi.fn().mockResolvedValue([]),
    getJobLog: vi.fn().mockResolvedValue("log"),
    replyToReviewThread: vi.fn().mockResolvedValue({ url: "https://example/pr/1#r1" }),
    readGithub: vi.fn().mockResolvedValue({ kind: "pr_files", files: [] }),
    manageIssue: vi.fn().mockResolvedValue("done"),
  };
}

const ALL_CAPABILITIES = new Set<GithubCapability>(["triage", "push"]);

const scopes = githubIssueToolScopes();
let grant: object | undefined;
const current = () => scopes.resolve(grant);

describe("createGithubToolPack", () => {
  test("exposes every github tool when all capabilities are enabled", () => {
    const pack = createGithubToolPack(ALL_CAPABILITIES, current);
    expect(pack.tools.map((t) => t.name).toSorted()).toEqual([
      "github_checks",
      "github_issue",
      "github_pr",
      "github_read",
      "github_review_reply",
    ]);
  });

  test("withholds the push and triage tools unless their capability is enabled", () => {
    const names = (capabilities: GithubCapability[]) =>
      createGithubToolPack(new Set(capabilities), current).tools.map((t) => t.name);
    expect(names([])).not.toContain("github_pr");
    expect(names([])).not.toContain("github_issue");
    expect(names(["push"])).toContain("github_pr");
    expect(names(["push"])).not.toContain("github_issue");
    expect(names(["triage"])).toContain("github_issue");
    expect(names(["triage"])).not.toContain("github_pr");
  });

  test("platform name and a conversation selector cannot authorize a GitHub issue", async () => {
    const ops = mockOps();
    grant = { platformName: "github", conversationId: "GH_foreign_repo_2" };
    const pack = createGithubToolPack(ALL_CAPABILITIES, current);
    pack.bindRun();
    const pr = pack.tools.find((t) => t.name === "github_pr")!;
    await expect(callableTool(pr).execute("id", { branch: "pi/x", title: "x" })).rejects.toThrow();
    expect(ops.createPullRequest).not.toHaveBeenCalled();
  });
  test("bindRun enables tools only for github platform name", async () => {
    const ops = mockOps();
    const pack = createGithubToolPack(ALL_CAPABILITIES, current);
    const pr = pack.tools.find((t) => t.name === "github_pr")!;
    const reviewReply = pack.tools.find((t) => t.name === "github_review_reply")!;

    grant = undefined;
    pack.bindRun();
    await expect(callableTool(pr).execute("id", { branch: "pi/x", title: "t" })).rejects.toThrow(
      /only available in GitHub/,
    );
    await expect(
      callableTool(reviewReply).execute("id", { comment_id: 1, body: "x" }),
    ).rejects.toThrow(/only available in GitHub/);

    grant = scopes.bind(ops, "GH_o_r_1", () => true);
    pack.bindRun();
    await callableTool(reviewReply).execute("id", { comment_id: 8001, body: "done" });
    expect(ops.replyToReviewThread).toHaveBeenCalledWith("GH_o_r_1", 8001, "done");

    grant = scopes.bind(ops, "GH_o_r_1", () => true);
    pack.bindRun();
    const result = await callableTool(pr).execute("id", { branch: "pi/x", title: "t" });
    expect(ops.createPullRequest).toHaveBeenCalledWith("GH_o_r_1", {
      branch: "pi/x",
      title: "t",
    });
    expect(result.content[0]).toMatchObject({ type: "text" });
  });

  test("a genuine issue grant cannot be retargeted by a request number", async () => {
    const ops = mockOps();
    grant = scopes.bind(ops, "GH_o_r_1", () => true);
    const pack = createGithubToolPack(ALL_CAPABILITIES, current);
    pack.bindRun();
    await expect(
      callableTool(pack.tools.find((t) => t.name === "github_issue")!).execute("id", {
        action: "close",
        number: 2,
      }),
    ).rejects.toThrow();
    expect(ops.manageIssue).not.toHaveBeenCalled();
  });
  test("captured functions reject after their admitted issue turn exits", async () => {
    let live = true;
    const ops = mockOps();
    grant = scopes.bind(ops, "GH_o_r_1", () => live);
    const pack = createGithubToolPack(ALL_CAPABILITIES, current);
    pack.bindRun();
    live = false;
    await expect(
      callableTool(pack.tools.find((t) => t.name === "github_pr")!).execute("retired", {
        branch: "x",
        title: "x",
      }),
    ).rejects.toThrow(/retired/);
    expect(ops.createPullRequest).not.toHaveBeenCalled();
  });
  test("packs from separate factory calls have independent bind state", async () => {
    const ops = mockOps();
    const packA = createGithubToolPack(ALL_CAPABILITIES, current);
    const packB = createGithubToolPack(ALL_CAPABILITIES, current);
    const prA = packA.tools.find((t) => t.name === "github_pr")!;
    const prB = packB.tools.find((t) => t.name === "github_pr")!;

    grant = scopes.bind(ops, "GH_o_r_1", () => true);
    packA.bindRun();
    grant = scopes.bind(ops, "GH_o_r_2", () => true);
    packB.bindRun();

    await callableTool(prA).execute("id", { branch: "pi/a", title: "a" });
    expect(ops.createPullRequest).toHaveBeenLastCalledWith("GH_o_r_1", {
      branch: "pi/a",
      title: "a",
    });

    grant = undefined;
    packB.bindRun();
    await callableTool(prA).execute("id", { branch: "pi/a2", title: "a2" });
    expect(ops.createPullRequest).toHaveBeenLastCalledWith("GH_o_r_1", {
      branch: "pi/a2",
      title: "a2",
    });
    await expect(callableTool(prB).execute("id", { branch: "pi/b", title: "b" })).rejects.toThrow(
      /only available in GitHub/,
    );
  });
});
