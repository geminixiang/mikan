import { readFileSync } from "node:fs";

const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const { version } = json("package.json");
const lock = json("package-lock.json");
if (lock.version !== version || lock.packages?.[""]?.version !== version) {
  throw new Error(`package-lock.json must match package.json ${version} at both roots`);
}

const prerelease = version.includes("-");
const changelog = readFileSync("CHANGELOG.md", "utf8");
const [unreleased, latest] = [...changelog.matchAll(/^## (.+)$/gm)];
const heading = /^\[([^\]]+)\](?: - (\d{4}-\d{2}-\d{2}))?$/.exec(latest?.[1] ?? "");
const validHeading = heading?.[1] === version && Boolean(heading?.[2]) !== prerelease;
if (
  unreleased?.[1] !== "[Unreleased]" ||
  changelog.slice(unreleased.index + unreleased[0].length, latest?.index).trim() ||
  !validHeading
) {
  throw new Error(`CHANGELOG.md needs an empty Unreleased section followed by ${version}`);
}

if (process.argv[2]) {
  const { release } = json(process.argv[2]);
  if (
    release?.tag_name !== version ||
    release.name !== version ||
    release.prerelease !== prerelease
  ) {
    throw new Error(`release metadata must match package.json ${version} before publishing`);
  }
}
