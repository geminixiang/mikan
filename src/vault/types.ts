export interface PublicWorkAdmission {
  current(): boolean;
  verify(): Promise<boolean>;
  signal?: AbortSignal;
}
export interface NoticeDestination {
  platform: string;
  installation: string;
  office: string;
  peer: string;
  thread: string | null;
  occurrence: string;
}
