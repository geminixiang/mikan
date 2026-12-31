import { createHash, randomUUID } from "node:crypto";
import type { bindSchedulePublication } from "../office/registered-file.js";
import type { BoundEventFiles, OfficeAddress } from "../office/types.js";

import type {
  EventPayload,
  EventRecord,
  EventStore,
  EventScheduleSink,
  EventScan,
  RegisteredEventFile,
  EventPayloadInput,
} from "./types.js";

import { makeThreadSessionKey, platformThreadOf } from "../sessions/session-key.js";
import { Cron } from "croner";
import { errorMessage } from "../unknown-values.js";
import { Type } from "typebox";
import { optionalFields, parseJsonSchemaValue } from "../file-guards.js";

export const EventTypeSchema = Type.Union([
  Type.Literal("immediate"),
  Type.Literal("one-shot"),
  Type.Literal("periodic"),
]);

const EventFileSchema = optionalFields({
  personalSchedule: Type.Boolean(),
  registrationId: Type.String({ minLength: 1 }),
  type: EventTypeSchema,
  platform: Type.String(),
  conversationId: Type.String(),
  thread: Type.String(),
  parentMessageId: Type.String(),
  conversationKind: Type.Union([Type.Literal("direct"), Type.Literal("shared")]),
  userId: Type.String(),
  text: Type.String(),
  at: Type.String(),
  schedule: Type.String(),
  timezone: Type.String(),
});

const ISO_TIMESTAMP_WITH_OFFSET =
  /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export function validateEventFilename(filename: string): string {
  const trimmed = filename.trim();
  if (
    !trimmed ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    !trimmed.endsWith(".json")
  ) {
    throw new Error("Invalid event filename");
  }
  return trimmed;
}

function isValidIsoTimestampWithOffset(value: string): boolean {
  const date = ISO_TIMESTAMP_WITH_OFFSET.exec(value)?.[1];
  if (!date || !Number.isFinite(Date.parse(value))) return false;
  const midnight = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(midnight.getTime()) && midnight.toISOString().startsWith(date);
}

const EVENT_RUN_ID_PREFIX = "event:";

export function eventRunId(filename: string): string {
  return `${EVENT_RUN_ID_PREFIX}${filename.replace(/\.json$/i, "")}`;
}

export function isEventRunId(id: string): boolean {
  return id.startsWith(EVENT_RUN_ID_PREFIX);
}

export function eventRunName(id: string): string | undefined {
  if (!isEventRunId(id)) return undefined;
  return id.slice(EVENT_RUN_ID_PREFIX.length).split(":")[0] || undefined;
}

export function parseEventPayload(content: string, filename: string): EventPayload {
  return parseStoredEvent(content, filename).payload;
}
export function parseStoredEvent(content: string, filename: string) {
  const data = parseJsonSchemaValue(content, EventFileSchema, (detail, kind) =>
    kind === "shape"
      ? `Expected top-level JSON object in ${filename}`
      : `Malformed event file ${filename}: ${detail}`,
  );
  const { type, conversationId, text } = data;
  if (!type || !conversationId || !text) {
    throw new Error(`Missing required fields (type, conversationId, text) in ${filename}`);
  }
  return {
    personalSchedule: data.personalSchedule === true,
    registrationId: data.registrationId,
    payload: eventPayload({ ...data, type, conversationId, text }, filename),
  };
}

export function buildEventPayload(input: EventPayloadInput): EventPayload {
  return eventPayload(input);
}

function validateEventDestination({
  platform,
  conversationId,
  thread,
  parentMessageId,
}: EventPayloadInput) {
  if (parentMessageId !== undefined && (platform !== "discord" || thread !== undefined))
    throw new Error("A parent message is only a destination for a Discord reply outside a thread");
  const suffix = thread === undefined ? parentMessageId : thread;
  if (suffix === undefined) return;
  if (
    typeof suffix !== "string" ||
    suffix.trim() !== suffix ||
    platformThreadOf(makeThreadSessionKey(conversationId, suffix)) !== suffix
  )
    throw new Error("Invalid event destination");
}

function eventPayload(input: EventPayloadInput, filename?: string): EventPayload {
  validateEventDestination(input);
  const { platform, conversationId, conversationKind, thread, parentMessageId, userId, text } =
    input;
  const base = {
    platform,
    conversationId,
    conversationKind,
    thread,
    parentMessageId,
    userId,
    text,
  };
  const type = input.type;
  const missing = (field: string) =>
    new Error(
      filename === undefined
        ? `\`${field}\` is required for ${type} events`
        : `Missing '${field}' field for ${type} event in ${filename}`,
    );
  switch (type) {
    case "immediate":
      return { type, ...base };
    case "one-shot": {
      if (!input.at) throw missing("at");
      if (!isValidIsoTimestampWithOffset(input.at)) {
        throw new Error(
          filename === undefined
            ? "`at` must be a valid ISO 8601 timestamp with UTC offset"
            : `Invalid 'at' field for one-shot event in ${filename}: expected a valid ISO 8601 timestamp with UTC offset`,
        );
      }
      return { type, ...base, at: input.at };
    }
    case "periodic":
      if (!input.schedule) throw missing("schedule");
      if (!input.timezone) throw missing("timezone");
      if (filename === undefined) upcomingRuns(input.schedule, input.timezone, 1);
      return { type, ...base, schedule: input.schedule, timezone: input.timezone };
  }
}

