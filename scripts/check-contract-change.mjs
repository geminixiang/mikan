import { execFileSync } from "node:child_process";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const base = process.argv[2];
if (base !== undefined && !/^[a-f0-9]{40}$/.test(base)) throw Error("Expected a base commit SHA");
const range = base ? [base, "HEAD"] : ["--cached", "HEAD"];
const files = (filter) =>
  git("diff", "--no-renames", "--name-only", "-z", `--diff-filter=${filter}`, ...range, "--")
    .split("\0")
    .filter(Boolean);
const changed = new Set(files("ACDMRTUXB"));
const suite = "src/test/compatibility-v2.test.ts";
const protectedPaths = [
  suite,
  "scripts/check-contract-change.mjs",
  "src/test/contract-change.test.ts",
];
const touched = protectedPaths.filter((path) => changed.has(path));
if (touched.length) {
  const read = (path) => git("show", `${base ? "HEAD" : ""}:${path}`);
  const added = files("A").filter((path) => /^docs\/adr\/\d{4}-[a-z0-9-]+\.md$/.test(path));
  const complete = added.some((file) => {
    const sections = read(file).split(/^## /m).slice(1);
    return ["Compatibility", "Migration", "Rollback", "Evidence"].every((title) =>
      sections.some(
        (section) => section.startsWith(title + "\n") && section.slice(title.length).trim(),
      ),
    );
  });
  if (
    !complete ||
    !changed.has("CHANGELOG.md") ||
    files("D").some((path) => protectedPaths.includes(path) || path === "CHANGELOG.md") ||
    !read("CHANGELOG.md").trim() ||
    touched.some((path) => !read(path).trim())
  ) {
    console.error(
      `Protected 2.x contract: ${touched.join(", ")}. Keep the checks, update CHANGELOG.md and add a new ADR with Compatibility, Migration, Rollback and Evidence sections. See ADR 0039.`,
    );
    process.exitCode = 1;
  }
}
