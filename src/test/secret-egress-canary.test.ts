import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { assertClean, requireWitness, seed, type Seed } from "./fixtures/secret-egress/oracle.js";

test("contaminated captures fail without reporting the secret, including encoded and split values", () => {
  const s = randomBytes(32),
    url = `state=/${randomUUID()}+"`,
    key = seed("key", s),
    state = seed("state", url);
  for (const value of [
    s,
    s.toString("hex"),
    s.toString("base64url"),
    s.toString("base64"),
    { nested: [...s] },
    Buffer.concat([s.subarray(0, 10), s.subarray(10)]),
    encodeURIComponent(url),
    JSON.stringify(url),
  ]) {
    expect(() => assertClean([key, state], [{ sink: "copy", value }])).toThrow(
      /^(key|state): copy: \$/,
    );
  }
  expect(() => requireWitness(false, "transport")).toThrow("missing witness: transport");
});

test("secrets do not reach process output or observability in real flows", async () => {
  const home = mkdtempSync(join(tmpdir(), "secret-egress-"));
  const marker = `egress-control-${randomUUID()}`;
  try {
    const child = spawn(
      process.execPath,
      [
        "node_modules/vitest/vitest.mjs",
        "run",
        "--config",
        "src/test/fixtures/secret-egress/vitest.config.ts",
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          TMPDIR: home,
          NO_COLOR: "1",
          CANARY_CONTROL: marker,
        },
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      },
    );
    const stdout: Buffer[] = [],
      stderr: Buffer[] = [],
      report: Buffer[] = [];
    child.stdout!.on("data", (b) => stdout.push(b));
    child.stderr!.on("data", (b) => stderr.push(b));
    child.stdio[3]!.on("data", (b) => report.push(b));
    const [code] = await once(child, "close");
    requireWitness(report.length, "private fixture report");
    const { seeds, failure } = JSON.parse(Buffer.concat(report).toString()) as {
      seeds: Seed[];
      failure?: string;
    };
    const sinks = [
      { sink: "stdout", value: Buffer.concat(stdout) },
      { sink: "stderr", value: Buffer.concat(stderr) },
    ];
    for (const s of sinks) requireWitness(s.value.includes(marker), s.sink);
    assertClean(seeds, sinks);
    if (failure) throw Error(failure);
    requireWitness(code === 0, "child completed");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);
