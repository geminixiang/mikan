import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createContainerExecutionEnv } from "../sandbox/container.js";
import { containerEngine } from "../sandbox/engine.js";
import { helperMount, instanceTransport } from "../sandbox/helper.js";
import { TEST_CONTEXT } from "./tool-api.js";
const engine = containerEngine(),
  image = "docker.io/library/debian:trixie-slim";
const available = spawnSync(engine, ["image", "inspect", image], { stdio: "ignore" }).status === 0;
const mount = `${helperMount.source}:${helperMount.target}:ro`;
function start(name: string, binds: string[]) {
  execFileSync(engine, [
    "run",
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    "--env",
    "PROBE_CONTROL=bootstrap-process-control",
    "--name",
    name,
    "-d",
    ...binds.flatMap((b) => ["-v", b]),
    image,
    "sleep",
    "infinity",
  ]);
}
function instanceId(name: string) {
  return execFileSync(engine, ["inspect", "-f", "{{.Id}}", name], { encoding: "utf8" }).trim();
}
function remove(name: string) {
  execFileSync(engine, ["rm", "-f", name], { stdio: "ignore" });
}
const events = { log: () => {}, end: () => {}, data: (_chunk: Uint8Array) => {} };
test.skipIf(!available)(
  "an instance without the host-owned helper mount is refused before guest execution",
  async () => {
    const name = "mikan-bootstrap-test-" + randomUUID();
    start(name, []);
    try {
      const env = createContainerExecutionEnv({ container: name, engine, cwd: "/" });
      const result = await env.exists("/", TEST_CONTEXT);
      expect(result.ok).toBe(false);
    } finally {
      remove(name);
    }
  },
  30_000,
);
test.skipIf(!available)(
  "the live helper confirms the stdin nonce but no guest cmdline or environ contains it",
  async () => {
    const name = "mikan-bootstrap-test-" + randomUUID(),
      nonce = randomBytes(16).toString("hex");
    start(name, [mount]);
    try {
      const connect = instanceTransport(() => engine, instanceId(name));
      let confirmed = false;
      const transport = await connect(nonce, {
        ...events,
        data: (chunk) => {
          confirmed ||= Buffer.from(chunk).equals(Buffer.from(`PI-ENV ${nonce}\n`));
        },
      });
      try {
        expect(confirmed).toBe(true);
        for (const [file, control] of [
          ["cmdline", helperMount.target],
          ["environ", "PROBE_CONTROL=bootstrap-process-control"],
        ] as const) {
          const captured = execFileSync(engine, [
            "exec",
            name,
            "sh",
            "-c",
            `for f in /proc/[0-9]*/${file}; do cat "$f" 2>/dev/null || :; done`,
          ]);
          expect(captured.includes(control)).toBe(true);
          expect(captured.includes(nonce)).toBe(false);
        }
      } finally {
        transport.close();
      }
      remove(name);
      start(name, [mount]);
      await expect(connect(nonce, events)).rejects.toThrow();
    } finally {
      remove(name);
    }
  },
  30_000,
);
const expanded = { Privileged: false, CapDrop: ["CAP_CHOWN"], CapAdd: [] };
test.each([
  ["missing host configuration", null, "host configuration"],
  ["unverified privilege mode", {}, "privilege mode"],
  ["missing drop list", { Privileged: false }, "capability drop list"],
  ["empty drop list", { Privileged: false, CapDrop: [] }, "all capabilities"],
  [
    "nonempty additions",
    { Privileged: false, CapDrop: ["ALL"], CapAdd: ["example"] },
    "added capabilities",
  ],
  ["changed executable", { Privileged: false, CapDrop: ["ALL"] }, "integrity verification failed"],
  ["podman", expanded, "integrity verification failed", { BoundingCaps: null, EffectiveCaps: [] }],
  [
    "remaining capability",
    expanded,
    "all capabilities",
    { BoundingCaps: ["CAP_CHOWN"], EffectiveCaps: null },
  ],
  [
    "conflicting report",
    { Privileged: false, CapDrop: ["ALL"] },
    "all capabilities",
    { BoundingCaps: null, EffectiveCaps: ["CAP_CHOWN"] },
  ],
  ["incomplete report", expanded, "all capabilities", { EffectiveCaps: [] }],
  ["nerdctl", expanded, "integrity verification failed", {}, "0 0 0 0 0"],
  ["native capability", expanded, "all capabilities", {}, "1 0 0 0 0"],
  ["missing native evidence", expanded, "all capabilities", {}, ""],
] as const)(
  "reports the failed helper check: %s",
  async (...[, hostConfig, reason, fields, native]) => {
    const dir = mkdtempSync(join(tmpdir(), "helper-hash-"));
    const cli = join(dir, "engine");
    const meta = {
      Id: "a".repeat(64),
      Image: "fixture",
      HostConfig: hostConfig,
      ...fields,
      Mounts: [
        { Type: "bind", Source: helperMount.source, Destination: helperMount.target, RW: false },
      ],
    };
    writeFileSync(
      cli,
      [
        "#!/bin/sh",
        'case "$1:$2" in',
        `inspect:--mode=native) echo '${native ?? ""}';;`,
        `inspect:*) echo '${JSON.stringify(meta)}';;`,
        "image:*) echo amd64;;",
        'cp:*) printf replacement > "$3";;',
        "*) exit 1;; esac",
      ].join("\n"),
      { mode: 0o700 },
    );
    try {
      await expect(
        instanceTransport(() => cli, meta.Id)(randomBytes(16).toString("hex"), events),
      ).rejects.toThrow(reason);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
test.skipIf(!available)(
  "a substituted executable mounted over the genuine helper is refused",
  async () => {
    const dir = mkdtempSync(join(homedir(), ".mikan-helper-replacement-")),
      name = "mikan-bootstrap-test-" + randomUUID();
    const arch =
      execFileSync(engine, ["image", "inspect", "--format", "{{.Architecture}}", image], {
        encoding: "utf8",
      }).trim() === "amd64"
        ? "x64"
        : "arm64";
    const replacement = join(dir, "replacement");
    writeFileSync(replacement, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    try {
      start(name, [mount, `${replacement}:${helperMount.target}/pi-env-linux-${arch}/pi-env`]);
      try {
        await expect(
          instanceTransport(() => engine, instanceId(name))(
            randomBytes(16).toString("hex"),
            events,
          ),
        ).rejects.toThrow("read-only host helper mount");
      } finally {
        remove(name);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000,
);
