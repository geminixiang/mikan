export interface TeamAccess {
  installation: string;
  connection: string;
  current(): boolean;
  signal: AbortSignal;
}
export interface TeamGitHubRead extends TeamAccess {
  repository: string;
  view: "readme" | "pulls" | "issues";
}
export interface TeamMetabaseCall extends TeamAccess {
  action: "read" | "sql";
  tool?: string;
  arguments?: Record<string, unknown>;
}
