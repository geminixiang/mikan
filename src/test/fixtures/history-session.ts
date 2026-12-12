import type { Office, BoundSessionStorage } from "../../office/types.js";
import { storedOfficeRecords } from "../../office/scope.js";
import { installSessionStorage } from "../../sessions/session-store.js";
import { ChatHistorySync, registerThreadSession } from "../../sessions/chat-history-sync.js";
import type {
  ChatHistorySyncOptions,
  ResolveChatSessionScopeOptions,
  ResetChatSessionOptions,
  SyncChatSessionOptions,
} from "../../runtime/types.js";

interface Source {
  office: Office;
  sessionKey: string;
}
export function withTestSession<T>(
  source: Source,
  run: (storage: BoundSessionStorage) => Promise<T>,
  reset = false,
) {
  source.office.ensure();
  const receipt = Object.freeze({});
  const enter = storedOfficeRecords(
    source.office.workspace.stateDir,
    installSessionStorage,
  )((candidate) =>
    candidate === receipt
      ? {
          office: source.office.address,
          sessionKey: source.sessionKey,
          resetKey: reset ? source.sessionKey : undefined,
        }
      : undefined,
  );
  return enter(receipt, (scope) => run(scope.sessionStorage()));
}
export class FixtureChatHistory {
  private readonly manager;
  constructor(options: ChatHistorySyncOptions) {
    this.manager = new ChatHistorySync(options);
  }
  resolveSessionScope(options: Omit<ResolveChatSessionScopeOptions, "storage"> & Source) {
    return withTestSession(options, (storage) =>
      this.manager.resolveSessionScope({ ...options, storage }),
    );
  }
  resetSession(options: Omit<ResetChatSessionOptions, "storage"> & Source) {
    return withTestSession(
      options,
      (storage) => this.manager.resetSession({ ...options, storage }),
      true,
    );
  }
  readSessionUpdate(options: Omit<SyncChatSessionOptions, "sessionManager"> & { office?: Office }) {
    return this.manager.readSessionUpdate(options);
  }
  syncSessionManager(options: SyncChatSessionOptions & { office: Office }) {
    return this.manager.syncSessionManager(options);
  }
}
export function registerFixtureThread(options: Source) {
  return withTestSession(options, (storage) =>
    registerThreadSession({ storage, sessionKey: options.sessionKey }),
  );
}
