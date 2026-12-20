import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const exec = promisify(execFile);
const env = { PATH: process.env.PATH };
const argv = ["dist/main.js", "lab"];
const daemon = spawn(process.execPath, [...argv, "start"], {
  env,
  stdio: ["ignore", "pipe", "inherit"],
});
const daemonExit = once(daemon, "exit");
const output = createInterface({ input: daemon.stdout });
function nextLine(stream, exited) {
  return Promise.race([
    once(stream, "line"),
    exited.then(() => {
      throw Error("CLI exited before producing the expected output");
    }),
    delay(10_000, undefined, { ref: false }).then(() => {
      throw Error("Timed out waiting for CLI output");
    }),
  ]);
}
let follower;
let socket;
try {
  const [ready] = await nextLine(output, daemonExit);
  ({ socket } = JSON.parse(ready));
  const args = (actor, ...rest) => [...argv, "--socket", socket, "--as", actor, ...rest];
  const cli = async (actor, ...rest) =>
    (await exec(process.execPath, args(actor, ...rest), { env, timeout: 10_000 })).stdout.trim();
  const json = async (...input) => JSON.parse(await cli(...input));
  const { session: alice } = await json("alice", "open");
  const { session: bob } = await json("bob", "open");
  await cli("alice", "send", alice, "Alice private message");
  await cli("bob", "send", bob, "Bob private message");
  assert.equal(await cli("alice", "attach", alice), "Alice private message");
  assert.equal(await cli("alice", "attach", alice), "Alice private message");
  await assert.rejects(cli("bob", "attach", alice), { stderr: /Session unavailable/ });
  await assert.rejects(cli("bob", "send", alice, "wrong office"), {
    stderr: /Session unavailable/,
  });
  assert.deepEqual(await json("alice", "github", alice), { status: 200, body: "alice" });
  assert.deepEqual(await json("bob", "github", bob), { status: 200, body: "bob" });
  await cli("bob", "forget");
  assert.equal((await json("bob", "github", bob)).status, 401);
  assert.equal((await json("alice", "github", alice)).status, 200);

  follower = spawn(process.execPath, args("bob", "attach", bob, "--follow"), {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const followerExit = once(follower, "close");
  let diagnostic = "";
  follower.stderr.on("data", (chunk) => (diagnostic += chunk));
  const lines = createInterface({ input: follower.stdout });
  assert.deepEqual(await nextLine(lines, followerExit), ["Bob private message"]);
  const next = nextLine(lines, followerExit);
  await cli("bob", "send", bob, "Bob follow-up");
  assert.deepEqual(await next, ["Bob follow-up"]);
  await cli("bob", "revoke");
  assert.deepEqual(await followerExit, [1, null]);
  assert.match(diagnostic, /Lab user access revoked/);
  await assert.rejects(cli("bob", "attach", bob), { stderr: /Lab user access revoked/ });
  assert.equal(await cli("alice", "attach", alice), "Alice private message");
  assert.equal((await json("alice", "github", alice)).status, 200);
  console.log(
    "Local lab E2E passed: separate CLI clients, reconnect, cross-user denial, grant and access revocation",
  );
} finally {
  follower?.kill();
  daemon.kill("SIGTERM");
  const timeout = setTimeout(() => daemon.kill("SIGKILL"), 5_000);
  try {
    assert.deepEqual(await daemonExit, [0, null]);
    if (socket) assert.equal(existsSync(socket), false, "Lab socket should be cleaned up");
  } finally {
    clearTimeout(timeout);
  }
}
