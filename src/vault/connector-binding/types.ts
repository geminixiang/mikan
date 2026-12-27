export interface TeamGitHubRead {
  installation: string;
  connection: string;
  repository: string;
  view: "readme" | "pulls" | "issues";
  current(): boolean;
  signal: AbortSignal;
}
export interface TeamMetabaseCall {
  installation: string;
  connection: string;
  action: "read" | "sql";
  tool?: string;
  arguments?: Record<string, unknown>;
  current(): boolean;
  signal: AbortSignal;
}
