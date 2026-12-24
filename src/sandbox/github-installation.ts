import { containerEngine } from "./engine.js";
import { githubComputerListener } from "./github-attachment.js";
import { createGithubLeaf } from "./github-leaf.js";
import type { GithubEgressInstallation } from "./types.js";
export function githubEgressInstallation(
  ownerFor: GithubEgressInstallation["ownerFor"],
): GithubEgressInstallation {
  const leaf = createGithubLeaf();
  return { ownerFor, cert: leaf.cert, listen: githubComputerListener(containerEngine(), leaf) };
}
