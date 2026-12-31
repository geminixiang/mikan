import type { OfficeAddress } from "../office/types.js";
import * as log from "../log.js";
import { officeKey } from "../office/index.js";
import type {
  ConversationRuntimeState,
  SessionLifecycleOptions,
  SessionStateOptions,
} from "./types.js";
import { errorMessage } from "../unknown-values.js";

type Materialize = (signal: AbortSignal) => Promise<ConversationRuntimeState>;
const DEFAULT_MAX_SESSIONS = 500;
const DEFAULT_IDLE_TIMEOUT_MS = 3_600_000;
const MATERIALIZATION_ABORT_GRACE_MS = 5_000;

function runtimeSessionId(address: OfficeAddress, sessionKey: string): string {
  return `${officeKey(address)}|${sessionKey}`;
}

export class SessionLifecycle {
  private readonly states = new Map<string, ConversationRuntimeState>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly transitions = new Map<string, Promise<void>>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly leases = new Map<string, number>();
  private activeSettlements = 0;
  private readonly pendingConversationClears = new Set<string>();
  private readonly conversationGenerations = new Map<string, number>();
  private readonly maxSessions: number;
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;
  private globalGeneration = 0;
  private shuttingDown = false;
  private readonly materializationAbort = new AbortController();

  constructor(options: SessionLifecycleOptions = {}) {
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
  }

  get(address: OfficeAddress, sessionKey: string): ConversationRuntimeState | undefined {
    return this.states.get(runtimeSessionId(address, sessionKey));
  }

  set(state: ConversationRuntimeState): void {
    this.states.set(runtimeSessionId(state.address, state.sessionKey), state);
  }

  async acquire(
    { address, sessionKey, trustModel }: SessionStateOptions,
    materialize: Materialize,
  ): Promise<{ state: ConversationRuntimeState; release: () => void }> {
    if (this.shuttingDown) throw new Error("Session lifecycle is shutting down");
    return this.transition(address, sessionKey, async () => {
      const previous = this.get(address, sessionKey);
      if (previous && previous.trustModel !== trustModel) {
        if (this.isStateActive(previous))
          throw new Error("Cannot switch trust during an active turn");
        await this.discardAndWait(address, sessionKey);
      }
      const state = await this.materializeExclusive(address, sessionKey, materialize);
      return { state, release: this.hold({ address, sessionKey }) };
    });
  }

  private async publishMaterialized(
    id: string,
    address: OfficeAddress,
    generation: string,
    state: ConversationRuntimeState,
  ): Promise<boolean> {
    if (!this.shuttingDown && generation === this.generation(address)) {
      this.states.set(id, state);
      return true;
    }
    await state.controls.dispose();
    if (this.shuttingDown) throw new Error("Session lifecycle is shutting down");
    return false;
  }

  private async materializeExclusive(
    address: OfficeAddress,
    sessionKey: string,
    materialize: Materialize,
  ): Promise<ConversationRuntimeState> {
    const id = runtimeSessionId(address, sessionKey);
    while (true) {
      if (this.shuttingDown) throw new Error("Session lifecycle is shutting down");
      await this.waitForClose(address, sessionKey);
      const reusable = this.states.get(id);
      if (reusable) {
        reusable.lastAccessedAt = this.now();
        return reusable;
      }

      const generation = this.generation(address);
      const state = await materialize(this.materializationAbort.signal);
      if (await this.publishMaterialized(id, address, generation, state)) return state;
    }
  }

