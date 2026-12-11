import type { ClassifiedRequest, EgressOutcome } from "./proxy.js";

declare const routeBrand: unique symbol;
declare const requestBrand: unique symbol;

export type WorkRoute = Readonly<{ [routeBrand]: true }>;
export type MatchedGitHubRequest = Readonly<{ [requestBrand]: true }>;
export interface MatchedFacts extends ClassifiedRequest {
  bodyDigest: string;
  bodySize: number;
}
export type MatchedGitHubFacts = Readonly<MatchedFacts>;
export type GitHubResponse = Readonly<{ status: number; outcome: EgressOutcome }>;

export type WorkStatus = () => "active" | "closed";
export type GitHubMutationReceipt = Readonly<{ dispatchOnce(): Promise<unknown> }>;
export type AuthorizeGitHubMutation = (
  request: MatchedGitHubRequest,
) => Promise<GitHubMutationReceipt>;
export type IssueReadEffect<Effect> = (request: MatchedGitHubRequest) => Effect;
export type DispatchVerifiedGitHub<Effect> = (
  request: MatchedGitHubRequest,
  effect: Effect,
) => Promise<GitHubResponse>;
export type PinnedGitHubTransport = (
  request: MatchedGitHubRequest,
  authorization: string,
) => Promise<GitHubResponse>;

export type GitHubForwarder<Effect> = Readonly<{
  forward(request: MatchedGitHubRequest, effect: Effect): Promise<GitHubResponse>;
}>;

export type WorkEgress = Readonly<{
  attach(): Promise<WorkRoute>;
  close(): Promise<void>;
}>;

export type LaunchSpec = Readonly<{
  runAsUid: number;
  loopbackProxyPort: number;
  caCertificatePem: string;
  profile: "github-cli-v1";
}>;

export interface WorkEgressBinding<Effect> {
  authorizeMutation: AuthorizeGitHubMutation;
  issueReadEffect: IssueReadEffect<Effect>;
  dispatch: DispatchVerifiedGitHub<Effect>;
}

export type WorkChannel<Effect> = Readonly<{
  describe(request: MatchedGitHubRequest): MatchedGitHubFacts;
  forwarder: GitHubForwarder<Effect>;
  transport: PinnedGitHubTransport;
  open(binding: WorkEgressBinding<Effect>): WorkEgress;
}>;

export interface EgressHost<Effect> {
  workChannel(container: string, workStatus: WorkStatus): WorkChannel<Effect>;
  launchSpec(route: WorkRoute): LaunchSpec;
  recover(): Promise<void>;
  stop(): Promise<void>;
}

interface GuestFile {
  path: string;
  content: string;
  mode: number;
}

export interface GuestProfile {
  env: Record<string, string>;
  pathPrepend: string;
  files: GuestFile[];
}

export interface ContainerFacts {
  id: string;
  capDrop: string[];
  capAdd: string[];
  securityOpt: string[];
  privileged: boolean;
  networkMode: string;
  pidMode: string;
  usernsMode: string;
}

export interface SidecarLaunch {
  container: string;
  containerId: string;
  generation: string;
}

export interface SidecarProcess {
  input: NodeJS.WritableStream;
  output: NodeJS.ReadableStream;
  exited: Promise<void>;
  stop(): void;
}

export interface EgressHostOptions {
  engine: string;
  image: string;
  upstreamCa: string | undefined;
  inspectContainer?: (container: string) => Promise<ContainerFacts>;
  processUids?: (container: string) => Promise<number[]>;
  candidateUid?: () => number;
  launchSidecar?: (launch: SidecarLaunch) => Promise<SidecarProcess>;
  engineCommand?: (args: string[]) => Promise<string>;
  diagnostics?: (code: string) => void;
}
