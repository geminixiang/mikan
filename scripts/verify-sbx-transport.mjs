import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";

const invoke = promisify(execFile);
async function run(binary, args, options) {
  const verb = args.find((a) => !a.startsWith("-")) ?? args[0];
  const start = performance.now();
  try {
    return await invoke(binary, args, options);
  } catch (error) {
    const reason = error.stderr?.includes("not signed in") ? "login required" : error.code;
    throw Error(`sbx ${verb} failed (${reason})`, { cause: error });
  } finally {
    console.log(verb, Math.round(performance.now() - start), "ms");
  }
}
const name = "mikan-probe-" + randomBytes(8).toString("hex");
const workspace = await realpath(await mkdtemp(join(tmpdir(), "mikan-sbx-")));
const options = { timeout: 120_000, maxBuffer: 1024 * 1024 };
let attempted = false;

function execProbe(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn("sbx", ["--no-input", "exec", "--no-progress", "-i", name, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = [],
      stderr = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("sbx exec timed out"));
    }, 30_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdin.on("error", reject);
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    });
    child.stdin.end(input);
  });
}

try {
  console.log((await run("sbx", ["--version"], options)).stdout.trim());
  await writeFile(join(workspace, "host.txt"), "host marker");
  attempted = true;
  await run(
    "sbx",
    [
      "--no-input",
      "create",
      "--no-progress",
      "--skills",
      "off",
      "--static-mcp",
      "none",
      "--name",
      name,
      "--cpus",
      "1",
      "--memory",
      "1024m",
      "shell",
      workspace,
    ],
    options,
  );
  const payload = Buffer.concat([Buffer.from([0, 255, 13, 10]), randomBytes(65536)]);
  const echo = await execProbe(["cat"], payload);
  assert.equal(echo.code, 0);
  assert.deepEqual(echo.stdout, payload, "stdout must be binary transparent");
  const status = await execProbe(["sh", "-c", "printf out; printf err >&2; exit 23"]);
  assert.equal(status.code, 23);
  assert.equal(status.stdout.toString(), "out");
  assert.equal(status.stderr.toString(), "err");
  const shared = await execProbe([
    "sh",
    "-c",
    'cat "$1/host.txt" && printf guest > "$1/guest.txt"',
    "sh",
    workspace,
  ]);
  assert.equal(shared.code, 0);
  assert.equal(shared.stdout.toString(), "host marker");
  assert.equal(await readFile(join(workspace, "guest.txt"), "utf8"), "guest");
  const inspection = JSON.parse((await run("sbx", ["inspect", "--json", name], options)).stdout);
  assert.ok(inspection && typeof inspection === "object");
  console.log("Inspection top-level fields:", Object.keys(inspection));
  await run("sbx", ["--no-input", "stop", name], options);
  const resumed = await execProbe(["cat", join(workspace, "guest.txt")]);
  assert.equal(resumed.code, 0);
  assert.equal(resumed.stdout.toString(), "guest");
  console.log(
    "PASS: binary exec, exit status, stderr separation, shared workspace, inspection, stop/resume",
  );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  try {
    if (attempted) await run("sbx", ["--no-input", "rm", "--force", name], options);
  } catch (error) {
    console.error(error.message, "Check for leftover sandbox", name);
    process.exitCode = 1;
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}
