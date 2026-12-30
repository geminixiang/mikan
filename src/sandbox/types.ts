import type { GarOwnerFor } from "./gar-computer.js";
import type { materializeWorkspace } from "../office/projection.js";
import type { openGithubComputer, GithubComputerOwner } from "./github-computer.js";
export interface GithubEgressInstallation {
  ownerFor(projection: Parameters<typeof materializeWorkspace>[0]): GithubComputerOwner | undefined;
  cert: Buffer;
  listen(instance: string, computer: ReturnType<typeof openGithubComputer>): Promise<void>;
}
import type { Readable, Writable } from "node:stream";

export interface SandboxConfig {
  image: string;
}

export interface ContainerExecutionEnvOptions {
  cwd: string;
  env?: Record<string, string>;
  ensureReady?: () => Promise<string>;
  markUsed?: () => void;
  guestEnv?: () => Promise<Record<string, string> | undefined>;
  lease?: AbortSignal;
  container: string;
  engine?: string;
}

export type DockerExecFile = (file: string, args: string[]) => Promise<{ stdout: string }>;

export type DesktopStart = "ready" | "outdated-image" | "stopped";

export interface DesktopProcess {
  stdin: Writable | null;
  stdout: Readable | null;
  kill(): unknown;
  once(event: "exit" | "error", listener: () => void): unknown;
}

export interface DesktopStream {
  input: Writable;
  output: Readable;
  process: Pick<DesktopProcess, "once">;
  close(): void;
}

export interface ContainerMount {
  source: string;
  target: string;
  readOnly?: boolean;
}

export interface ResourceLimits {
  cpus?: string;
  memory?: string;
}

export interface SandboxLimitStatus {
  limits?: ResourceLimits;
}

export interface SandboxResourceController {
  setLimits(key: string, limits: ResourceLimits): Promise<SandboxLimitStatus>;
  getLimitStatus(key: string): SandboxLimitStatus;
}

export interface ProvisionOptions {
  projection?: Parameters<typeof materializeWorkspace>[0];
  mounts?: ContainerMount[];
  conversationId?: string;
}

export interface DockerContainerManagerOptions {
  networkPool?: string;
  workspaceRoot?: string;
  githubEgress?: GithubEgressInstallation;
  garOwnerFor?: GarOwnerFor;
  engine?: string;
  limits?: ResourceLimits;
  execFileImpl?: DockerExecFile;
  timeZone?: string;
}
