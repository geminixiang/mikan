import type {
  BoundEventFiles,
  ConversationKind,
  OfficeAddress,
  ScheduleScan,
} from "../office/types.js";

export type RegisteredEventFile = ReturnType<BoundEventFiles["read"]>;
export type EventScan = ScheduleScan<{
  address: OfficeAddress;
  record: { filename: string; file: RegisteredEventFile };
}>;

export type ScheduleTiming =
  | { text: string; at: string }
  | { text: string; cron: string; timezone: string };

export type PersonalEventWrite = (payload: EventPayload | "delete", filename?: string) => string;

export interface EventRecord {
  personalSchedule?: true;
  filename: string;
  payload: EventPayload;
  size: number;
  mtimeMs: number;
}

export interface EventStore {
  readonly address: OfficeAddress;
  create(filename: string, payload: EventPayload): Promise<{ size: number }>;
  list(): Promise<Array<Omit<EventRecord, "payload"> & { payload: EventPayload | null }>>;
  read(filename: string): Promise<EventRecord>;
  update(filename: string, payload: EventPayload): Promise<{ size: number }>;
  delete(filename: string, personal?: PersonalEventWrite): Promise<void>;
}

export interface EventScheduleSink {
  scheduleRecord(record: EventRecord): void;
  cancelRecord(address: OfficeAddress, filename: string): void;
}

interface EventPayloadBase {
  platform?: string;
  conversationId: string;
  thread?: string;
  parentMessageId?: string;
  conversationKind?: ConversationKind;
  userId?: string;
  text: string;
}

type EventTiming =
  | { type: "immediate" }
  | { type: "one-shot"; at: string }
  | { type: "periodic"; schedule: string; timezone: string };

export type EventPayload = EventPayloadBase & EventTiming;

export interface EventPayloadInput extends EventPayloadBase {
  type: EventTiming["type"];
  at?: string;
  schedule?: string;
  timezone?: string;
}

export type MikanEvent = EventPayload &
  Required<Pick<EventPayloadBase, "platform" | "conversationKind">>;

export interface PeriodicEventInfo {
  platform: string;
  conversationId: string;
  thread?: string;
  parentMessageId?: string;
  text: string;
  schedule: string;
  nextRun: string | null;
}
