import { listenRelay } from "./computer-relay.js";
import { githubTunnel } from "./github-tunnel.js";
import type { GithubEgressInstallation } from "./types.js";
export function githubComputerListener(
  engine: string,
  leaf: Parameters<typeof githubTunnel>[1],
): GithubEgressInstallation["listen"] {
  return (instance, computer) =>
    listenRelay({
      engine,
      instance,
      signal: computer.signal,
      failed: computer.close,
      listen: 17443,
      accept: githubTunnel(computer, leaf),
    });
}
