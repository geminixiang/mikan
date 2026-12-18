import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { performance } from "node:perf_hooks";

const run = promisify(execFile);
// Help only: no login, provisioning, policy mutation or credential inspection.
const commands = [
  ["--version"], ["create"], ["exec"], ["inspect"], ["stop"], ["rm"],
  ["env"], ["kit"], ["kit", "validate"], ["kit", "inspect"],
  ["kit", "verify"], ["kit", "provenance"], ["policy"], ["policy", "check"],
  ["policy", "log"], ["secret"], ["mcp"], ["volume"], ["port"], ["diagnose"],
];
const results = [];
for (const command of commands) {
  const args = command[0] === "--version" ? command : [...command, "--help"];
  const start = performance.now();
  try {
    const { stdout } = await run("sbx", args, { timeout: 10000, maxBuffer: 1024 * 1024 });
    results.push({ command, status: "advertised", help: stdout, ms: Math.round(performance.now() - start) });
  } catch (error) {
    results.push({ command, status: "unavailable", code: error.code ?? null });
    if (error.code === "ENOENT") break;
  }
}
console.log(JSON.stringify({ platform: process.platform, arch: process.arch, results }, null, 2));
if (results[0]?.status !== "advertised") process.exitCode = 1;
