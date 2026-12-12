import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, Models, Usage } from "@earendil-works/pi-ai";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  AssistantEntry,
  ResetEntry,
  CompactionEntry,
  Harness,
  LiveDoc,
  MemoryStorage,
  ProviderDoc,
  ROOT_CONVERSATION_ID,
  ToolResultEntry,
  UsageDoc,
  UserEntry,
  createRegistry,
  defineDoc,
  defineEntry,
  type Conversation,
  type ConversationId,
  type Cursor,
  type EntryRecord,
  type HarnessOptions,
  type HarnessSettings,
  type Registry,
  type Storage,
  type TaskId,
  type ToolExecutionApi,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import { CodemodeStoreDoc } from "@earendil-works/pi-durable/codemode";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Office } from "../office/types.js";
type BoundSessionStorage = Readonly<Record<string, never>>;
import type {
  AttachedSessionHarness,
  ChatHistoryMessageIdentity,
  ImportedSession,
  ImportedSessionEntry,
  SessionHarnessBinding,
  SessionContext,
  SessionEntry,
  SessionHeader,
  TaskFence,
  SessionInspection,
  SessionListing,
  SessionExecution,
  SessionSpend,
  ResponseUsage,
} from "./types.js";
import { loadMcpTools } from "../harness/mcp.js";
import { addUsage, createEmptyUsage, sumUsageState } from "../harness/session.js";
import type { McpServerConfig, McpServerSummary, McpToolsResult } from "../harness/types.js";
import * as log from "../log.js";
import { compactionSummaryOf, wrapCompactionSummary } from "./compaction-summary.js";
import { isThreadSessionKey } from "./session-key.js";
import { continuedRunId } from "../harness/continued-run.js";
import { interruptedSubmissionTask, ownsInvocationTask } from "./interrupted-submission.js";
import { SlotPool } from "./slot-pool.js";
import { errorMessage, isRecord, toJsonValue } from "../unknown-values.js";

const context = BACKGROUND_CONTEXT;
const ENTRY_PAGE_SIZE = 500;

type SessionDocState = Partial<{
  name: string;
  importedUsage: true;
}>;

const SessionDoc = defineDoc<SessionDocState>({
  kind: "mikan.session",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => false,
});

type SessionIndexRecord = { instanceId?: string } & Required<{
  conversationId: number;
  id: string;
  createdAt: number;
}>;

type SessionIndexState = Required<{ sessions: Record<string, SessionIndexRecord> }>;

const SessionIndexDoc = defineDoc<SessionIndexState>({
  kind: "mikan.sessions",
  version: 1,
  scope: "session",
  initial: () => ({ sessions: {} }),
  checkpointWhen: () => false,
});

export function personalToolInvocations() {
  const executing = new AsyncLocalStorage<{
    api: ToolExecutionApi;
    callContext: typeof context;
    open: boolean;
    occurrence: object;
    cleanup: Set<() => Promise<void>>;
  }>();
  return Object.freeze({
    wrap(tool: ToolRegistration): ToolRegistration {
      return {
        ...tool,
        async execute(args, api, callContext) {
          const call = {
            api,
            callContext,
            open: true,
            occurrence: Object.freeze({}),
            cleanup: new Set<() => Promise<void>>(),
          };
          try {
            return await executing.run(call, () => tool.execute(args, api, callContext));
          } finally {
            call.open = false;
            await Promise.all([...call.cleanup].map((close) => close()));
          }
        },
      };
    },
    onInvocationEnd(close: () => Promise<void>) {
      const call = executing.getStore();
      if (!call?.open) throw new Error("No live tool invocation");
      call.cleanup.add(close);
    },
    currentTask() {
      const call = executing.getStore();
      return call?.open ? call.api.taskId : undefined;
    },
    currentOccurrence() {
      const call = executing.getStore();
      return call?.open ? call.occurrence : undefined;
    },
    async proof(signal?: AbortSignal) {
      const call = executing.getStore();
      if (!call?.open) return undefined;
      const { api, callContext } = call;
      return api
        .commit(
          async (tx) => {
            const { run } = await tx.doc(LiveDoc, api.conversationId);
            if (run?.inputs.length !== 1) return undefined;
            const submission = await tx.submission(run.inputs[0]!);
            const workId = submission?.requestId;
            if (!workId || !(await ownsInvocationTask(tx, api.conversationId, workId, api.taskId)))
              return undefined;
            const index = await tx.doc(SessionIndexDoc);
            const records = Object.values(index.sessions).filter(
              (record) => record.conversationId === api.conversationId,
            );
            if (records.length !== 1 || !call.open) return undefined;
            const record = records[0]!;
            return {
              occurrence: call.occurrence,
              workId,
              instance: record.instanceId ?? record.id,
              conversation: api.conversationId,
            };
          },
          signal ? withAbortSignal(signal, callContext) : callContext,
        )
        .catch(() => undefined);
    },
  });
}

const ChatHistoryEntry = defineEntry<Readonly<ChatHistoryMessageIdentity>>("mikan.chat_history");

const CustomSessionEntry = defineEntry<{
  customType: string;
  data: JsonValue;
  timestamp: number;
}>("mikan.custom");

interface BoundSessionHarness {
  binding: SessionHarnessBinding;
  providerSessionId: string;
}

function durableMessage(message: Message): Message {
  const copy: Message = JSON.parse(JSON.stringify(message));
  return copy;
}

function messageTimestamp(message: Message | undefined): number {
  return message && "timestamp" in message && typeof message.timestamp === "number"
    ? message.timestamp
    : 0;
}

function contentText(message: Message | undefined): string {
  if (!message || !("content" in message)) return "";
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function toSessionEntry(record: EntryRecord, sessionId: string): SessionEntry | undefined {
  const id = `${sessionId}:${record.id}`;
  const message = record.model?.[0];
  if (
    UserEntry.is(record) ||
    ChatHistoryEntry.is(record) ||
    AssistantEntry.is(record) ||
    ToolResultEntry.is(record)
  ) {
    if (!message) return undefined;
    return {
      type: "message",
      id,
      timestamp: messageTimestamp(message),
      message,
      history: ChatHistoryEntry.is(record) ? record.data : undefined,
    };
  }
  if (CompactionEntry.is(record)) {
    return {
      type: "compaction",
      id,
      timestamp: messageTimestamp(message),
      summary: (message && compactionSummaryOf(message)) ?? contentText(message),
    };
  }
  if (CustomSessionEntry.is(record)) {
    return {
      type: "custom",
      id,
      timestamp: record.data.timestamp,
      customType: record.data.customType,
      data: record.data.data ?? undefined,
    };
  }
  return undefined;
}

function toSessionEntries(records: readonly EntryRecord[], sessionId: string): SessionEntry[] {
  return records.flatMap((record) => toSessionEntry(record, sessionId) ?? []);
}

async function readRecords(conversation: Conversation): Promise<EntryRecord[]> {
  const records: EntryRecord[] = [];
  let cursor: Parameters<Conversation["entries"]>[2];
  do {
    const page = await conversation.entries({}, ENTRY_PAGE_SIZE, cursor, context);
    records.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  return records.toReversed();
}

async function readContext(conversation: Conversation): Promise<SessionContext> {
  const view = await conversation.context(context);
  const messages: Message[] = view.messages
    .filter((message) => message.role !== "system")
    .map(durableMessage);
  return { messages };
}

function noModels(): Models {
  throw new Error("This harness was opened to read or import sessions and runs no model");
}

function bindModels(models: Models, property: PropertyKey): unknown {
  const value = Reflect.get(models, property, models) as unknown;
  return typeof value === "function" ? value.bind(models) : value;
}

function requestSessionId(options: unknown): string | undefined {
  return isRecord(options) && typeof options.sessionId === "string" ? options.sessionId : undefined;
}

function protectStorageFiles(path: string): void {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(file)) chmodSync(file, 0o600);
  }
}

