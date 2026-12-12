import type { OfficeAddress } from "../office/types.js";

import type {
  EventPayload,
  EventRecord,
  EventStore,
  EventScheduleSink,
  EventFilePayload,
  EventPayloadInput,
} from "./types.js";

import { Cron } from "croner";
import { errorMessage } from "../unknown-values.js";
import { type Static, Type } from "typebox";
import { parseJsonSchemaValue } from "../file-guards.js";

export const EventTypeSchema = Type.Union([
  Type.Literal("immediate"),
  Type.Literal("one-shot"),
  Type.Literal("periodic"),
]);

const EventFileSchema = Type.Object({
  personalSchedule: Type.Optional(Type.Boolean()),
  registrationId: Type.Optional(Type.String({ minLength: 1 })),
  type: Type.Optional(EventTypeSchema),
  platform: Type.Optional(Type.String()),
  conversationId: Type.Optional(Type.String()),
  conversationKind: Type.Optional(Type.Union([Type.Literal("direct"), Type.Literal("shared")])),
  userId: Type.Optional(Type.String()),
  text: Type.Optional(Type.String()),
  at: Type.Optional(Type.String()),
  schedule: Type.Optional(Type.String()),
  timezone: Type.Optional(Type.String()),
});

type EventFileData = Static<typeof EventFileSchema>;

const ISO_TIMESTAMP_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-](\d{2}):(\d{2}))$/;

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leapYear ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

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
  const match = ISO_TIMESTAMP_WITH_OFFSET.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const offsetHour = match[8] === undefined ? 0 : Number(match[8]);
  const offsetMinute = match[9] === undefined ? 0 : Number(match[9]);

  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth(year, month) &&
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59 &&
    second >= 0 &&
    second <= 59 &&
    offsetHour >= 0 &&
    offsetHour <= 23 &&
    offsetMinute >= 0 &&
    offsetMinute <= 59 &&
    Number.isFinite(Date.parse(value))
  );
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

export function parseEventPayload(content: string, filename: string): EventFilePayload {
  return parseStoredEvent(content, filename).payload;
}
export function parseStoredEvent(content: string, filename: string) {
  const data: EventFileData = parseJsonSchemaValue(content, EventFileSchema, (detail, kind) =>
    kind === "shape"
      ? `Expected top-level JSON object in ${filename}`
      : `Malformed event file ${filename}: ${detail}`,
  );
  return {
    personalSchedule: data.personalSchedule === true,
    registrationId: data.registrationId,
    payload: normalizeEvent(data, filename),
  };
}
function normalizeEvent(data: EventFileData, filename: string): EventFilePayload {
  const { type, conversationId, text } = data;

  if (!type || !conversationId || !text) {
    throw new Error(`Missing required fields (type, conversationId, text) in ${filename}`);
  }

  const base = {
    platform: data.platform,
    conversationId,
    conversationKind: data.conversationKind,
    userId: data.userId,
    text,
  };

  switch (type) {
    case "immediate":
      return { type, ...base };

    case "one-shot":
      if (typeof data.at !== "string" || data.at.length === 0) {
        throw new Error(`Missing 'at' field for one-shot event in ${filename}`);
      }
      if (!isValidIsoTimestampWithOffset(data.at)) {
        throw new Error(
          `Invalid 'at' field for one-shot event in ${filename}: expected a valid ISO 8601 timestamp with UTC offset`,
        );
      }
      return { type, ...base, at: data.at };

    case "periodic":
      if (typeof data.schedule !== "string" || data.schedule.length === 0) {
        throw new Error(`Missing 'schedule' field for periodic event in ${filename}`);
      }
      if (typeof data.timezone !== "string" || data.timezone.length === 0) {
        throw new Error(`Missing 'timezone' field for periodic event in ${filename}`);
      }
      return { type, ...base, schedule: data.schedule, timezone: data.timezone };
  }
}

export function buildEventPayload(input: EventPayloadInput): EventFilePayload {
  const base = {
    platform: input.platform,
    conversationId: input.conversationId,
    conversationKind: input.conversationKind,
    userId: input.userId,
    text: input.text,
  };

  switch (input.type) {
    case "immediate":
      return { type: "immediate", ...base };

    case "one-shot": {
      if (!input.at) {
        throw new Error("`at` is required for one-shot events");
      }
      if (!isValidIsoTimestampWithOffset(input.at)) {
        throw new Error("`at` must be a valid ISO 8601 timestamp with UTC offset");
      }
      return { type: "one-shot", ...base, at: input.at };
    }

    case "periodic":
      if (!input.schedule) {
        throw new Error("`schedule` is required for periodic events");
      }
      if (!input.timezone) {
        throw new Error("`timezone` is required for periodic events");
      }
      upcomingRuns(input.schedule, input.timezone, 1);
      return { type: "periodic", ...base, schedule: input.schedule, timezone: input.timezone };
  }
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

import { createRegisteredFile, registeredEventFile } from "./registered-file.js";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateFile } from "../file-guards.js";
import type { Office } from "../office/types.js";

export function officeEventsDir(office: Office): string {
  return join(office.stateDir, "events");
}

type PrivateTiming =
  | { text: string; at: string }
  | { text: string; cron: string; timezone: string };
interface PrivateScheduleFilesOptions {
  stateDir: string;
  directory(platform: string, office: string): string;
  recover(): readonly {
    address: OfficeAddress;
    record: { filename: string; file: ReturnType<typeof registeredEventFile> };
  }[];
}
const scheduleKey = (platform: string, office: string, id: string, identity: string) =>
  JSON.stringify([platform, office, id, identity]);
