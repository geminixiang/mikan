import {
  SessionIndexDoc,
  type SessionIndexRecord,
  listIndex,
  startSession,
  writeSessionIndex,
} from "./session-index.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@earendil-works/chord/context";
import type { Message, Models, Usage } from "@earendil-works/pi-ai";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  AssistantEntry,
  ConversationBusy,
  Harness,
  LiveDoc,
  MemoryStorage,
  ProviderDoc,
  UsageDoc,
  createRegistry,
  defineDoc,
  type Conversation,
  type ConversationId,
  type ConversationInit,
  type HarnessOptions,
  type HarnessSettings,
  type Storage,
  type SubmissionId,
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
  ImportedSession,
  ImportedSessionEntry,
  SessionHarnessBinding,
  SessionContext,
  SessionEntry,
  TaskFence,
  SessionInspection,
  SessionListing,
  SessionExecution,
  SessionSpend,
} from "./types.js";
import { loadMcpTools } from "../harness/mcp.js";
import { addUsage, createEmptyUsage, sumUsageState } from "../harness/usage.js";
import {
  appendSessionEntry,
  appendSessionEntries,
  readContext,
  readSessionEntries,
  readTranscript,
  scanPages,
  toSessionEntry,
} from "./transcript.js";
import type { McpServerConfig, McpServerSummary, McpToolsResult } from "../harness/types.js";
import * as log from "../log.js";
import { conversationIdOf, isThreadSessionKey } from "./session-key.js";
import { continuedRunId } from "../harness/continued-run.js";
import {
  CHILD_TOOLS,
  subagentRequestId,
  interruptedSubmissionTask,
  isLiveConversationTask,
  ownsInvocationTask,
} from "./interrupted-submission.js";
import { SlotPool } from "./slot-pool.js";
import { errorMessage, isRecord } from "../unknown-values.js";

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

export function personalToolInvocations() {
  const executing = new AsyncLocalStorage<{
    api: ToolExecutionApi;
    callContext: typeof context;
    open: boolean;
    occurrence: object;
    cleanup: Set<() => Promise<void>>;
  }>();
  function current() {
    const call = executing.getStore();
    return call?.open ? call : undefined;
  }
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
      const call = current();
      if (!call) throw new Error("No live tool invocation");
      call.cleanup.add(close);
    },
    currentTask() {
      return current()?.api.taskId;
    },
    currentOccurrence() {
      return current()?.occurrence;
    },
    async proof(signal?: AbortSignal) {
      const call = current();
      if (!call) return undefined;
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
              instance: instanceOf(record),
              conversation: api.conversationId,
            };
          },
          signal ? withAbortSignal(signal, callContext) : callContext,
        )
        .catch(() => undefined);
    },
  });
}

interface BoundSessionHarness {
  binding: SessionHarnessBinding;
  providerSessionId: string;
}

function requestSessionId(options: unknown): string | undefined {
  return isRecord(options) && typeof options.sessionId === "string" ? options.sessionId : undefined;
}

function protectStorageFiles(path: string): void {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(file)) chmodSync(file, 0o600);
  }
}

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

function outsideContinuationWindow(path: string): boolean {
  if (!existsSync(path)) return true;
  const now = Date.now();
  const lastWrite = Math.max(
    ...[path, `${path}-wal`].map((file) => (existsSync(file) ? statSync(file).mtimeMs : 0)),
  );
  return now - lastWrite > CONTINUATION_WINDOW_MS;
}

type StorageMode = "read" | "run" | "recover";

class OfficeStorage {
  private static readonly pool = new Map<string, Promise<OfficeStorage>>();
  private static readonly refusedRecoveries = new Set<string>();
  private readonly registry = createRegistry();
  private opened: Harness | undefined;
  private refs = 0;
  private readers = 0;
  private startup: Promise<void> | undefined;
  private continuation: PlannedContinuation | undefined;
  private readonly bindings = new Map<ConversationId, BoundSessionHarness>();
  private readonly writers = new Set<ConversationId>();
  readonly ownedSlots = new SlotPool(MAX_OWNED_CONVERSATIONS);
  private readonly owners = new Map<ConversationId, ConversationId>();
  private readonly ownedProviderSessions = new Map<string, ConversationId>();

  private constructor(readonly path: string | null) {}

  private get recoveryRefused(): boolean {
    return this.path !== null && OfficeStorage.refusedRecoveries.has(this.path);
  }

