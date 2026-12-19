import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "mikan-kit-"));
const kit = join(root, "fixture");
const mixin = `schemaVersion: 2
kind: mixin
name: fixture
credentials:
  - service: fixture
    apiKey:
      name: FIXTURE_TOKEN
      proxyManaged: true
      inject:
        - domain: api.example.invalid
          header: Authorization
          format: "Bearer %s"
`;
const allow = `permissions:
  network:
    allow: [api.example.invalid]
`;

try {
  const version = spawnSync("sbx", ["--version"], { encoding: "utf8", timeout: 10000 });
  if (version.status !== 0) throw version.error ?? Error("sbx --version failed");
  console.log(process.platform, process.arch, version.stdout.trim());
  mkdirSync(kit);
  const manifest = join(kit, "spec.yaml");
  function check(label, args, expected) {
    const start = performance.now();
    const result = spawnSync("sbx", ["--no-input", "kit", ...args], {
      encoding: "utf8",
      timeout: 10000,
    });
    if (result.error) throw result.error;
    console.log(
      JSON.stringify({
        label,
        ms: Math.round(performance.now() - start),
        status: result.status,
        diagnostics: result.stderr.trim().replaceAll(root, "<tmp>"),
      }),
    );
    if (expected !== undefined && result.status !== expected) process.exitCode = 1;
  }
  for (const [label, spec, expected] of [
    ["matched", mixin + allow, 0],
    ["missing-allow", mixin],
    ["unknown-field", mixin + "unexpected: true\n", 1],
    ["v3-source", "schemaVersion: 3\nkind: mixin\nname: fixture\n"],
  ]) {
    writeFileSync(manifest, spec);
    check(label, ["validate", kit, "--offline"], expected);
  }
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const privatePath = join(root, "sign.pem");
  const publicPath = join(root, "verify.pem");
  writeFileSync(privatePath, keys.privateKey.export({ type: "pkcs8", format: "pem" }), {
    mode: 0o600,
  });
  writeFileSync(publicPath, keys.publicKey.export({ type: "spki", format: "pem" }));
  writeFileSync(manifest, mixin + allow);
  const verify = ["verify", kit, "--key", publicPath];
  check("sign", ["sign", kit, "--key", privatePath], 0);
  check("verify", verify, 0);
  writeFileSync(manifest, mixin);
  check("changed-permissions", verify, 1);
} finally {
  rmSync(root, { recursive: true, force: true });
}
