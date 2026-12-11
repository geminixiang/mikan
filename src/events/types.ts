import type { ConversationKind, OfficeAddress } from "../office/types.js";
import type { Office } from "../office/types.js";

export type EventPayload = EventFilePayload;

export interface EventRecord {
  filename: string;
  payload: EventFilePayload;
  size: number;
  mtimeMs: number;
}

export interface EventStore {
  readonly address: OfficeAddress;
  create(filename: string, payload: EventFilePayload): Promise<{ path: string; size: number }>;
  list(): Promise<Array<Omit<EventRecord, "payload"> & { payload: EventFilePayload | null }>>;
  read(filename: string): Promise<EventRecord>;
  update(filename: string, payload: EventFilePayload): Promise<{ path: string; size: number }>;
  delete(filename: string): Promise<void>;
}

export interface EventScheduleSink {
  scheduleRecord(address: OfficeAddress, record: EventRecord): void;
  cancelRecord(address: OfficeAddress, filename: string): void;
}

type EventConversationKind = "direct" | "shared";

type EventType = "immediate" | "one-shot" | "periodic";

interface EventPayloadBase {
  platform?: string;
  conversationId: string;
  conversationKind?: EventConversationKind;
  userId?: string;
  text: string;
}

interface ImmediateEventPayload extends EventPayloadBase {
  type: "immediate";
}

interface OneShotEventPayload extends EventPayloadBase {
  type: "one-shot";
  at: string;
}

interface PeriodicEventPayload extends EventPayloadBase {
  type: "periodic";
  schedule: string;
  timezone: string;
}

export type EventFilePayload = ImmediateEventPayload | OneShotEventPayload | PeriodicEventPayload;

export interface EventPayloadInput {
  type: EventType;
  platform?: string;
  conversationId: string;
  conversationKind?: EventConversationKind;
  userId?: string;
  text: string;
  at?: string;
  schedule?: string;
  timezone?: string;
}

interface ResolvedEventFields {
  platform: string;
  conversationKind: EventConversationKind;
}

export type MikanEvent =
  | (ImmediateEventPayload & ResolvedEventFields)
  | (OneShotEventPayload & ResolvedEventFields)
  | (PeriodicEventPayload & ResolvedEventFields);

export interface PeriodicEventInfo {
  platform: string;
  conversationId: string;
  text: string;
  schedule: string;
  nextRun: string | null;
}

export interface BackgroundJobStart {
  id: string;
  command: string;
  label: string;
  sessionKey: string;
  threadTs: string | undefined;
  userId: string;
  conversationKind: ConversationKind;
  guestDir: string;
}

export interface BackgroundJobSink {
  register(office: Office, job: BackgroundJobStart): void;
  forget(office: Office, id: string): void;
}
