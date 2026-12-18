import { readFile } from "node:fs/promises";

const [beforePath, afterPath] = process.argv.slice(2);
if (!beforePath || !afterPath) {
  console.error("Usage: node scripts/compare-sbx-capabilities.mjs before.json after.json");
  process.exit(2);
}
const before = JSON.parse(await readFile(beforePath, "utf8"));
const after = JSON.parse(await readFile(afterPath, "utf8"));
function index(report) {
  return new Map(report.results.map((result) => [result.command.join(" "), result]));
}
const left = index(before);
const right = index(after);
const changes = [];
for (const command of [...new Set([...left.keys(), ...right.keys()])].toSorted()) {
  const a = left.get(command);
  const b = right.get(command);
  if (a?.status !== b?.status || a?.help !== b?.help) {
    changes.push({
      command,
      before: a?.status ?? "not-probed",
      after: b?.status ?? "not-probed",
      helpChanged: a?.help !== b?.help,
    });
  }
}
console.log(
  JSON.stringify(
    {
      before: { platform: before.platform, arch: before.arch },
      after: { platform: after.platform, arch: after.arch },
      changes,
    },
    null,
    2,
  ),
);
