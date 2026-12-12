import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

const base = "mikan-sandbox:local-arm64";
function localImage() {
  try {
    execFileSync("docker", ["image", "inspect", base], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
test.skipIf(!localImage())(
  "deployment image trusts only the supplied public egress CA and contains no signing material",
  ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), "egress-ca-"));
    const image = "mikan-ca-test:" + randomUUID();
    onTestFinished(() => {
      try {
        spawnSync("docker", ["image", "rm", image], { stdio: "ignore" });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    const key = join(dir, "private.pem"),
      cert = join(dir, "public.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        key,
        "-out",
        cert,
        "-days",
        "1",
        "-subj",
        "/CN=acme-egress-test",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
      ],
      { stdio: "ignore" },
    );
    const build = () =>
      execFileSync(process.execPath, ["scripts/build-github-egress-image.mjs", base, image, cert], {
        stdio: "pipe",
      });
    build();
    const observed = execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--entrypoint",
        "sh",
        image,
        "-ec",
        `openssl verify -CAfile /etc/ssl/certs/ca-certificates.crt /usr/local/share/ca-certificates/mikan-github-egress.crt; test "$NODE_EXTRA_CA_CERTS" = /etc/ssl/certs/ca-certificates.crt; test ! -e /run/secrets/egress_ca; env; git config --global --list 2>/dev/null || true`,
      ],
      { encoding: "utf8" },
    );
    expect(observed).toContain("mikan-github-egress.crt: OK");
    expect(observed).not.toMatch(/PRIVATE KEY|GH_TOKEN=|GITHUB_TOKEN=|credential\.helper/);
    writeFileSync(cert, Buffer.concat([readFileSync(cert), readFileSync(key)]));
    expect(build).toThrow(/Expected one public CA certificate/);
  },
  30000,
);