  get harness(): Harness {
    if (!this.opened) throw new Error("Office session storage is not open");
    return this.opened;
  }

  static async acquire(path: string, mode: StorageMode): Promise<OfficeStorage> {
    let pending = OfficeStorage.pool.get(path);
    if (!pending) {
      pending = OfficeStorage.openShared(path);
      OfficeStorage.pool.set(path, pending);
      pending.catch(() => OfficeStorage.pool.delete(path));
    }
    const storage = await pending;
    storage.refs += 1;
    try {
      if (mode === "read") storage.readers += 1;
      else {
        storage.startup ??=
          mode === "recover" || storage.recoveryRefused
            ? Promise.resolve()
            : storage.abortUnfinishedWork(() => true);
      }
      await storage.startup;
      return storage;
    } catch (error) {
      await storage.release(mode);
      throw error;
    }
  }

  static async inMemory(): Promise<OfficeStorage> {
    const storage = await OfficeStorage.open(null, new MemoryStorage());
    storage.refs = 1;
    return storage;
  }

  private static async openShared(path: string): Promise<OfficeStorage> {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const storage = await OfficeStorage.open(path, await openNodeSqliteStorage(path));
    protectStorageFiles(path);
    return storage;
  }

  async planContinuation(
    continues: (id: ConversationId) => boolean,
    pins?: readonly TranscriptPin[],
  ): Promise<ConversationId[]> {
    if (!pins && this.recoveryRefused) return [];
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
      unbound: sessions,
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
      if (pin || this.recoveryRefused) return false;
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
  async whenContinued(id: ConversationId): Promise<void> {
    const planned = this.continuation;
    if (planned?.unbound.has(id) || (await planned?.started) === false || this.recoveryRefused)
      throw new ConversationBusy(id);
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
      if (planned.pins?.[0] && this.path !== null) {
        if (resumed) OfficeStorage.refusedRecoveries.delete(this.path);
        else {
          OfficeStorage.refusedRecoveries.add(this.path);
          log.logWarning(
            `[${conversationIdOf(planned.pins[0].sessionKey)}] Interrupted work could not resume. This office is paused. Restart mikan to retry recovery.`,
          );
        }
      }
      this.continuation = undefined;
      planned.start(resumed);
      await this.release("recover");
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
    const models = new Proxy({} as Models, {
      get: (_target, property) => {
        if (property !== "streamSimple" && property !== "completeSimple") {
          const target = latest()?.models;
          if (!target)
            throw new Error("Session has no model binding; start a run to use the model");
          const value: unknown = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (...args: Parameters<Models["streamSimple"]>) => {
          const sessionId = requestSessionId(args[2]);
          const binding =
            [...this.bindings.values()].find((bound) => bound.providerSessionId === sessionId)
              ?.binding ??
            this.bindingOf(
              sessionId === undefined ? undefined : this.ownedProviderSessions.get(sessionId),
            );
          if (!binding) throw new Error("Provider request has no active session binding");
          if (property === "completeSimple") return binding.models.completeSimple(...args);
          return binding.streamSimple
            ? binding.streamSimple(...args)
            : binding.models.streamSimple(...args);
        };
      },
    });
    const settings: HarnessSettings = { extensions: [] };
    for (const key of [
      "stream",
      "retry",
      "compaction",
      "toolExecution",
      "steeringMode",
      "followUpMode",
    ] as const) {
      Object.defineProperty(settings, key, {
        enumerable: true,
        configurable: true,
        get: () => latest()?.settings?.[key],
      });
    }
    return {
      models: () => models,
      identity: { attribution: null },
      registry: this.registry,
      settings,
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

  private async unfinishedWork() {
    const { tasks } = await this.harness.inspect(context);
    return tasks
      .map(({ record }) => record)
      .filter((task) => !task.owner && !task.background && !task.abortRequested);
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
    if (this.bindings.has(conversationId)) {
      this.registry.uninstall({ name: `mikan.${conversationId}` });
      this.bindings.delete(conversationId);
    }
    this.writers.delete(conversationId);
  }

  async bind(
    conversation: Conversation,
    binding: SessionHarnessBinding,
  ): Promise<AttachedSessionHarness> {
    const { id: conversationId } = conversation;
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
    return {
      harness: this.harness,
      conversation,
      registry: this.registry,
      extensionName: `mikan.${conversationId}`,
      providerSessionId,
    };
  }

  submission(id: ConversationId, requestId: string) {
    return this.harness.commit((tx) => tx.submissionByRequest(id, requestId), context);
  }

  async admitted(id: ConversationId, requestId: string) {
    return (await this.submission(id, requestId)) !== undefined;
  }

  async release(mode: StorageMode): Promise<void> {
    if (mode === "read") this.readers -= 1;
    this.refs -= 1;
    if (this.refs === this.readers) this.startup = undefined;
    if (this.refs > 0) return;
    if (this.path !== null) OfficeStorage.pool.delete(this.path);
    await this.harness.close(context);
  }
}

interface StoredSession {
  conversation: Conversation;
  record: SessionIndexRecord;
}

function newSessionRecord(conversationId: ConversationId): SessionIndexRecord {
  return { conversationId, id: randomUUID(), createdAt: Date.now() };
}

function conversationOf(record: SessionIndexRecord) {
  return record.conversationId as ConversationId;
}

function instanceOf(record: SessionIndexRecord) {
  return record.instanceId ?? record.id;
}

async function lookupSession(
  storage: OfficeStorage,
  key: string,
): Promise<StoredSession | undefined> {
  const record = (await storage.index())[key];
  if (!record) return undefined;
  const conversation = await storage.harness.conversation(conversationOf(record), context);
  return conversation ? { conversation, record } : undefined;
}

interface HistoryBootstrap {
  entries: readonly ImportedSessionEntry[];
  check(initialize?: true): void;
}

async function createSession(
  storage: OfficeStorage,
  key: string,
  seed?: ConversationInit,
): Promise<StoredSession> {
  const registrationRace = new Error(`Session was registered while opening: ${key}`);
  async function register(tx: Tx, id: ConversationId) {
    const { sessions } = await tx.doc(SessionIndexDoc);
    if (Object.hasOwn(sessions, key)) throw registrationRace;
    const record = newSessionRecord(id);
    if (seed) await seed(tx, id);
    sessions[key] = record;
    return record;
  }
  try {
    let created: SessionIndexRecord | undefined;
    const conversation = await startSession(
      storage.harness,
      !isThreadSessionKey(key),
      async (tx, id) => {
        created = await register(tx, id);
      },
    );
    const record =
      created ?? (await conversation.commit((tx) => register(tx, conversation.id), context));
    return { conversation, record };
  } catch (error) {
    if (error !== registrationRace) throw error;
    const registered = await lookupSession(storage, key);
    if (!registered) throw error;
    return registered;
  }
}

async function forkAt(
  parent: StoredSession,
  entryId: string,
  init: ConversationInit,
  beforeFork?: () => void,
) {
  const { conversation, record } = parent;
  const entries = await readTranscript(conversation);
  const at = entries.find((entry) => `${record.id}:${entry.id}` === entryId)?.id;
  if (at === undefined) return false;
  beforeFork?.();
  await conversation.fork(at, { ownership: { kind: "ownerless" }, init }, context);
  return true;
}

function noModels(): Models {
  throw new Error("This harness was opened to read or import sessions and runs no model");
}

async function withImportHarness<T>(path: string, run: (harness: Harness) => Promise<T>) {
  const harness = await Harness.open(
    await openNodeSqliteStorage(path),
    { models: noModels, registry: createRegistry(), settings: { extensions: [] } },
    context,
  );
  try {
    return await run(harness);
  } finally {
    await harness.close(context);
  }
}

export async function importOfficeSessions(
  path: string,
  sessions: readonly ImportedSession[],
): Promise<void> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  await withImportHarness(path, async (harness) => {
    for (const session of sessions) {
      const init: ConversationInit = async (tx, conversationId) => {
        await appendSessionEntries(tx, conversationId, session.entries);
        if (session.name) (await tx.doc(SessionDoc, conversationId)).name = session.name;
        await writeSessionIndex(tx, session.key, {
          conversationId,
          id: session.id,
          createdAt: session.createdAt,
        });
      };
      await startSession(harness, session.root, init);
    }
  });
  protectStorageFiles(path);
}

export async function backfillImportedUsage(path: string, dryRun: boolean): Promise<number> {
  return withImportHarness(path, async (harness) => {
    let backfilled = 0;
    const pages = scanPages((cursor) =>
      harness.commit((tx) => tx.scanConversations({}, 100, cursor), context),
    );
    for await (const page of pages) {
      for (const conversation of page) {
        const imported = await importedUsage(harness, conversation.id);
        if (imported.size === 0) continue;
        backfilled += 1;
        if (!dryRun) await recordImportedUsage(harness, conversation.id, imported);
      }
    }
    return backfilled;
  });
}

async function importedUsage(
  harness: Harness,
  conversationId: ConversationId,
): Promise<Map<string, Usage>> {
  const byModel = new Map<string, Usage>();
  if ((await harness.snapshot(SessionDoc, conversationId, context))?.importedUsage) return byModel;
  const pages = scanPages((cursor) =>
    harness.commit((tx) => tx.scanEntries({ conversationId }, 500, cursor), context),
  );
  for await (const page of pages) {
    for (const record of page) {
      const message = record.model?.[0];
      if (
        record.conversationId !== conversationId ||
        record.byTaskId !== undefined ||
        !AssistantEntry.is(record) ||
        message?.role !== "assistant" ||
        !isRecord(message.usage)
      ) {
        continue;
      }
      const key = `${message.provider}/${message.model}`;
      const total = byModel.get(key) ?? createEmptyUsage();
      addUsage(total, message.usage);
      byModel.set(key, total);
    }
  }
  return byModel;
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

async function withStorage<T>(
  path: string,
  mode: StorageMode,
  use: (storage: OfficeStorage) => Promise<T>,
): Promise<T> {
  const storage = await OfficeStorage.acquire(path, mode);
  try {
    return await use(storage);
  } finally {
    await storage.release(mode);
  }
}

function withExistingStorage<T, M>(
  path: string,
  missing: M,
  read: (storage: OfficeStorage) => Promise<T>,
): Promise<T> | M {
  return existsSync(path) ? withStorage(path, "read", read) : missing;
}

function withSession<T, M>(
  office: Pick<Office, "sessionsPath">,
  key: string,
  missing: M,
  read: (session: StoredSession, storage: OfficeStorage) => Promise<T>,
): Promise<T | M> | M {
  return withExistingStorage(office.sessionsPath, missing, async (storage) => {
    const session = await lookupSession(storage, key);
    return session ? read(session, storage) : missing;
  });
}

function readRegistration<T>(
  path: string,
  key: string,
  recheck: () => void,
  read: (tx: Tx, record: SessionIndexRecord, conversation: ConversationId) => Promise<T>,
) {
  return withStorage(path, "read", async ({ harness }) => {
    recheck();
    const result = await harness.commit(async (tx) => {
      const record = (await tx.doc(SessionIndexDoc)).sessions[key];
      return record ? read(tx, record, conversationOf(record)) : undefined;
    }, context);
    recheck();
    return result;
  });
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
  existing: (key?: string, work?: string, initialize?: true) => string | undefined;
}>();
export function installSessionStorage<T>(
  handle: BoundSessionStorage,
  existing: (key?: string, work?: string, initialize?: true) => string | undefined,
  execute: () => T,
  forkPoint?: () => RegisteredFork | undefined,
): T {
  return sessionFiles.run({ handle, existing, forkPoint }, execute);
}
function sessionDatabase(
  handle: BoundSessionStorage,
  key?: string,
  work?: string,
  initialize?: true,
) {
  const active = sessionFiles.getStore();
  if (!active || active.handle !== handle)
    throw new Error("Session storage is outside the admitted work");
  return active.existing(key, work, initialize);
}

interface TranscriptPin {
  storage: OfficeStorage;
  viewerOnly: boolean;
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
  return isLiveConversationTask(task, conversation, { rootOnly: true }) ? task.id : undefined;
}
async function matchesTranscriptPin(tx: Tx, pin: TranscriptPin) {
  const record = (await tx.doc(SessionIndexDoc)).sessions[pin.sessionKey];
  return (
    record?.conversationId === pin.conversation &&
    instanceOf(record) === pin.instance &&
    (await pinnedTask(tx, pin.conversation)) === pin.task
  );
}
function currentPin(pin: TranscriptPin) {
  return pin.storage.harness.commit((tx) => matchesTranscriptPin(tx, pin), context);
}
export function interruptedTranscripts(
  lookup: (ref: object) => Office | undefined,
  ownsPrivateWork?: (requestId: string) => boolean,
  refuseProjectRecovery?: (requestId: string) => boolean,
) {
  return async function* read(ref: object) {
    if (arguments.length !== 1) return;
    const office = lookup(ref);
    if (!office || outsideContinuationWindow(office.sessionsPath)) return;
    const storage = await OfficeStorage.acquire(office.sessionsPath, "recover");
    try {
      const {
        pins,
        privateRuns: preserved,
        refused: skipped,
      } = await storage.harness.commit(async (tx) => {
        const privateRuns = new Set<ConversationId>();
        const snapshot: TranscriptPin[] = [];
        const refused = new Set<ConversationId>();
        for (const [sessionKey, record] of Object.entries(
          (await tx.doc(SessionIndexDoc)).sessions,
        )) {
          const conversation = conversationOf(record),
            task = await pinnedTask(tx, conversation);
          if (!task) continue;
          const { run } = await tx.doc(LiveDoc, conversation);
          let viewerOnly = false;
          for (const input of run?.inputs ?? []) {
            const request = (await tx.submission(input))?.requestId;
            if (request && ownsPrivateWork?.(request)) {
              if (refuseProjectRecovery?.(request)) refused.add(conversation);
              else privateRuns.add(conversation);
            }
            if (request?.startsWith(`slack:${office.address.conversationId}:viewer:`))
              viewerOnly = true;
          }
          if (refused.has(conversation)) continue;
          snapshot.push({
            storage,
            viewerOnly,
            sessionKey,
            instance: instanceOf(record),
            conversation,
            task,
          });
        }
        return { pins: snapshot, privateRuns, refused };
      }, context);
      if (!skipped.size && (!pins.length || (pins.length === 1 && preserved.size === 1))) return;
      const ids = new Set(pins.map((p) => p.conversation));
      const planned = await storage.planContinuation((id) => ids.has(id), pins);
      for (const facts of pins) {
        if (preserved.has(facts.conversation) || !planned.includes(facts.conversation)) continue;
        const pin = Object.freeze({});
        transcriptPins.set(pin, facts);
        const { sessionKey, instance, conversation, task } = facts;
        yield {
          address: Object.freeze({ ...office.address }),
          sessionKey,
          id: continuedRunId(sessionKey),
          viewerOnly: facts.viewerOnly,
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
            const path = sessionDatabase(handle, sessionKey);
            if (!path || path !== office.sessionsPath) return false;
            return withStorage(
              path,
              "recover",
              async (active) => active === storage && (await currentPin(facts)),
            );
          },
        };
      }
    } finally {
      await storage.release("recover");
    }
  };
}
export class SessionStore implements SessionInspection {
  private mcp: McpToolsResult | undefined;
  private mutationTail: Promise<void> = Promise.resolve();
  private closePromise: Promise<void> | undefined;

  private constructor(
    private readonly storage: OfficeStorage,
    private readonly conversation: Conversation,
    private readonly sessionId: string,
  ) {}

  static open(office: Office, key: string): Promise<SessionStore> {
    return SessionStore.openOrCreate(office.sessionsPath, key);
  }

  private static async openOrCreate(
    path: string,
    key: string,
    bootstrap?: HistoryBootstrap,
  ): Promise<SessionStore> {
    const storage = await OfficeStorage.acquire(path, "run");
    let claimed: ConversationId | undefined;
    const claim = (id: ConversationId) => {
      storage.claimWriter(id, key);
      claimed = id;
    };
    try {
      let session = await lookupSession(storage, key);
      if (!session) {
        bootstrap?.check(true);
        session = await createSession(
          storage,
          key,
          bootstrap &&
            (async (tx, id) => {
              claim(id);
              bootstrap.check();
              await appendSessionEntries(tx, id, bootstrap.entries);
            }),
        );
      }
      if (claimed === undefined) {
        claim(session.conversation.id);
        bootstrap?.check();
      }
      return new SessionStore(storage, session.conversation, session.record.id);
    } catch (error) {
      if (claimed !== undefined) storage.releaseWriter(claimed);
      try {
        await storage.release("run");
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Opening and releasing session storage failed",
          { cause: cleanupError },
        );
      }
      throw error;
    }
  }

  static async sessionEntries(office: Office, key: string): Promise<SessionEntry[] | undefined> {
    return withSession(office, key, undefined, ({ conversation, record }) =>
      readSessionEntries(conversation, record.id),
    );
  }

  static async forkRegistered(handle: BoundSessionStorage, key: string, point: RegisteredFork) {
    if (!key || !point) throw new Error("Missing admitted fork");
    const { parentInstance, entryId } = point;
    function current() {
      const path = sessionDatabase(handle, key);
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
    return withStorage(path, "recover", async (storage) => {
      const index = await storage.index();
      if (Object.hasOwn(index, key)) return false;
      const parents = Object.entries(index).filter(
        ([, record]) => instanceOf(record) === parentInstance,
      );
      if (parents.length !== 1) return false;
      const [parentKey, parent] = parents[0]!;
      const conversation = await storage.harness.conversation(conversationOf(parent), context);
      if (!conversation) return false;
      const init: ConversationInit = async (tx, conversationId) => {
        const { sessions } = await tx.doc(SessionIndexDoc);
        const original = sessions[parentKey];
        current();
        if (
          !original ||
          original.conversationId !== parent.conversationId ||
          instanceOf(original) !== parentInstance ||
          Object.hasOwn(sessions, key)
        )
          throw new Error("Transcript fork changed");
        sessions[key] = newSessionRecord(conversationId);
      };
      return forkAt({ conversation, record: parent }, entryId, init, current);
    });
  }

  static async forkRun(
    office: Office,
    key: string,
    parentKey: string,
    entryId: string,
    entries: readonly ImportedSessionEntry[],
  ): Promise<boolean> {
    return withStorage(office.sessionsPath, "run", async (storage) => {
      if ((await storage.index())[key]) return false;
      const parent = await lookupSession(storage, parentKey);
      if (!parent) return false;
      if (!entryId.startsWith(`${parent.record.id}:`)) return false;
      return forkAt(parent, entryId, async (tx, conversationId) => {
        await appendSessionEntries(tx, conversationId, entries);
        await writeSessionIndex(tx, key, newSessionRecord(conversationId));
      });
    });
  }

  static async inMemory(): Promise<SessionStore> {
    const storage = await OfficeStorage.inMemory();
    const conversation = await storage.harness.root(context);
    return new SessionStore(storage, conversation, randomUUID());
  }

  static async receiptSubmission(handle: BoundSessionStorage, key: string, request: string) {
    if (!key || !request) throw new Error("Missing Slack submission binding");
    const path = sessionDatabase(handle, key);
    if (!path) return undefined;
    return withStorage(path, "read", async (storage) => {
      const row = (await storage.index())[key];
      const result = row
        ? {
            instance: instanceOf(row),
            admitted: await storage.admitted(conversationOf(row), request),
          }
        : undefined;
      sessionDatabase(handle, key);
      return result;
    });
  }
  static async historyExists(handle: BoundSessionStorage, key: string) {
    if (!key) throw new Error("Missing admitted session");
    const path = sessionDatabase(handle, key);
    if (!path) return false;
    return withStorage(path, "read", async (storage) => {
      const index = await storage.index();
      sessionDatabase(handle, key);
      return index[key] !== undefined;
    });
  }
  static async bootstrapHistory(
    handle: BoundSessionStorage,
    key: string,
    entries: readonly ImportedSessionEntry[],
  ) {
    const path = sessionDatabase(handle, key, undefined, true);
    if (!path) throw new Error("Missing history bootstrap admission");
    const session = await SessionStore.openOrCreate(path, key, {
      entries,
      check: (initialize) => {
        sessionDatabase(handle, key, undefined, initialize);
      },
    });
    await session.close();
  }
  static async whileCheckingInterruption(handle: BoundSessionStorage, run: () => Promise<void>) {
    const path = sessionDatabase(handle);
    if (!path) return;
    await withStorage(path, "recover", () => {
      sessionDatabase(handle);
      return run();
    });
  }

  static async settledAnswer(handle: BoundSessionStorage, key: string, work: string) {
    const current = () => sessionDatabase(handle, key, work);
    const path = current();
    if (!path) return undefined;
    return readRegistration(path, key, current, async (tx, record, conversation) => {
      const submitted = await tx.submissionByRequest(conversation, work);
      if (submitted?.type !== "input" || submitted.status !== "done") return undefined;
      return {
        instance: instanceOf(record),
        conversation,
        entryId: `${record.id}:${submitted.answer}`,
      };
    });
  }

  static async engineRegistration(
    handle: BoundSessionStorage,
    key: string,
    interruptedWork?: string,
  ) {
    if (!key) throw new Error("Missing session key");
    const path = sessionDatabase(handle, key, interruptedWork);
    if (!path) return undefined;
    const current = () => sessionDatabase(handle);
    return readRegistration(path, key, current, async (tx, record, conversation) => {
      if (
        interruptedWork !== undefined &&
        (await interruptedSubmissionTask(tx, conversation, interruptedWork)) === undefined
      )
        return undefined;
      return { instance: instanceOf(record), conversation };
    });
  }

  static async admittedViewer(handle: BoundSessionStorage, key: string) {
    const engine = await SessionStore.engineRegistration(handle, key);
    const path = sessionDatabase(handle, key);
    return engine && path ? viewerOrigin(path, key, engine.instance) : undefined;
  }
  async captureSessionViewer() {
    if (!this.storage.path) return undefined;
    const item = Object.entries(await this.storage.index()).find(
      ([, r]) => r.conversationId === this.conversation.id,
    );
    return item ? viewerOrigin(this.storage.path, item[0], instanceOf(item[1])) : undefined;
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
        if (pin && !pin.currentFile()) return undefined;
        return withExistingStorage(office.sessionsPath, undefined, async (storage) => {
          const row = (await storage.index())[key];
          return row && instanceOf(row);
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
        captured,
        async admitted(request: string) {
          if (!(await current())) return undefined;
          return withSession(office, key, undefined, async ({ conversation, record }, storage) =>
            instanceOf(record) === (await captured)
              ? storage.admitted(conversation.id, request)
              : undefined,
          );
        },
        async inspect() {
          if (!(await current())) return undefined;
          const entries = await withSession(office, key, undefined, ({ conversation, record }) =>
            readSessionEntries(conversation, record.id, "current-instance"),
          );
          if (!(await current()) || !entries) return undefined;
          return { getEntries: async () => structuredClone(entries) };
        },
      };
    };
  }
  static async exists(office: Office, key: string): Promise<boolean> {
    return withExistingStorage(
      office.sessionsPath,
      false,
      async (storage) => (await storage.index())[key] !== undefined,
    );
  }

  static async hasRequest(office: Office, key: string, requestId: string): Promise<boolean> {
    return withSession(office, key, false, ({ conversation }, storage) =>
      storage.admitted(conversation.id, requestId),
    );
  }

  async submissionByRequest(requestId: string) {
    const record = await this.storage.submission(this.conversation.id, requestId);
    if (record && record.type !== "input") throw new Error("Request is not an input");
    return record;
  }

  static async list(office: Office): Promise<SessionListing[]> {
    return withExistingStorage(office.sessionsPath, [], async (storage) =>
      listIndex(await storage.index(), (id) =>
        storage.harness.commit((tx) => tx.conversation(id), context),
      ),
    );
  }

  static async inspect(office: Office, key: string): Promise<SessionInspection | undefined> {
    return withSession(office, key, undefined, async (session, storage) => {
      const { conversation, record } = session;
      const name = (await storage.harness.snapshot(SessionDoc, conversation.id, context))?.name;
      const entries = await readSessionEntries(conversation, record.id);
      const snapshot = await readContext(conversation);
      return {
        getEntries: async () => structuredClone(entries),
        getSessionName: async () => name,
        buildSessionContext: async () => structuredClone(snapshot),
      };
    });
  }

  static async continueInterrupted(office: Office): Promise<string[]> {
    const path = office.sessionsPath;
    if (outsideContinuationWindow(path)) return [];
    return withStorage(path, "recover", async (storage) => {
      const keyOf = new Map<number, string>();
      for (const [key, record] of Object.entries(await storage.index()))
        keyOf.set(record.conversationId, key);
      const continued = await storage.planContinuation((id) => keyOf.has(id));
      return continued.flatMap((id) => keyOf.get(id) ?? []);
    });
  }

  static async inspectExecution(office: Office, key: string): Promise<SessionExecution> {
    return withSession(office, key, { open: false }, async ({ conversation }, storage) => {
      const live = await storage.harness.snapshot(LiveDoc, conversation.id, context);
      return { open: live?.run !== undefined };
    });
  }

  static async spend(office: Office, key: string): Promise<SessionSpend | undefined> {
    return withSession(office, key, undefined, async ({ conversation, record }, storage) => {
      const ledger = await storage.harness.snapshot(UsageDoc, conversation.id, context);
      const newest = (await conversation.entries({}, 1, undefined, context)).items[0];
      const timestamp = newest && toSessionEntry(newest, record.id)?.timestamp;
      return {
        usage: ledger ? sumUsageState(ledger) : createEmptyUsage(),
        updatedAt: timestamp || record.createdAt,
      };
    });
  }

  async ownsToolInvocation(
    fence: TaskFence,
    api: ToolExecutionApi,
    callContext: typeof context,
    name: string,
  ) {
    const parent = this.conversation.id;
    if (this.closePromise || fence.conversation !== parent) return false;
    const child = api.conversationId !== parent;
    if (child && (api.caller !== "model" || !CHILD_TOOLS.includes(name))) return false;
    return api.commit(async (tx) => {
      const index = await tx.doc(SessionIndexDoc);
      if (
        !Object.values(index.sessions).some(
          (record) =>
            record.id === this.sessionId &&
            instanceOf(record) === fence.instance &&
            record.conversationId === parent,
        )
      )
        return false;
      if (!child) return ownsInvocationTask(tx, parent, fence.workId, api.taskId);
      const owner = (await tx.conversation(api.conversationId))?.owner;
      return (
        owner?.conversationId === parent &&
        (await ownsInvocationTask(tx, parent, fence.workId, owner.taskId)) &&
        (await ownsInvocationTask(
          tx,
          api.conversationId,
          subagentRequestId(owner.taskId),
          api.taskId,
        ))
      );
    }, callContext);
  }

  getSessionId(): string {
    this.assertOpen();
    return this.sessionId;
  }

  async getEntries(): Promise<SessionEntry[]> {
    this.assertOpen();
    return readSessionEntries(this.conversation, this.sessionId);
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

  async continueInterruptedRun(pin?: object, prior?: SubmissionId) {
    const { id } = this.conversation;
    const { harness } = this.storage;
    const expected = pin && transcriptPins.get(pin);
    if (pin !== undefined) {
      if (
        !expected ||
        expected.storage !== this.storage ||
        expected.conversation !== id ||
        !(await currentPin(expected))
      )
        return;
      transcriptPins.delete(pin);
    }
    const run = (await harness.snapshot(LiveDoc, id, context))?.run;
    if (prior !== undefined && !run?.inputs.includes(prior)) return;
    const input = prior ?? run?.inputs[0];
    if (!(await this.storage.continueConversation(id, expected)) || input === undefined) return;
    if (expected) resumedTranscripts.add(expected);
    return harness.submission(input, context);
  }

  whenContinued(): Promise<void> {
    return this.storage.whenContinued(this.conversation.id);
  }

  acquireOwnedSlot(signal?: AbortSignal): Promise<() => void> {
    return this.storage.ownedSlots.acquire(signal);
  }

  async bindHarness(binding: SessionHarnessBinding): Promise<AttachedSessionHarness> {
    return this.mutate(() => this.storage.bind(this.conversation, binding));
  }

  async appendEntries(entries: readonly ImportedSessionEntry[]): Promise<void> {
    await this.write((tx, id) => appendSessionEntries(tx, id, entries));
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
    const record = await this.write((tx, id) => appendSessionEntry(tx, id, entry));
    return `${this.sessionId}:${record.id}`;
  }

  async reset(): Promise<void> {
    await this.mutate(async () => {
      await this.conversation.commit(async (tx) => {
        const index = await tx.doc(SessionIndexDoc);
        for (const record of Object.values(index.sessions))
          if (record.id === this.sessionId && record.conversationId === this.conversation.id)
            record.instanceId = randomUUID();
      }, context);
      await this.conversation.reset(undefined, context);
      await this.conversation.commit(async (tx) => {
        (await tx.doc(CodemodeStoreDoc, this.conversation.id)).values = {};
      }, context);
    });
  }

  async setSessionName(name: string): Promise<void> {
    await this.write(async (tx, id) => {
      const doc = await tx.doc(SessionDoc, id);
      doc.name = name.trim() || undefined;
    });
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const conversationId = this.conversation.id;
    this.closePromise = this.mutationTail.then(async () => {
      try {
        await this.mcp?.dispose();
      } finally {
        this.storage.releaseWriter(conversationId);
        await this.storage.release("run");
      }
    });
    return this.closePromise;
  }

  private assertOpen(): void {
    if (this.closePromise) throw new Error("SessionStore is closed");
  }

  private write<T>(change: (tx: Tx, id: ConversationId) => Promise<T>) {
    return this.mutate(() =>
      this.conversation.commit((tx) => change(tx, this.conversation.id), context),
    );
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
