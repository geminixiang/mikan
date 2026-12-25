export interface TeamGitHubRead {
  installation: string;
  connection: string;
  repository: string;
  view: "readme" | "pulls" | "issues";
  current(): boolean;
  signal: AbortSignal;
}