export function personalScheduleFiles({
  stateDir,
  directory,
  recover,
}: PrivateScheduleFilesOptions) {
  const root = lstatSync(stateDir, { bigint: true });
  const rootId = `${root.dev}:${root.ino}`;
  return {
    register(platform: string, office: string, timing: PrivateTiming) {
      const registrationId = randomUUID(),
        name = `work-${registrationId}.json`;
      const payload =
        "at" in timing
          ? { type: "one-shot", at: timing.at }
          : { type: "periodic", schedule: timing.cron, timezone: timing.timezone };
      const content =
        JSON.stringify({
          ...payload,
          platform,
          conversationId: office,
          conversationKind: "direct",
          text: timing.text,
          personalSchedule: true,
          registrationId,
        }) + "\n";
      const file = createRegisteredFile(directory(platform, office), rootId, name, (path) =>
        atomicWritePrivateFile(path, content, true),
      );
      if (!file.current() || file.content !== content)
        throw new Error("Schedule registration changed");
      return scheduleKey(platform, office, registrationId, file.identity);
    },
    recover() {
      const definitions = new Map<string, PrivateTiming & { current(): boolean }>();
      for (const {
        address,
        record: { filename, file },
      } of recover()) {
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
          filename !== `work-${registrationId}.json` ||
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
        definitions.set(
          scheduleKey(address.platform, address.conversationId, registrationId, file.identity),
          { ...timing, text: payload.text, current: file.current },
        );
      }
      return definitions;
    },
  };
}
const issuingEvents = new WeakMap<
  EventRecord,
  { address: OfficeAddress; registrationId: string; file: ReturnType<typeof registeredEventFile> }
>();
export function takeEventRegistration(record: EventRecord) {
  const address = issuingEvents.get(record);
  issuingEvents.delete(record);
  return address;
}
export class OfficeEventStore implements EventStore {
  readonly address: OfficeAddress;
  private readonly eventsDir: string;

  constructor(
    private readonly office: Office,
    private readonly scheduler?: EventScheduleSink,
  ) {
    this.address = office.address;
    this.eventsDir = officeEventsDir(office);
  }

  async create(filename: string, payload: EventPayload): Promise<{ path: string; size: number }> {
    const safeFilename = validateEventFilename(filename);
    this.assertOwnPayload(payload);
    const filePath = join(this.eventsDir, safeFilename);
    if (existsSync(filePath)) {
      throw new Error(`Event ${safeFilename} already exists`);
    }
    return this.writeRecord(safeFilename, payload, true);
  }

  async list(): Promise<Array<Omit<EventRecord, "payload"> & { payload: EventPayload | null }>> {
    if (!existsSync(this.eventsDir)) return [];
    const entries = await readdir(this.eventsDir, { withFileTypes: true });
    const events = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map(async (entry) => {
          try {
            return await this.read(entry.name);
          } catch {
            try {
              const fileStat = await stat(join(this.eventsDir, entry.name));
              return {
                filename: entry.name,
                payload: null,
                size: fileStat.size,
                mtimeMs: fileStat.mtimeMs,
              };
            } catch {
              return null;
            }
          }
        }),
    );
    return events
      .filter((event) => event !== null)
      .toSorted((a, b) => a.filename.localeCompare(b.filename));
  }

  async read(filename: string): Promise<EventRecord> {
    const safeFilename = validateEventFilename(filename);
    const filePath = join(this.eventsDir, safeFilename);
    if (!existsSync(filePath)) {
      throw new Error(`Event ${safeFilename} not found in the current office`);
    }
    const [raw, fileStat] = await Promise.all([readFile(filePath, "utf-8"), stat(filePath)]);
    return {
      filename: safeFilename,
      payload: parseEventPayload(raw, safeFilename),
      size: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
    };
  }

  async update(filename: string, payload: EventPayload): Promise<{ path: string; size: number }> {
    const safeFilename = validateEventFilename(filename);
    this.assertOwnPayload(payload);
    if (!existsSync(join(this.eventsDir, safeFilename))) {
      throw new Error(`Event ${safeFilename} not found in the current office`);
    }
    return this.writeRecord(safeFilename, payload);
  }

  async delete(filename: string): Promise<void> {
    const safeFilename = validateEventFilename(filename);
    const filePath = join(this.eventsDir, safeFilename);
    if (!existsSync(filePath)) {
      throw new Error(`Event ${safeFilename} not found in the current office`);
    }
    this.scheduler?.cancelRecord(this.address, safeFilename);
    await rm(filePath, { force: true });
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
    exclusive = false,
  ): Promise<{ path: string; size: number }> {
    const stored = Object.freeze({ ...payload });
    await mkdir(this.eventsDir, { recursive: true, mode: 0o700 });
    const filePath = join(this.eventsDir, safeFilename);
    const registrationId = randomUUID();
    const encoded = JSON.stringify({ ...stored, registrationId }) + "\n";
    atomicWritePrivateFile(filePath, encoded, exclusive);
    const file = this.scheduler && registeredEventFile(this.eventsDir, safeFilename);
    if (file && file.content !== encoded) throw new Error("Schedule registration was replaced");
    const fileStat = await stat(filePath);
    if (this.scheduler && file) {
      const record = Object.freeze({
        filename: safeFilename,
        payload: stored,
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
      });
      issuingEvents.set(record, { address: this.address, registrationId, file });
      try {
        this.scheduler.scheduleRecord(record);
      } finally {
        issuingEvents.delete(record);
      }
    }
    return { path: filePath, size: fileStat.size };
  }
}