  private hold(session: Pick<ConversationRuntimeState, "address" | "sessionKey">) {
    const id = runtimeSessionId(session.address, session.sessionKey);
    this.leases.set(id, (this.leases.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = this.leases.get(id) ?? 0;
      if (count <= 1) this.leases.delete(id);
      else this.leases.set(id, count - 1);
      const { address } = session;
      if (this.pendingConversationClears.has(officeKey(address))) this.clearConversation(address);
    };
  }

  settle(state: ConversationRuntimeState, work: () => Promise<void>): Promise<void> {
    const release = this.hold(state);
    state.running = true;
    state.stopRequested = false;
    state.turnCancellation = new AbortController();
    state.startedAt = this.now();
    state.lastActivityAt = this.now();

    const settlement = Promise.resolve()
      .then(work)
      .finally(() => {
        this.activeSettlements--;
        if (state.runSettlement === settlement) {
          state.runSettlement = undefined;
          state.turnCancellation = undefined;
        }
        state.running = false;
        state.startedAt = 0;
        state.lastAccessedAt = this.now();
        release();
        this.evictIdle();
      });
    state.runSettlement = settlement;
    this.activeSettlements++;
    return settlement;
  }

  settlementCount(): number {
    return this.activeSettlements;
  }

  async enqueue(
    address: OfficeAddress,
    sessionKey: string,
    run: () => Promise<void>,
    onWaiting?: () => void,
  ): Promise<void> {
    const id = runtimeSessionId(address, sessionKey);
    const previous = this.queues.get(id);
    const next = (previous ?? Promise.resolve()).catch(() => {}).then(run);
    this.queues.set(id, next);
    try {
      if (previous) onWaiting?.();
      await next;
    } finally {
      if (this.queues.get(id) === next) this.queues.delete(id);
    }
  }

  runningStates(): ConversationRuntimeState[] {
    return Array.from(this.states.values()).filter((state) => state.running);
  }

  offices(): OfficeAddress[] {
    const offices = new Map<string, OfficeAddress>();
    for (const state of this.states.values()) offices.set(officeKey(state.address), state.address);
    return Array.from(offices.values());
  }

  invalidateConversation(address: OfficeAddress): boolean {
    const key = officeKey(address);
    this.conversationGenerations.set(key, (this.conversationGenerations.get(key) ?? 0) + 1);
    return this.clearConversation(address);
  }

  invalidateAll(): { busy: OfficeAddress[] } {
    this.globalGeneration++;
    const busy: OfficeAddress[] = [];
    for (const address of this.offices()) {
      if (this.clearConversation(address)) continue;
      this.deferConversationClear(address);
      busy.push(address);
    }
    return { busy };
  }

  clearConversation(address: OfficeAddress): boolean {
    const key = officeKey(address);
    for (const state of this.states.values()) {
      if (officeKey(state.address) === key && this.isStateActive(state)) return false;
    }
    this.pendingConversationClears.delete(key);
    for (const state of Array.from(this.states.values())) {
      if (officeKey(state.address) === key) this.discard(state);
    }
    return true;
  }

  deferConversationClear(address: OfficeAddress): void {
    this.pendingConversationClears.add(officeKey(address));
  }

  private isStateActive(state: ConversationRuntimeState): boolean {
    const id = runtimeSessionId(state.address, state.sessionKey);
    return this.leases.has(id) || state.running || state.runSettlement !== undefined;
  }

  private generation(address: OfficeAddress): string {
    return `${this.globalGeneration}:${this.conversationGenerations.get(officeKey(address)) ?? 0}`;
  }

  async transition<T>(
    address: OfficeAddress,
    sessionKey: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const id = runtimeSessionId(address, sessionKey);
    const previous = this.transitions.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.then(() => current);
    this.transitions.set(id, tail);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.transitions.get(id) === tail) this.transitions.delete(id);
    }
  }

  async discardAndWait(address: OfficeAddress, sessionKey: string): Promise<void> {
    const id = runtimeSessionId(address, sessionKey);
    await (this.removeState(id) ?? this.closing.get(id));
  }

  async waitForClose(address: OfficeAddress, sessionKey: string): Promise<void> {
    await this.closing.get(runtimeSessionId(address, sessionKey));
  }

  async closeAll(): Promise<void> {
    const states = Array.from(this.states.values()).filter((state) => !detached(state));
    const continuing = this.states.size - states.length;
    if (continuing) log.logInfo(`Leaving ${continuing} runs to continue after restart`);
    this.states.clear();
    for (const state of states) {
      const id = runtimeSessionId(state.address, state.sessionKey);
      this.trackClosing(id, state.controls.dispose());
    }
    await Promise.all(this.closing.values());
  }

  private discard({ address, sessionKey }: ConversationRuntimeState): void {
    const close = this.removeState(runtimeSessionId(address, sessionKey));
    if (!close) return;
    close.catch((err: unknown) => {
      log.logWarning(`Runner dispose failed: ${sessionKey}`, errorMessage(err));
    });
  }

  private removeState(id: string) {
    const state = this.states.get(id);
    if (!state) return;
    this.states.delete(id);
    return this.trackClosing(id, state.controls.dispose());
  }

  private trackClosing(id: string, close: Promise<void>) {
    this.closing.set(id, close);
    const clear = () => {
      if (this.closing.get(id) === close) this.closing.delete(id);
    };
    void close.then(clear, clear);
    return close;
  }

  evictIdle(): void {
    const now = this.now();
    for (const state of Array.from(this.states.values())) {
      if (!this.isStateActive(state) && now - state.lastAccessedAt > this.idleTimeoutMs) {
        this.discard(state);
      }
    }
    if (this.states.size <= this.maxSessions) return;

    const idle = Array.from(this.states.values())
      .filter((state) => !this.isStateActive(state))
      .toSorted((left, right) => left.lastAccessedAt - right.lastAccessedAt);
    const toEvict = this.states.size - this.maxSessions;
    for (const state of idle.slice(0, toEvict)) this.discard(state);
  }

  async shutdown(timeoutMs: number): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    const materializationDeadline = Date.now() + MATERIALIZATION_ABORT_GRACE_MS;
    this.materializationAbort.abort(new Error("Session lifecycle is shutting down"));
    await this.waitForActiveWork(Date.now() + timeoutMs, 500);

    if (this.activeWorkCount() > 0) {
      log.logWarning(
        `Aborting ${this.activeWorkCount()} runs after shutdown timeout`,
        `${timeoutMs}ms`,
      );
      for (const state of this.runningStates()) {
        if (state.detachOnShutdown) continue;
        state.shutdownAborted = true;
        state.turnCancellation?.abort();
      }
      await this.waitForActiveWork(Date.now() + 5_000, 100);
      if (this.activeWorkCount() > 0) {
        throw new Error(
          `Shutdown could not settle ${this.activeWorkCount()} aborted runs within 5000ms`,
        );
      }
    }

    await this.waitForMaterializations(materializationDeadline);
    await this.closeAll();
  }

  private async waitForMaterializations(deadline: number): Promise<void> {
    if (this.transitions.size === 0) return;
    let timeout: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      Promise.all(this.transitions.values()).then(() => true),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    if (!settled) {
      throw new Error(
        `Shutdown could not settle ${this.transitions.size} runner materializations within ${MATERIALIZATION_ABORT_GRACE_MS}ms`,
      );
    }
  }

  private async waitForActiveWork(deadline: number, intervalMs: number): Promise<void> {
    while (this.activeWorkCount() > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  private activeWorkCount(): number {
    let count = 0;
    for (const id of this.leases.keys()) if (!detached(this.states.get(id))) count++;
    return count;
  }
}

function detached(state?: ConversationRuntimeState) {
  return state?.running && state.detachOnShutdown;
}
