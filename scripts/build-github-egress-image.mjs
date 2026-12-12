import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [base, image, publicCertificate] = process.argv.slice(2);
if (!base || !image || !publicCertificate)
  throw new Error("Usage: build-github-egress-image.mjs BASE_IMAGE OUTPUT_IMAGE PUBLIC_CA_PEM");
const pem = readFileSync(publicCertificate, "utf8").trim();
if (
  !/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END CERTIFICATE-----$/.test(pem)
)
  throw new Error("Expected one public CA certificate");
const ca = new X509Certificate(pem);
if (!ca.ca) throw new Error("Expected a CA certificate");
const context = mkdtempSync(join(tmpdir(), "mikan-egress-image-"));
try {
  copyFileSync(
    new URL("../deploy/docker/github-egress-trust.Dockerfile", import.meta.url),
    join(context, "Dockerfile"),
  );
  copyFileSync(
    new URL("../deploy/docker/github-egress.gitconfig", import.meta.url),
    join(context, "github-egress.gitconfig"),
  );
  copyFileSync(
    new URL("../deploy/docker/github-egress-gh", import.meta.url),
    join(context, "github-egress-gh"),
  );
  writeFileSync(join(context, "egress-ca.der"), ca.raw);
  execFileSync(
    "docker",
    ["build", "--network=none", "--build-arg", `SANDBOX_IMAGE=${base}`, "-t", image, context],
    { stdio: "inherit" },
  );
} finally {
  rmSync(context, { recursive: true, force: true });
}