interface ScheduleDefinition {
  thread?: string;
  channel: string;
  text: string;
  cron: string;
  timezone: string;
}
export function scheduleDefinitionHash({
  channel,
  thread,
  text,
  cron,
  timezone,
}: ScheduleDefinition) {
  const canonical = JSON.stringify([
    "mikan-schedule-v2",
    channel,
    thread ?? null,
    cron.split(" ").filter(Boolean).join(" "),
    timezone.trim(),
    text.normalize("NFC").replaceAll("\r\n", "\n").trim(),
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}
interface EventFileReader {
  read(name: string): { content: string };
}
export function periodicDefinition(files: EventFileReader, file: string) {
  try {
    const stored = parseStoredEvent(files.read(validateEventFilename(file)).content, file);
    const { payload } = stored;
    if (stored.personalSchedule || payload.type !== "periodic") return undefined;
    const { conversationId: channel, thread, text, schedule: cron, timezone } = payload;
    const sha256 = scheduleDefinitionHash({ channel, thread, text, cron, timezone });
    return { payload, summary: { file, channel, thread, sha256, cron, timezone, text } };
  } catch {
    return undefined;
  }
}
export function periodicDefinitions(files: EventFileReader & { list(): string[] }) {
  return files
    .list()
    .toSorted()
    .flatMap((file) => periodicDefinition(files, file)?.summary ?? []);
}

export function upcomingRuns(schedule: string, timezone: string, count: number): Date[] {
  try {
    return new Cron(schedule, { timezone, paused: true }).nextRuns(count);
  } catch (error) {
    throw new Error(
      `Invalid cron \`schedule\` "${schedule}" or \`timezone\` "${timezone}": ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

type PrivateTiming =
  | { text: string; at: string }
  | { text: string; cron: string; timezone: string };
type PublishedSchedule = Pick<RegisteredEventFile, "current" | "content" | "identity">;
interface PrivateScheduleFilesOptions {
  bind: ReturnType<typeof bindSchedulePublication<PublishedSchedule>>;
  recover: {
    (): EventScan;
    forRegisteredTick(): EventScan;
  };
}
function scheduleKey(address: OfficeAddress, id: string, identity: string) {
  return JSON.stringify([address.platform, address.conversationId, id, identity]);
}
function personalScheduleFilename(registrationId: string): string {
  return `work-${registrationId}.json`;
}

export function personalScheduleFiles({ bind, recover }: PrivateScheduleFilesOptions) {
  return (lookup: Parameters<typeof bind>[0]) => {
    const forWork = bind(lookup);
    return {
      register(record: object, timing: PrivateTiming) {
        const binding = forWork(record);
        const { address } = binding;
        const registrationId = randomUUID();
        const name = personalScheduleFilename(registrationId);
        const payload =
          "at" in timing
            ? { type: "one-shot", at: timing.at }
            : { type: "periodic", schedule: timing.cron, timezone: timing.timezone };
        const content =
          JSON.stringify({
            ...payload,
            platform: address.platform,
            conversationId: address.conversationId,
            conversationKind: "direct",
            text: timing.text,
            personalSchedule: true,
            registrationId,
          }) + "\n";
        const file = binding.publish(name, content);
        if (!file.current() || file.content !== content)
          throw new Error("Schedule registration changed");
        return scheduleKey(address, registrationId, file.identity);
      },
      recover(phase?: "tick") {
        const definitions = new Map<string, PrivateTiming & { current(): boolean }>();
        for (const {
          address,
          record: { filename, file },
        } of (phase === "tick" ? recover.forRegisteredTick() : recover()).records) {
          let record;
          try {
            record = parseStoredEvent(file.content, filename);
          } catch {
            continue;
          }
          const { payload, personalSchedule, registrationId } = record;
          if (
            !personalSchedule ||
            !registrationId ||
            filename !== personalScheduleFilename(registrationId) ||
            payload.platform !== address.platform ||
            payload.conversationId !== address.conversationId ||
            payload.conversationKind !== "direct" ||
            payload.type === "immediate" ||
            !file.current()
          )
            continue;
          const timing =
            payload.type === "one-shot"
              ? { at: payload.at }
              : { cron: payload.schedule, timezone: payload.timezone };
          definitions.set(scheduleKey(address, registrationId, file.identity), {
            ...timing,
            text: payload.text,
            current: file.current,
          });
        }
        return definitions;
      },
    };
  };
}
const issuingEvents = new WeakMap<
  EventRecord,
  { address: OfficeAddress; registrationId: string; file: RegisteredEventFile }
>();
export function takeEventRegistration(record: EventRecord) {
  const registration = issuingEvents.get(record);
  issuingEvents.delete(record);
  return registration;
}
export class OfficeEventStore implements EventStore {
  readonly address: OfficeAddress;

  constructor(
    private readonly records: BoundEventFiles,
    private readonly scheduler?: EventScheduleSink,
    private readonly pendingSchedule?: (id: string) => string | undefined,
  ) {
    this.address = records.address;
  }

  async create(filename: string, payload: EventPayload): Promise<{ size: number }> {
    const safeFilename = validateEventFilename(filename);
    this.assertOwnPayload(payload);
    try {
      return await this.writeRecord(safeFilename, payload);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST")
        throw new Error(`Event ${safeFilename} already exists`, { cause: err });
      throw err;
    }
  }
  async list() {
    return this.records
      .list()
      .toSorted()
      .flatMap((filename) => {
        const file = this.records.read(filename);
        let record;
        let nextRun: string | undefined;
        try {
          record = parseStoredEvent(file.content, filename);
          const { payload } = record;
          if (!record.personalSchedule && payload.type === "periodic")
            nextRun = upcomingRuns(payload.schedule, payload.timezone, 1)[0]?.toISOString();
          if (payload.type === "one-shot") nextRun = payload.at;
        } catch {
          record = undefined;
        }
        const payload = record?.payload ?? null;
        if (record?.personalSchedule) {
          if (
            !record.registrationId ||
            filename !== personalScheduleFilename(record.registrationId)
          )
            return [];
          nextRun = this.pendingSchedule?.(
            scheduleKey(this.address, record.registrationId, file.identity),
          );
          if (!nextRun) return [];
        }
        return [{ filename, payload, nextRun, size: file.size, mtimeMs: file.mtimeMs }];
      });
  }
  async listSummaries() {
    const entries = await this.list();
    return entries.map((entry) => {
      const payload = entry.payload;
      return {
        name: entry.filename,
        officePlatform: this.address.platform,
        officeConversationId: this.address.conversationId,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        type: payload?.type ?? null,
        platform: payload?.platform ?? null,
        conversationId: payload?.conversationId ?? null,
        thread: payload?.thread,
        parentMessageId: payload?.parentMessageId,
        text: payload?.text ?? null,
        at: payload?.type === "one-shot" ? payload.at : null,
        schedule: payload?.type === "periodic" ? payload.schedule : null,
        timezone: payload?.type === "periodic" ? payload.timezone : null,
      };
    });
  }

  private readRecord(name: string) {
    try {
      return this.records.read(name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT")
        throw new Error(`Event ${name} not found in the current office`, { cause: err });
      throw err;
    }
  }
  async read(filename: string) {
    const name = validateEventFilename(filename),
      file = this.readRecord(name);
    return {
      filename: name,
      payload: parseEventPayload(file.content, name),
      size: file.size,
      mtimeMs: file.mtimeMs,
    };
  }
  async update(filename: string, payload: EventPayload) {
    const name = validateEventFilename(filename);
    this.assertOwnPayload(payload);
    const previous = this.readRecord(name);
    const original = parseEventPayload(previous.content, name);
    this.assertOwnPayload({
      ...original,
      platform: original.platform?.toLowerCase() ?? this.address.platform,
    });
    const { thread, parentMessageId } = original;
    return this.writeRecord(name, { ...payload, thread, parentMessageId }, previous);
  }
  async delete(filename: string) {
    const name = validateEventFilename(filename),
      file = this.readRecord(name);
    this.scheduler?.cancelRecord(this.address, name);
    file.retire();
  }
  private assertOwnPayload(payload: EventPayload): void {
    if (
      payload.platform !== this.address.platform ||
      payload.conversationId !== this.address.conversationId
    ) {
      throw new Error("Event payload must address the current office");
    }
  }

  private async writeRecord(
    safeFilename: string,
    payload: EventPayload,
    previous?: RegisteredEventFile,
  ): Promise<{ size: number }> {
    const stored = Object.freeze({ ...payload });
    validateEventDestination(stored);
    const registrationId = randomUUID();
    const encoded = JSON.stringify({ ...stored, registrationId }) + "\n";
    const file = this.records.publish(safeFilename, encoded, previous?.identity);
    if (file.content !== encoded) throw new Error("Schedule registration was replaced");
    if (this.scheduler) {
      const record = Object.freeze({
        filename: safeFilename,
        payload: stored,
        size: file.size,
        mtimeMs: file.mtimeMs,
      });
      issuingEvents.set(record, { address: this.address, registrationId, file });
      try {
        this.scheduler.scheduleRecord(record);
      } finally {
        issuingEvents.delete(record);
      }
    }
    return { size: file.size };
  }
}