const REQUEST_METHODS = new Set<PropertyKey>(["streamSimple", "completeSimple"]);

const CONTINUATION_WINDOW_MS = 24 * 60 * 60 * 1000;
const CONTINUATION_BIND_TIMEOUT_MS = 60_000;

export const MAX_OWNED_CONVERSATIONS = 4;

interface PlannedContinuation {
  unbound: Set<ConversationId>;
  pins: readonly TranscriptPin[] | undefined;
  finishing: boolean;
  started: Promise<boolean>;
  start: (resumed: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

function lastWriteMs(path: string): number {
  return Math.max(
    ...[path, `${path}-wal`].map((file) => (existsSync(file) ? statSync(file).mtimeMs : 0)),
  );
}

class OfficeStorage {
  private static readonly pool = new Map<string, Promise<OfficeStorage>>();
  readonly registry: Registry = createRegistry();
  private opened: Harness | undefined;
  private refs = 0;
  private continuation: PlannedContinuation | undefined;
  private readonly bindings = new Map<ConversationId, BoundSessionHarness>();
  private readonly writers = new Set<ConversationId>();
  private readonly ownedSlots = new SlotPool(MAX_OWNED_CONVERSATIONS);
  private readonly owners = new Map<ConversationId, ConversationId>();
  private readonly ownedProviderSessions = new Map<string, ConversationId>();

  private constructor(readonly path: string | null) {}

  get harness(): Harness {
    if (!this.opened) throw new Error("Office session storage is not open");
    return this.opened;
  }

  static async acquire(path: string, keepUnfinished = false): Promise<OfficeStorage> {
    let pending = OfficeStorage.pool.get(path);
    if (!pending) {
      pending = OfficeStorage.openShared(path, keepUnfinished);
      OfficeStorage.pool.set(path, pending);
      pending.catch(() => OfficeStorage.pool.delete(path));
    }
    const storage = await pending;
    storage.refs += 1;
    return storage;
  }

  static async inMemory(): Promise<OfficeStorage> {
    const storage = await OfficeStorage.open(null, new MemoryStorage());
    storage.refs = 1;
    return storage;
  }

  private static async openShared(path: string, keepUnfinished: boolean): Promise<OfficeStorage> {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const storage = await OfficeStorage.open(path, await openNodeSqliteStorage(path));
    protectStorageFiles(path);
    if (!keepUnfinished) await storage.abortUnfinishedWork(() => true);
    return storage;
  }

  async planContinuation(
    continues: (id: ConversationId) => boolean,
    pins?: readonly TranscriptPin[],
  ): Promise<ConversationId[]> {
    const unfinished = await this.unfinishedWork();
    const sessions = new Set(unfinished.map((task) => task.conversationId).filter(continues));
    const kept = new Set(sessions);
    for (const { conversationId } of unfinished) {
      if (kept.has(conversationId)) continue;
      const owner = await this.ownerOf(conversationId);
      if (owner === undefined || !sessions.has(owner)) continue;
      kept.add(conversationId);
      const provider = await this.harness.snapshot(ProviderDoc, conversationId, context);
      this.recordOwned(conversationId, owner, provider?.sessionId);
    }
    await this.abortUnfinishedWork((id) => !kept.has(id));
    if (sessions.size === 0) return [];
    this.refs += 1;
    let start!: (resumed: boolean) => void;
    const started = new Promise<boolean>((resolve) => {
      start = resolve;
    });
    const timer = setTimeout(() => void this.startContinuation(), CONTINUATION_BIND_TIMEOUT_MS);
    this.continuation = {
      unbound: new Set(sessions),
      pins,
      finishing: false,
      started,
      start,
      timer,
    };
    return [...sessions];
  }

  private recordOwned(
    child: ConversationId,
    owner: ConversationId,
    providerSessionId: string | undefined,
  ): void {
    this.owners.set(child, owner);
    if (providerSessionId !== undefined) this.ownedProviderSessions.set(providerSessionId, child);
  }

  private bindingOf(id: ConversationId | undefined): SessionHarnessBinding | undefined {
    if (id === undefined) return undefined;
    return (this.bindings.get(id) ?? this.bindings.get(this.owners.get(id) ?? id))?.binding;
  }

  private async ownerOf(id: ConversationId): Promise<ConversationId | undefined> {
    const conversation = await this.harness.conversation(id, context);
    if (!conversation) return undefined;
    const watch = await conversation.watch(context);
    try {
      return watch.value.conversation.owner?.conversationId;
    } finally {
      await watch.stop();
    }
  }

  async continueConversation(id: ConversationId, pin?: TranscriptPin): Promise<boolean> {
    const planned = this.continuation;
    if (!planned) {
      if (pin) return false;
      this.harness.resume();
      return true;
    }
    if (pin && !planned.pins?.includes(pin)) return false;
    if (!planned.finishing) {
      planned.unbound.delete(id);
      if (!planned.unbound.size) await this.startContinuation();
    }
    return planned.started;
  }
  async whenContinued(): Promise<void> {
    await this.continuation?.started;
  }
  private async startContinuation(): Promise<void> {
    const planned = this.continuation;
    if (!planned || planned.finishing) return;
    planned.finishing = true;
    clearTimeout(planned.timer);
    let resumed = false;
    try {
      if (planned.pins) {
        const pins = planned.pins;
        if (planned.unbound.size) return;
        resumed = await this.harness.commit(async (tx) => {
          for (const pin of pins) if (!(await matchesTranscriptPin(tx, pin))) return false;
          this.harness.resume();
          return true;
        }, context);
      } else {
        if (planned.unbound.size) {
          log.logWarning(
            `Aborting ${planned.unbound.size} interrupted runs that were not continued in time`,
          );
          await this.abortUnfinishedWork((id) => planned.unbound.has(id));
        }
        this.harness.resume();
        resumed = true;
      }
    } finally {
      this.continuation = undefined;
      planned.start(resumed);
      await this.release();
    }
  }

  private static async open(path: string | null, backend: Storage): Promise<OfficeStorage> {
    const storage = new OfficeStorage(path);
    storage.opened = await Harness.open(backend, storage.harnessOptions(), context);
    return storage;
  }

  private harnessOptions(): HarnessOptions {
    const latest = (): SessionHarnessBinding | undefined =>
      [...this.bindings.values()].at(-1)?.binding;
    const fallback = (): Models => {
      const models = latest()?.models;
      if (!models) throw new Error("Session has no model binding; start a run to use the model");
      return models;
    };
    const models = new Proxy({} as Models, {
      get: (_target, property) => {
        if (!REQUEST_METHODS.has(property)) return bindModels(fallback(), property);
        return (...args: unknown[]) => {
          const sessionId = requestSessionId(args[2]);
          const binding =
            [...this.bindings.values()].find((bound) => bound.providerSessionId === sessionId)
              ?.binding ??
            this.bindingOf(
              sessionId === undefined ? undefined : this.ownedProviderSessions.get(sessionId),
            );
          if (!binding) throw new Error("Provider request has no active session binding");
          const target = binding.requestModels ?? binding.models;
          const method = Reflect.get(target, property, target) as (...input: unknown[]) => unknown;
          return method.apply(target, args);
        };
      },
    });
    const settings = (): HarnessSettings | undefined => latest()?.settings;
    return {
      models: () => models,
      identity: { attribution: null },
      registry: this.registry,
      settings: {
        extensions: [],
        get stream() {
          return settings()?.stream;
        },
        get retry() {
          return settings()?.retry;
        },
        get compaction() {
          return settings()?.compaction;
        },
        get toolExecution() {
          return settings()?.toolExecution;
        },
        get steeringMode() {
          return settings()?.steeringMode;
        },
        get followUpMode() {
          return settings()?.followUpMode;
        },
      },
      env: (target, envContext) => this.bindingOf(target.conversationId)?.env?.(target, envContext),
      conversationCreated: async (tx, conversation) => {
        if (!conversation.owner) return;
        const { sessionId } = await tx.doc(ProviderDoc, conversation.id);
        this.recordOwned(conversation.id, conversation.owner.conversationId, sessionId);
      },
      onReport: (error) => {
        const report = latest()?.onReport;
        if (report) report(error);
        else log.logWarning("Durable harness report", errorMessage(error));
      },
    };
  }

  private async unfinishedWork(): Promise<Array<{ id: TaskId; conversationId: ConversationId }>> {
    const { tasks } = await this.harness.inspect(context);
    return tasks
      .filter(
        (task) => !task.record.owner && !task.record.background && !task.record.abortRequested,
      )
      .map((task) => ({ id: task.record.id, conversationId: task.record.conversationId }));
  }

  private async abortUnfinishedWork(aborts: (id: ConversationId) => boolean): Promise<void> {
    const unfinished = (await this.unfinishedWork()).filter((task) => aborts(task.conversationId));
    if (unfinished.length === 0) return;
    log.logWarning(
      `Aborting ${unfinished.length} durable tasks left unfinished by a previous process`,
    );
    for (const task of unfinished) await this.harness.abortTask(task.id, context);
  }

  async index(): Promise<Readonly<Record<string, SessionIndexRecord>>> {
    return (await this.harness.snapshot(SessionIndexDoc, context))?.sessions ?? {};
  }

  claimWriter(conversationId: ConversationId, key: string): void {
    if (this.writers.has(conversationId)) {
      throw new Error(`Session already has an active writer: ${key}`);
    }
    this.writers.add(conversationId);
  }

  releaseWriter(conversationId: ConversationId): void {
    this.writers.delete(conversationId);
  }

  async bind(conversationId: ConversationId, binding: SessionHarnessBinding): Promise<string> {
    if (this.bindings.has(conversationId)) {
      throw new Error("Session already has an attached harness");
    }
    const providerSessionId =
      (await this.harness.snapshot(ProviderDoc, conversationId, context))?.sessionId ??
      (await this.harness.commit(
        async (tx) => (await tx.doc(ProviderDoc, conversationId)).sessionId,
        context,
      ));
    this.bindings.set(conversationId, { binding, providerSessionId });
    return providerSessionId;
  }

  unbind(conversationId: ConversationId): void {
    this.bindings.delete(conversationId);
  }

  acquireOwnedSlot(signal?: AbortSignal): Promise<() => void> {
    return this.ownedSlots.acquire(signal);
  }

  async release(): Promise<void> {
    this.refs -= 1;
    if (this.refs > 0) return;
    if (this.path !== null) OfficeStorage.pool.delete(this.path);
    await this.harness.close(context);
  }
}

async function readExecution(
  storage: OfficeStorage,
  conversationId: ConversationId,
): Promise<SessionExecution> {
  const live = await storage.harness.snapshot(LiveDoc, conversationId, context);
  return { open: live?.run !== undefined };
}

function writeSessionIndex(tx: Tx, key: string, record: SessionIndexRecord): Promise<void> {
  return tx.doc(SessionIndexDoc).then((doc) => {
    doc.sessions[key] = record;
  });
}

async function lookupSession(
  storage: OfficeStorage,
  key: string,
): Promise<{ conversation: Conversation; record: SessionIndexRecord } | undefined> {
  const record = (await storage.index())[key];
  if (!record) return undefined;
  const conversation = await storage.harness.conversation(
    record.conversationId as ConversationId,
    context,
  );
  return conversation ? { conversation, record } : undefined;
}

async function createSession(
  storage: OfficeStorage,
  key: string,
): Promise<{ conversation: Conversation; record: SessionIndexRecord }> {
  let record: SessionIndexRecord | undefined;
  const init = async (tx: Tx, conversationId: ConversationId) => {
    record = { conversationId, id: randomUUID(), createdAt: Date.now() };
    await writeSessionIndex(tx, key, record);
  };
  const conversation = isThreadSessionKey(key)
    ? await storage.harness.createConversation({ ownership: { kind: "ownerless" }, init }, context)
    : await storage.harness.root(context, { init });
  if (!record) {
    record = { conversationId: conversation.id, id: randomUUID(), createdAt: Date.now() };
    const created = record;
    await conversation.commit((tx) => writeSessionIndex(tx, key, created), context);
  }
  return { conversation, record };
}

async function parentSessionId(
  storage: OfficeStorage,
  conversationId: ConversationId,
): Promise<string | undefined> {
  const parent = await storage.harness.commit(
    async (tx) => (await tx.conversation(conversationId))?.parent,
    context,
  );
  if (!parent) return undefined;
  const records = Object.values(await storage.index());
  return records.find((record) => record.conversationId === parent.conversationId)?.id;
}

const EARLIER_SESSION_PREFIX = "earlier:";

export function earlierSessionKey(sessionId: string): string {
  return `${EARLIER_SESSION_PREFIX}${sessionId}`;
}

export function isEarlierSessionKey(key: string): boolean {
  return key.startsWith(EARLIER_SESSION_PREFIX);
}

async function appendSessionEntry(
  tx: Tx,
  conversationId: ConversationId,
  entry: ImportedSessionEntry,
): Promise<EntryRecord> {
  switch (entry.type) {
    case "message": {
      const model = [durableMessage(entry.message)];
      if (entry.history !== undefined) {
        if (entry.message.role !== "user") {
          throw new Error("Chat history must enter as an attributed user message");
        }
        return tx.appendEntry(ChatHistoryEntry, conversationId, { model, data: entry.history });
      }
      switch (entry.message.role) {
        case "user":
          return tx.appendEntry(UserEntry, conversationId, { model });
        case "assistant":
          return tx.appendEntry(AssistantEntry, conversationId, { model });
        case "toolResult":
          return tx.appendEntry(ToolResultEntry, conversationId, {
            model,
            data: { diagnostics: [] },
          });
        default:
          throw new Error("Only user, assistant, and tool result messages enter a session");
      }
    }
    case "compaction":
      return tx.appendEntry(CompactionEntry, conversationId, {
        model: [
          {
            role: "user",
            content: [{ type: "text", text: wrapCompactionSummary(entry.summary) }],
            timestamp: entry.timestamp,
          },
        ],
        data: { reason: "manual" },
        head: "self",
      });
    case "custom":
      return tx.appendEntry(CustomSessionEntry, conversationId, {
        data: {
          customType: entry.customType,
          data: toJsonValue(entry.data),
          timestamp: entry.timestamp,
        },
      });
  }
}

export async function importOfficeSessions(
  path: string,
  sessions: readonly ImportedSession[],
): Promise<void> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const harness = await Harness.open(
    await openNodeSqliteStorage(path),
    { models: noModels, registry: createRegistry(), settings: { extensions: [] } },
    context,
  );
  try {
    for (const session of sessions) {
      const init = async (tx: Tx, conversationId: ConversationId) => {
        for (const entry of session.entries) await appendSessionEntry(tx, conversationId, entry);
        if (session.name) (await tx.doc(SessionDoc, conversationId)).name = session.name;
        await writeSessionIndex(tx, session.key, {
          conversationId,
          id: session.id,
          createdAt: session.createdAt,
        });
      };
      if (session.root) await harness.root(context, { init });
      else await harness.createConversation({ ownership: { kind: "ownerless" }, init }, context);
    }
  } finally {
    await harness.close(context);
  }
  protectStorageFiles(path);
}

export async function backfillImportedUsage(path: string, dryRun: boolean): Promise<number> {
  const harness = await Harness.open(
    await openNodeSqliteStorage(path),
    { models: noModels, registry: createRegistry(), settings: { extensions: [] } },
    context,
  );
  try {
    let backfilled = 0;
    let cursor: Cursor | undefined;
    do {
      const page = await harness.commit((tx) => tx.scanConversations({}, 100, cursor), context);
      for (const conversation of page.items) {
        const imported = await importedUsage(harness, conversation.id);
        if (imported.size === 0) continue;
        backfilled += 1;
        if (!dryRun) await recordImportedUsage(harness, conversation.id, imported);
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return backfilled;
  } finally {
    await harness.close(context);
  }
}

async function importedUsage(
  harness: Harness,
  conversationId: ConversationId,
): Promise<Map<string, Usage>> {
  const byModel = new Map<string, Usage>();
  if ((await harness.snapshot(SessionDoc, conversationId, context))?.importedUsage) return byModel;
  let cursor: Cursor | undefined;
  do {
    const page = await harness.commit(
      (tx) => tx.scanEntries({ conversationId }, ENTRY_PAGE_SIZE, cursor),
      context,
    );
    for (const record of page.items) {
      const message = record.model?.[0];
      if (
        record.conversationId !== conversationId ||
        record.byTaskId !== undefined ||
        !AssistantEntry.is(record) ||
        !recordsUsage(message)
      ) {
        continue;
      }
      const key = `${message.provider}/${message.model}`;
      const total = byModel.get(key) ?? createEmptyUsage();
      addUsage(total, message.usage);
      byModel.set(key, total);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return byModel;
}

function recordsUsage(message: Message | undefined): message is AssistantMessage {
  return message?.role === "assistant" && isRecord(message.usage);
}

async function recordImportedUsage(
  harness: Harness,
  conversationId: ConversationId,
  imported: ReadonlyMap<string, Usage>,
): Promise<void> {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(SessionDoc, conversationId);
    if (doc.importedUsage) return;
    const ledger = await tx.doc(UsageDoc, conversationId);
    for (const [key, usage] of imported) {
      const merged = createEmptyUsage();
      const recorded = ledger.models[key];
      if (recorded) addUsage(merged, recorded);
      addUsage(merged, usage);
      ledger.models[key] = merged;
    }
    doc.importedUsage = true;
  }, context);
}

class CachedSessionInspection implements SessionInspection {
  constructor(
    private readonly header: SessionHeader,
    private readonly entries: SessionEntry[],
    private readonly name: string | undefined,
    private readonly sessionContext: SessionContext,
  ) {}

  getHeader(): SessionHeader {
    return structuredClone(this.header);
  }

  async getEntries(): Promise<SessionEntry[]> {
    return structuredClone(this.entries);
  }

  async getSessionName(): Promise<string | undefined> {
    return this.name;
  }

  async buildSessionContext(): Promise<SessionContext> {
    return structuredClone(this.sessionContext);
  }
}

async function admitted(
  storage: OfficeStorage,
  conversationId: ConversationId,
  requestId: string,
): Promise<boolean> {
  const submission = await storage.harness.commit(
    (tx) => tx.submissionByRequest(conversationId, requestId),
    context,
  );
  return submission !== undefined;
}

async function withOfficeStorage<T>(
  office: Pick<Office, "sessionsPath">,
  read: (storage: OfficeStorage) => Promise<T>,
): Promise<T> {
  const storage = await OfficeStorage.acquire(office.sessionsPath);
  try {
    return await read(storage);
  } finally {
    await storage.release();
  }
}

const viewerOrigins = new WeakMap<
  object,
  { sessionsPath: string; key: string; instance: string; currentFile(): boolean }
>();
function viewerOrigin(sessionsPath: string, key: string, instance: string) {
  const issued = Object.freeze({});
  const file = statSync(sessionsPath, { bigint: true });
  viewerOrigins.set(issued, {
    sessionsPath,
    key,
    instance,
    currentFile() {
      const now = statSync(sessionsPath, { bigint: true, throwIfNoEntry: false });
      return now?.dev === file.dev && now.ino === file.ino;
    },
  });
  return issued;
}
interface RegisteredFork {
  readonly parentInstance: string;
  readonly entryId: string;
}
const sessionFiles = new AsyncLocalStorage<{
  forkPoint?: () => RegisteredFork | undefined;
  handle: BoundSessionStorage;
  existing: (
    resetKey?: string,
    key?: string,
    work?: string,
    initialize?: true,
  ) => string | undefined;
  resetClaimed: boolean;
}>();
export function installSessionStorage<T>(
  handle: BoundSessionStorage,
  existing: (
    resetKey?: string,
    key?: string,
    work?: string,
    initialize?: true,
  ) => string | undefined,
  execute: () => T,
  forkPoint?: () => RegisteredFork | undefined,
): T {
  return sessionFiles.run({ handle, existing, resetClaimed: false, forkPoint }, execute);
}
function sessionDatabase(
  handle: BoundSessionStorage,
  resetKey?: string,
  key?: string,
  work?: string,
  initialize?: true,
) {
  const active = sessionFiles.getStore();
  if (!active || active.handle !== handle)
    throw new Error("Session storage is outside the admitted work");
  return active.existing(resetKey, key, work, initialize);
}

interface TranscriptPin {
  storage: OfficeStorage;
  sessionKey: string;
  instance: string;
  conversation: ConversationId;
  task: TaskId;
}
const transcriptPins = new WeakMap<object, TranscriptPin>();
const resumedTranscripts = new WeakSet<TranscriptPin>();
async function pinnedTask(tx: Tx, conversation: ConversationId) {
  const { run } = await tx.doc(LiveDoc, conversation);
  if (!run) return;
  const task = await tx.task(run.taskId);
  if (
    task &&
    task.conversationId === conversation &&
    !task.owner &&
    !task.background &&
    !task.abortRequested &&
    task.state.status !== "terminal" &&
    task.state.status !== "completing"
  )
    return task.id;
  return undefined;
}
async function matchesTranscriptPin(tx: Tx, pin: TranscriptPin) {
  const record = (await tx.doc(SessionIndexDoc)).sessions[pin.sessionKey];
  return (
    record?.conversationId === pin.conversation &&
    (record.instanceId ?? record.id) === pin.instance &&
    (await pinnedTask(tx, pin.conversation)) === pin.task
  );
}
function currentPin(pin: TranscriptPin) {
  return pin.storage.harness.commit((tx) => matchesTranscriptPin(tx, pin), context);
}
export function interruptedTranscripts(lookup: (ref: object) => Office | undefined) {
  return async function* read(ref: object) {
    if (arguments.length !== 1) return;
    const office = lookup(ref);
    if (
      !office ||
      !existsSync(office.sessionsPath) ||
      Date.now() - lastWriteMs(office.sessionsPath) > CONTINUATION_WINDOW_MS
    )
      return;
    const storage = await OfficeStorage.acquire(office.sessionsPath, true);
    try {
      const pins = await storage.harness.commit(async (tx) => {
        const snapshot: TranscriptPin[] = [];
        for (const [sessionKey, record] of Object.entries(
          (await tx.doc(SessionIndexDoc)).sessions,
        )) {
          const conversation = record.conversationId as ConversationId,
            task = await pinnedTask(tx, conversation);
          if (task)
            snapshot.push({
              storage,
              sessionKey,
              instance: record.instanceId ?? record.id,
              conversation,
              task,
            });
        }
        return snapshot;
      }, context);
      if (!pins.length) return;
      const ids = new Set(pins.map((p) => p.conversation));
      const planned = await storage.planContinuation((id) => ids.has(id), pins);
      for (const facts of pins) {
        if (!planned.includes(facts.conversation)) continue;
        const pin = Object.freeze({});
        transcriptPins.set(pin, facts);
        const { sessionKey, instance, conversation, task } = facts;
        yield {
          address: Object.freeze({ ...office.address }),
          sessionKey,
          id: continuedRunId(sessionKey),
          requestId: JSON.stringify([
            "slack-startup",
            office.key,
            sessionKey,
            instance,
            conversation,
            task,
          ]),
          pin,
          resumed: () => resumedTranscripts.has(facts),
          current: async (handle: BoundSessionStorage) => {
            const path = sessionDatabase(handle, undefined, sessionKey);
            if (!path || path !== office.sessionsPath) return false;
            const active = await OfficeStorage.acquire(path, true);
            try {
              return active === storage && (await currentPin(facts));
            } finally {
              await active.release();
            }
          },
        };
      }
    } finally {
      await storage.release();
    }
  };
}
export class SessionStore implements SessionInspection {
  private mcp: McpToolsResult | undefined;
  private mutationTail: Promise<void> = Promise.resolve();
  private closePromise: Promise<void> | undefined;
  private closed = false;
  private bound = false;

  private constructor(
    private readonly storage: OfficeStorage,
    private readonly conversation: Conversation,
    private readonly header: SessionHeader,
  ) {}

  static open(office: Office, key: string): Promise<SessionStore> {
    return SessionStore.openOrCreate(office.sessionsPath, key, (storage) =>
      createSession(storage, key),
    );
  }

  private static async openOrCreate(
    path: string,
    key: string,
    create: (
      storage: OfficeStorage,
    ) => Promise<{ conversation: Conversation; record: SessionIndexRecord }>,
  ): Promise<SessionStore> {
    const storage = await OfficeStorage.acquire(path);
    try {
      const session = (await lookupSession(storage, key)) ?? (await create(storage));
      storage.claimWriter(session.conversation.id, key);
      return new SessionStore(storage, session.conversation, {
        id: session.record.id,
        createdAt: session.record.createdAt,
        parentSessionId: await parentSessionId(storage, session.conversation.id),
      });
    } catch (error) {
      await storage.release();
      throw error;
    }
  }

  static async sessionEntries(office: Office, key: string): Promise<SessionEntry[] | undefined> {
    if (!existsSync(office.sessionsPath)) return undefined;
    return withOfficeStorage(office, async (storage) => {
      const session = await lookupSession(storage, key);
      if (!session) return undefined;
      return toSessionEntries(await readRecords(session.conversation), session.record.id);
    });
  }

  static async forkRegistered(handle: BoundSessionStorage, key: string, point: RegisteredFork) {
    if (!key || !point) throw new Error("Missing admitted fork");
    const { parentInstance, entryId } = point;
    function current() {
      const path = sessionDatabase(handle, undefined, key);
      const registered = sessionFiles.getStore()?.forkPoint?.();
      if (
        !registered ||
        registered.parentInstance !== parentInstance ||
        registered.entryId !== entryId
      )
        throw new Error("Foreign transcript fork");
      return path;
    }
    const path = current();
    if (!path) return false;
    const storage = await OfficeStorage.acquire(path, true);
    try {
      const index = await storage.index();
      if (Object.hasOwn(index, key)) return false;
      const parents = Object.entries(index).filter(
        ([, record]) => (record.instanceId ?? record.id) === parentInstance,
      );
      if (parents.length !== 1) return false;
      const [parentKey, parent] = parents[0]!;
      const conversation = await storage.harness.conversation(
        parent.conversationId as ConversationId,
        context,
      );
      if (!conversation) return false;
      const at = (await readRecords(conversation)).find(
        (record) => `${parent.id}:${record.id}` === entryId,
      )?.id;
      if (at === undefined) return false;
      current();
      await conversation.fork(
        at,
        {
          ownership: { kind: "ownerless" },
          init: async (tx, conversationId) => {
            const { sessions } = await tx.doc(SessionIndexDoc);
            const original = sessions[parentKey];
            current();
            if (
              !original ||
              original.conversationId !== parent.conversationId ||
              (original.instanceId ?? original.id) !== parentInstance ||
              Object.hasOwn(sessions, key)
            )
              throw new Error("Transcript fork changed");
            sessions[key] = { conversationId, id: randomUUID(), createdAt: Date.now() };
          },
        },
        context,
      );
      return true;
    } finally {
      await storage.release();
    }
  }

  static async forkRun(
    office: Office,
    key: string,
    parentKey: string,
    entryId: string,
    entries: readonly ImportedSessionEntry[],
  ): Promise<boolean> {
    return withOfficeStorage(office, async (storage) => {
      if ((await storage.index())[key]) return false;
      const parent = await lookupSession(storage, parentKey);
      if (!parent) return false;
      const prefix = `${parent.record.id}:`;
      if (!entryId.startsWith(prefix)) return false;
      const records = await readRecords(parent.conversation);
      const at = records.find((record) => `${prefix}${record.id}` === entryId)?.id;
      if (at === undefined) return false;
      await parent.conversation.fork(
        at,
        {
          ownership: { kind: "ownerless" },
          init: async (tx, conversationId) => {
            for (const entry of entries) await appendSessionEntry(tx, conversationId, entry);
            await writeSessionIndex(tx, key, {
              conversationId,
              id: randomUUID(),
              createdAt: Date.now(),
            });
          },
        },
        context,
      );
      return true;
    });
  }

  static async inMemory(): Promise<SessionStore> {
    const storage = await OfficeStorage.inMemory();
    const conversation = await storage.harness.root(context);
    return new SessionStore(storage, conversation, { id: randomUUID(), createdAt: Date.now() });
  }

  static async receiptSubmission(handle: BoundSessionStorage, key: string, request: string) {
    if (!key || !request) throw new Error("Missing Slack submission binding");
    const path = sessionDatabase(handle, undefined, key);
    if (!path) return undefined;
    const storage = await OfficeStorage.acquire(path, true);
    try {
      const row = (await storage.index())[key];
      const result = row
        ? {
            instance: row.instanceId ?? row.id,
            admitted: await admitted(storage, row.conversationId as ConversationId, request),
          }
        : undefined;
      sessionDatabase(handle, undefined, key);
      return result;
    } finally {
      await storage.release();
    }
  }
  static async historyExists(handle: BoundSessionStorage, key: string) {
    if (!key) throw new Error("Missing admitted session");
    const path = sessionDatabase(handle, undefined, key);
    if (!path) return false;
    const storage = await OfficeStorage.acquire(path, true);
    try {
      const index = await storage.index();
      sessionDatabase(handle, undefined, key);
      return index[key] !== undefined;
    } finally {
      await storage.release();
    }
  }
  static async bootstrapHistory(
    handle: BoundSessionStorage,
    key: string,
    entries: readonly ImportedSessionEntry[],
  ) {
    const path = sessionDatabase(handle, undefined, key, undefined, true);
    if (!path) throw new Error("Missing history bootstrap admission");
    let created = false;
    const session = await SessionStore.openOrCreate(path, key, (storage) => {
      sessionDatabase(handle, undefined, key, undefined, true);
      created = true;
      return createSession(storage, key);
    });
    try {
      sessionDatabase(handle, undefined, key);
      if (created) await session.appendEntries(entries);
    } finally {
      await session.close();
    }
  }
  static bindReset(
    handle: BoundSessionStorage,
    key: string,
    marker: { resetAt: string; lastMessageId?: string } = { resetAt: new Date().toISOString() },
  ) {
    if (typeof key !== "string" || !key) throw new Error("Reset requires the admitted session");
    sessionDatabase(handle, key);
    const binding = sessionFiles.getStore()!;
    if (binding.resetClaimed) throw new Error("Reset already claimed");
    binding.resetClaimed = true;
    let used = false;
    return async () => {
      if (used) throw new Error("Reset already used");
      used = true;
      const path = sessionDatabase(handle, key);
      if (!path) throw new Error("Missing reset admission");
      const session = await SessionStore.openOrCreate(path, key, (storage) =>
        createSession(storage, key),
      );
      try {
        sessionDatabase(handle, key);
        await session.reset();
        await session.appendCustomEntry("mikan.chat_sync", marker);
      } finally {
        await session.close();
      }
    };
  }

  static async whileCheckingInterruption(handle: BoundSessionStorage, run: () => Promise<void>) {
    const path = sessionDatabase(handle);
    if (!path) return;
    const storage = await OfficeStorage.acquire(path, true);
    try {
      sessionDatabase(handle);
      await run();
    } finally {
      await storage.release();
    }
  }

  static async settledAnswer(handle: BoundSessionStorage, key: string, work: string) {
    const path = sessionDatabase(handle, undefined, key, work);
    if (!path) return undefined;
    const storage = await OfficeStorage.acquire(path, true);
    try {
      sessionDatabase(handle, undefined, key, work);
      const pin = await storage.harness.commit(async (tx) => {
        const record = (await tx.doc(SessionIndexDoc)).sessions[key];
        if (!record) return undefined;
        const conversation = record.conversationId as ConversationId;
        const submitted = await tx.submissionByRequest(conversation, work);
        if (submitted?.type !== "input" || submitted.status !== "done") return undefined;
        return {
          instance: record.instanceId ?? record.id,
          conversation,
          entryId: `${record.id}:${submitted.answer}`,
        };
      }, context);
      sessionDatabase(handle, undefined, key, work);
      return pin;
    } finally {
      await storage.release();
    }
  }

  static async engineRegistration(
    handle: BoundSessionStorage,
    key: string,
    interruptedWork?: string,
  ) {
    if (!key) throw new Error("Missing session key");
    const path = sessionDatabase(handle, undefined, key, interruptedWork);
    if (!path) return undefined;
    const storage = await OfficeStorage.acquire(path, true);
    try {
      sessionDatabase(handle);
      const registration = await storage.harness.commit(async (tx) => {
        const record = (await tx.doc(SessionIndexDoc)).sessions[key];
        if (!record) return undefined;
        const conversation = record.conversationId as ConversationId;
        if (
          interruptedWork !== undefined &&
          (await interruptedSubmissionTask(tx, conversation, interruptedWork)) === undefined
        )
          return undefined;
        return { instance: record.instanceId ?? record.id, conversation };
      }, context);
      sessionDatabase(handle);
      return registration;
    } finally {
      await storage.release();
    }
  }

  static async admittedViewer(handle: BoundSessionStorage, key: string) {
    const engine = await SessionStore.engineRegistration(handle, key);
    const path = sessionDatabase(handle, undefined, key);
    return engine && path ? viewerOrigin(path, key, engine.instance) : undefined;
  }
  async captureSessionViewer() {
    if (!this.storage.path) return undefined;
    const item = Object.entries(await this.storage.index()).find(
      ([, r]) => r.conversationId === this.conversation.id,
    );
    return item
      ? viewerOrigin(this.storage.path, item[0], item[1].instanceId ?? item[1].id)
      : undefined;
  }
  static connectVerifiedViewers<L extends object>(
    verify: (link: L) => { office?: Office; origin?: object; sessionKey: string } | undefined,
  ) {
    return function bind(link: L) {
      const issued = verify(link);
      if (arguments.length !== 1 || !issued) throw new Error("Unverified session link");
      const { sessionKey: key } = issued;
      const pin = issued.origin && viewerOrigins.get(issued.origin);
      if (issued.origin && (!pin || pin.key !== key))
        throw new Error("Unverified session instance");
      const source = pin || issued.office;
      if (!source) throw new Error("Missing session instance");
      const office = source;
      async function instance() {
        if ((pin && !pin.currentFile()) || !existsSync(office.sessionsPath)) return undefined;
        return withOfficeStorage(office, async (storage) => {
          const row = (await storage.index())[key];
          return row && (row.instanceId ?? row.id);
        });
      }
      const captured = pin ? pin.instance : instance().catch(() => undefined);
      async function current() {
        const initial = await captured;
        return (
          verify(link) === issued &&
          initial !== undefined &&
          initial === (await instance()) &&
          verify(link) === issued
        );
      }
      return {
        current,
        async inspect() {
          if (!(await current())) return undefined;
          const snapshot = await SessionStore.inspectTranscript(office, key, true);
          return (await current()) ? snapshot : undefined;
        },
      };
    };
  }
  static async exists(office: Office, key: string): Promise<boolean> {
    if (!existsSync(office.sessionsPath)) return false;
    return withOfficeStorage(office, async (storage) => (await storage.index())[key] !== undefined);
  }

  static async hasRequest(office: Office, key: string, requestId: string): Promise<boolean> {
    if (!existsSync(office.sessionsPath)) return false;
    return withOfficeStorage(office, async (storage) => {
      const session = await lookupSession(storage, key);
      return session !== undefined && admitted(storage, session.conversation.id, requestId);
    });
  }

  hasRequest(requestId: string): Promise<boolean> {
    return admitted(this.storage, this.conversation.id, requestId);
  }

  static async list(office: Office): Promise<SessionListing[]> {
    if (!existsSync(office.sessionsPath)) return [];
    return withOfficeStorage(office, async (storage) => {
      const index = await storage.index();
      const byConversation = new Map(
        Object.values(index).map((record) => [record.conversationId, record.id]),
      );
      return Promise.all(
        Object.entries(index).map(async ([key, record]) => {
          const parent = await storage.harness.commit(
            async (tx) => (await tx.conversation(record.conversationId as ConversationId))?.parent,
            context,
          );
          const parentId = parent ? byConversation.get(parent.conversationId) : undefined;
          return {
            key,
            id: record.id,
            createdAt: record.createdAt,
            root: record.conversationId === ROOT_CONVERSATION_ID,
            parentSessionId: parentId,
            forkEntryId: parent && parentId ? `${parentId}:${parent.at}` : undefined,
          };
        }),
      );
    });
  }

  static inspect(office: Office, key: string) {
    return SessionStore.inspectTranscript(office, key, false);
  }
  private static async inspectTranscript(
    office: Pick<Office, "sessionsPath">,
    key: string,
    onlyCurrentInstance: boolean,
  ): Promise<SessionInspection | undefined> {
    if (!existsSync(office.sessionsPath)) return undefined;
    return withOfficeStorage(office, async (storage) => {
      const session = await lookupSession(storage, key);
      if (!session) return undefined;
      const { conversation, record } = session;
      const name = (await storage.harness.snapshot(SessionDoc, conversation.id, context))?.name;
      const records = await readRecords(conversation);
      const start = onlyCurrentInstance
        ? records.findLastIndex((entry) => ResetEntry.is(entry)) + 1
        : 0;
      return new CachedSessionInspection(
        {
          id: record.id,
          createdAt: record.createdAt,
          parentSessionId: await parentSessionId(storage, conversation.id),
        },
        toSessionEntries(records.slice(start), record.id),
        name,
        await readContext(conversation),
      );
    });
  }

  static async continueInterrupted(office: Office): Promise<string[]> {
    const path = office.sessionsPath;
    if (!existsSync(path) || Date.now() - lastWriteMs(path) > CONTINUATION_WINDOW_MS) return [];
    const storage = await OfficeStorage.acquire(path, true);
    try {
      const keyOf = new Map(
        Object.entries(await storage.index()).map(([key, record]) => [
          record.conversationId as ConversationId,
          key,
        ]),
      );
      const continued = await storage.planContinuation((id) => keyOf.has(id));
      return continued.flatMap((id) => keyOf.get(id) ?? []);
    } finally {
      await storage.release();
    }
  }

  static async inspectExecution(office: Office, key: string): Promise<SessionExecution> {
    if (!existsSync(office.sessionsPath)) return { open: false };
    return withOfficeStorage(office, async (storage) => {
      const session = await lookupSession(storage, key);
      if (!session) return { open: false };
      return readExecution(storage, session.conversation.id);
    });
  }

  static async spend(office: Office, key: string): Promise<SessionSpend | undefined> {
    if (!existsSync(office.sessionsPath)) return undefined;
    return withOfficeStorage(office, async (storage) => {
      const session = await lookupSession(storage, key);
      if (!session) return undefined;
      const ledger = await storage.harness.snapshot(UsageDoc, session.conversation.id, context);
      const newest = (await session.conversation.entries({}, 1, undefined, context)).items[0];
      const timestamp = newest && toSessionEntry(newest, session.record.id)?.timestamp;
      return {
        usage: sumUsageState(ledger ?? { models: {}, tools: {} }),
        updatedAt: timestamp || session.record.createdAt,
      };
    });
  }

  static async ownResponseUsage(office: Office, key: string): Promise<ResponseUsage[]> {
    if (!existsSync(office.sessionsPath)) return [];
    return withOfficeStorage(office, async (storage) => {
      const session = await lookupSession(storage, key);
      if (!session) return [];
      const id = session.conversation.id;
      return (await readRecords(session.conversation)).flatMap((record) => {
        const message = record.model?.[0];
        return record.conversationId === id && recordsUsage(message)
          ? [{ timestamp: message.timestamp, usage: message.usage }]
          : [];
      });
    });
  }

  getHeader(): SessionHeader {
    this.assertOpen();
    return structuredClone(this.header);
  }

  async ownsToolInvocation(fence: TaskFence, api: ToolExecutionApi, callContext: typeof context) {
    if (
      this.closed ||
      fence.conversation !== this.conversation.id ||
      api.conversationId !== this.conversation.id
    )
      return false;
    return api.commit(async (tx) => {
      const index = await tx.doc(SessionIndexDoc);
      if (
        !Object.values(index.sessions).some(
          (record) =>
            record.id === this.header.id &&
            (record.instanceId ?? record.id) === fence.instance &&
            record.conversationId === api.conversationId,
        )
      )
        return false;
      return ownsInvocationTask(tx, api.conversationId, fence.workId, api.taskId);
    }, callContext);
  }

  getSessionId(): string {
    this.assertOpen();
    return this.header.id;
  }

  async getEntries(): Promise<SessionEntry[]> {
    this.assertOpen();
    return toSessionEntries(await readRecords(this.conversation), this.header.id);
  }

  async getContextTokens(): Promise<number | undefined> {
    this.assertOpen();
    const view = await this.conversation.context(context);
    const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
    for (const record of view.entries.toReversed()) {
      const message = record.model?.[0];
      if (record.id <= after || !AssistantEntry.is(record) || message?.role !== "assistant")
        continue;
      if (message.stopReason === "aborted" || message.stopReason === "error") continue;
      return calculateContextTokens(message.usage);
    }
    return undefined;
  }

  async getSessionName(): Promise<string | undefined> {
    this.assertOpen();
    return (await this.storage.harness.snapshot(SessionDoc, this.conversation.id, context))?.name;
  }

  async buildSessionContext(): Promise<SessionContext> {
    this.assertOpen();
    return readContext(this.conversation);
  }

  async connectMcp(servers: Record<string, McpServerConfig>, signal?: AbortSignal) {
    return this.mutate(async () => {
      if (this.mcp) throw new Error("SessionStore already has MCP connections");
      this.mcp = await loadMcpTools(servers, signal);
      for (const error of this.mcp.errors) {
        log.logWarning(`MCP server unavailable: ${error.server}`, error.error);
      }
      signal?.throwIfAborted();
      return this.mcp.tools;
    });
  }

  mcpServers(): readonly McpServerSummary[] {
    return this.mcp?.servers ?? [];
  }

  async continueInterruptedRun(pin?: object): Promise<boolean> {
    if (pin !== undefined) {
      const expected = transcriptPins.get(pin);
      if (
        !expected ||
        expected.storage !== this.storage ||
        expected.conversation !== this.conversation.id ||
        !(await currentPin(expected))
      )
        return false;
      transcriptPins.delete(pin);
      if (!(await this.storage.continueConversation(this.conversation.id, expected))) return false;
      resumedTranscripts.add(expected);
      await this.conversation.waitForIdle(context);
      return true;
    }
    const live = await this.storage.harness.snapshot(LiveDoc, this.conversation.id, context);
    if (!(await this.storage.continueConversation(this.conversation.id))) return false;
    if (live?.run === undefined) return false;
    await this.conversation.waitForIdle(context);
    return true;
  }

  whenContinued(): Promise<void> {
    return this.storage.whenContinued();
  }

  acquireOwnedSlot(signal?: AbortSignal): Promise<() => void> {
    return this.storage.acquireOwnedSlot(signal);
  }

  async bindHarness(binding: SessionHarnessBinding): Promise<AttachedSessionHarness> {
    return this.mutate(async () => {
      const providerSessionId = await this.storage.bind(this.conversation.id, binding);
      this.bound = true;
      const conversationId = this.conversation.id;
      return {
        harness: this.storage.harness,
        conversation: this.conversation,
        registry: this.storage.registry,
        extensionName: `mikan.${conversationId}`,
        providerSessionId,
      };
    });
  }

  async appendEntries(entries: readonly ImportedSessionEntry[]): Promise<void> {
    await this.mutate(() =>
      this.conversation.commit(async (tx) => {
        for (const entry of entries) await appendSessionEntry(tx, this.conversation.id, entry);
      }, context),
    );
  }

  async appendMessage(message: Message): Promise<string> {
    return this.appendEntry({ type: "message", message });
  }

  async appendCustomEntry(
    customType: string,
    data?: unknown,
    timestamp = Date.now(),
  ): Promise<string> {
    return this.appendEntry({ type: "custom", customType, data, timestamp });
  }

  async appendCompactionSummary(summary: string, timestamp: number): Promise<string> {
    return this.appendEntry({ type: "compaction", summary, timestamp });
  }

  private async appendEntry(entry: ImportedSessionEntry): Promise<string> {
    return this.mutate(async () => {
      const conversationId = this.conversation.id;
      const record = await this.conversation.commit(
        (tx) => appendSessionEntry(tx, conversationId, entry),
        context,
      );
      return `${this.header.id}:${record.id}`;
    });
  }

  async reset(): Promise<void> {
    await this.mutate(async () => {
      await this.conversation.commit(async (tx) => {
        const index = await tx.doc(SessionIndexDoc);
        for (const record of Object.values(index.sessions))
          if (record.id === this.header.id && record.conversationId === this.conversation.id)
            record.instanceId = randomUUID();
      }, context);
      await this.conversation.reset(undefined, context);
      await this.conversation.commit(async (tx) => {
        (await tx.doc(CodemodeStoreDoc, this.conversation.id)).values = {};
      }, context);
    });
  }

  async setSessionName(name: string): Promise<void> {
    await this.updateSessionDoc((doc) => {
      doc.name = name.trim() || undefined;
    });
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const conversationId = this.conversation.id;
    this.closePromise = this.mutationTail.then(async () => {
      try {
        await this.mcp?.dispose();
      } finally {
        if (this.bound) {
          this.storage.registry.uninstall({ name: `mikan.${conversationId}` });
          this.storage.unbind(conversationId);
        }
        this.storage.releaseWriter(conversationId);
        await this.storage.release();
      }
    });
    return this.closePromise;
  }

  private async updateSessionDoc(change: (doc: SessionDocState) => void): Promise<void> {
    await this.mutate(async () => {
      const conversation = this.conversation;
      await conversation.commit(async (tx) => {
        change(await tx.doc(SessionDoc, conversation.id));
      }, context);
    });
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("SessionStore is closed");
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    this.assertOpen();
    const result = this.mutationTail.then(operation);
    this.mutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
