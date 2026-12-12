import { X509Certificate, createPrivateKey } from "node:crypto";
import { existsSync } from "node:fs";
import { bindOwnedFiles } from "../infrastructure/owned-files.js";
import { containerEngine } from "./engine.js";
import { githubComputerListener } from "./github-attachment.js";
import type { GithubEgressInstallation } from "./types.js";
export function configuredGithubEgress(
  root: string,
  ownerFor: GithubEgressInstallation["ownerFor"],
): GithubEgressInstallation | undefined {
  if (!existsSync(root)) return;
  const owned = bindOwnedFiles(
    root,
    ["leaf.pem", "leaf-key.pem"].map((ref) => ({ ref, modes: ["read"], maxBytes: 65536 })),
  );
  try {
    const cert = Buffer.from(owned.files.read("leaf.pem") ?? []),
      key = Buffer.from(owned.files.read("leaf-key.pem") ?? []);
    const x = new X509Certificate(cert);
    const names = x.subjectAltName?.split(", ");
    const allowed = [
      "DNS:github.com",
      "DNS:api.github.com",
      "DNS:uploads.github.com",
      "DNS:raw.githubusercontent.com",
    ];
    if (
      x.ca ||
      !names?.includes(allowed[0]!) ||
      !names.includes(allowed[1]!) ||
      names.some((n) => !allowed.includes(n)) ||
      !x.checkPrivateKey(createPrivateKey(key)) ||
      Date.now() < Date.parse(x.validFrom) ||
      Date.now() >= Date.parse(x.validTo)
    )
      throw Error(
        "Install a valid fixed-host GitHub egress leaf certificate and its matching private key.",
      );
    return { ownerFor, listen: githubComputerListener(containerEngine(), { cert, key }) };
  } finally {
    owned.close();
  }
}
