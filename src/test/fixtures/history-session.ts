import type { Office, BoundSessionStorage } from "../../office/types.js";
import { storedOfficeRecords } from "../../office/scope.js";
import { installSessionStorage, SessionStore } from "../../sessions/session-store.js";
import { ChatHistorySync, registerThreadSession } from "../../sessions/chat-history-sync.js";
import type {
  ChatHistorySyncOptions,
  ResolveChatSessionScopeOptions,
  SyncChatSessionOptions,
} from "../../runtime/types.js";

interface Source {
  office: Office;
  sessionKey: string;
}
export function withTestSession<T>(
  source: Source,
  run: (storage: BoundSessionStorage) => Promise<T>,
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
        }
      : undefined,
  );
  return enter(receipt, (scope) => run(scope.sessionStorage()));
}
export class FixtureChatHistory {
  private readonly manager;
  constructor(private readonly options: ChatHistorySyncOptions & { now?: () => Date }) {
    this.manager = new ChatHistorySync(options);
  }
  resolveSessionScope(options: Omit<ResolveChatSessionScopeOptions, "storage"> & Source) {
    return withTestSession(options, (storage) =>
      this.manager.resolveSessionScope({ ...options, storage }),
    );
  }
  async resetSession({
    office,
    sessionKey,
    chat,
  }: Source & { chat?: ResolveChatSessionScopeOptions["chat"] }) {
    const records = await chat?.read({ offset: 0, limit: Number.MAX_SAFE_INTEGER });
    const store = await SessionStore.open(office, sessionKey);
    try {
      await store.reset();
      await store.appendCustomEntry("mikan.chat_sync", {
        resetAt: (this.options.now?.() ?? new Date()).toISOString(),
        lastMessageId: records?.at(-1)?.ts,
      });
    } finally {
      await store.close();
    }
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
