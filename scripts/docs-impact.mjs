import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8" }).split("\0").filter(Boolean);
const [base] = git(
  "rev-parse",
  "--verify",
  "--end-of-options",
  `${process.argv[2] ?? "HEAD"}^{commit}`,
);
const changed = new Set([
  ...git("diff", "--no-renames", "--name-only", "-z", base.trim(), "--"),
  ...git("ls-files", "--others", "--exclude-standard", "-z"),
]);
const pages = git("ls-files", "-z", "--", "*.md", "*.mdx").filter(
  (path) => !changed.has(path) && !path.startsWith("docs/research/") && path !== "CHANGELOG.md",
);
const site = "src/content/docs/";
const topics = new Set(
  [...changed].filter((path) => path.startsWith(site)).map((path) => basename(path)),
);
const sources = [...changed].filter(
  (path) => !path.startsWith(site) && !path.startsWith("docs/research/"),
);
const hints = [];
for (const page of pages) {
  if (!lstatSync(page, { throwIfNoEntry: false })?.isFile()) continue;
  const translation = page.startsWith(site) && topics.has(basename(page));
  const text = readFileSync(page, "utf8");
  const matches = sources.filter(
    (file) =>
      text.includes(file) ||
      (basename(page) === "README.md" &&
        dirname(page) === dirname(file) &&
        text.includes(basename(file))),
  );
  if (translation || matches.length) {
    const reason = translation ? "translation" : matches.slice(0, 3).join(", ");
    hints.push(`    ${page}  ←  ${reason}`.replaceAll(/[\r\n]/g, " "));
  }
}
if (hints.length) {
  console.log(
    "### Documentation to review (advisory)\n\nThese unchanged pages mention changed files or share a page name. Check behavior before editing.\n",
  );
  console.log(hints.slice(0, 30).join("\n"));
  if (hints.length > 30) console.log(`\n${hints.length - 30} more pages matched.`);
}
