import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { isMap, isSeq, parseDocument } from "yaml";
import { repositoryRoot } from "./doc-targets.js";

const workflow = parseDocument(
  readFileSync(join(repositoryRoot, ".github/workflows/sandbox-image.yml"), "utf8"),
);

test("push and PR smoke checks cover the entire sandbox build directory", () => {
  for (const event of ["push", "pull_request"]) {
    const paths = workflow.getIn(["on", event, "paths"]);
    expect.assert(isSeq(paths));
    expect(paths.toJSON()).toContain("deploy/docker/**");
  }
  const dockerfile = readFileSync(
    join(repositoryRoot, "deploy/docker/mikan-sandbox.Dockerfile"),
    "utf8",
  );
  for (const line of dockerfile.split("\n")) {
    if (!/^(COPY|ADD)\s/i.test(line) || line.includes("--from=")) continue;
    const sources = line.trim().split(/\s+/).slice(1, -1);
    for (const source of sources) expect(source).toMatch(/^deploy\/docker\//);
  }
});

test("the published reuse key identifies the checked-out tree including desktop scripts and modes", () => {
  const steps = workflow.getIn(["jobs", "publish", "steps"]);
  expect.assert(isSeq(steps));
  const meta = steps.items.find((step) => isMap(step) && step.get("id") === "meta");
  expect.assert(isMap(meta));
  const home = mkdtempSync(join(tmpdir(), "sandbox-meta-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const output = join(home, "output");
  execFileSync("bash", ["-c", String(meta.get("run"))], {
    cwd: repositoryRoot,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      GITHUB_REPOSITORY_OWNER: "acme",
      GITHUB_OUTPUT: output,
    },
  });
  const tree = execFileSync("git", ["rev-parse", "HEAD:deploy/docker"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  }).trim();
  expect(readFileSync(output, "utf8").split("\n")).toContain(`inputs=${tree}`);
});
