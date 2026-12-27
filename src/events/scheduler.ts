import { Cron } from "croner";
import type { RegisteredEventFile } from "./types.js";
import type { ConnectNotices, QueueOutcome } from "../runtime/types.js";
import { createRegistrationSource } from "../runtime/registered-notice.js";
import * as log from "../log.js";
import { officeKey } from "../office/index.js";
import { reportUserFacingError } from "../observability/index.js";
import type { OfficeAddress, ScheduleScan } from "../office/types.js";
import {
  takeEventRegistration,
  eventRunId,
  eventRunName,
  parseStoredEvent,
  periodicDefinition,
} from "./index.js";
import { makeScheduledRunSessionKey, scheduledRunEventOf } from "../sessions/session-key.js";
import type { EventRecord, EventScheduleSink, MikanEvent, PeriodicEventInfo } from "./types.js";
import { isRecord } from "../unknown-values.js";

const NODE_MAX_TIMEOUT_MS = 2 ** 31 - 1;

interface Scheduled {
  address: OfficeAddress;
  filename: string;
  registrationId: string;
  file: Pick<RegisteredEventFile, "current" | "retire" | "registeredTime">;
  event: MikanEvent;
  timer?: NodeJS.Timeout;
  cron?: Cron;
  tickAwaitingDelivery?: boolean;
}

function retireRejectedStoredSchedule(file: Scheduled["file"], reason: string): false {
  log.logWarning(`Rejecting stored schedule: ${reason}`);
  try {
    file.retire();
  } catch (error) {
    if (!isRecord(error) || error.code !== "EACCES") throw error;
    log.logWarning("Could not retire rejected stored schedule: permission denied (EACCES)");
  }
  return false;
}

export class EventScheduler implements EventScheduleSink {
  private readonly scheduled = new Map<string, Scheduled>();

  readonly #register: ReturnType<typeof createRegistrationSource>;
  constructor(
    private readonly recover: () => ScheduleScan<{
      address: OfficeAddress;
      record: { filename: string; file: RegisteredEventFile };
    }>,
    connect: ConnectNotices,
  ) {
    this.#register = createRegistrationSource(connect);
  }

  start(): void {
    const { records, accessDenied, unsafe } = this.recover();
    if (accessDenied) log.logWarning("Some reminders could not be read.");
    for (const { path, reason } of unsafe)
      log.logWarning(`Skipping unsafe reminder file ${path} (${reason})`);
    let loaded = 0;
    for (const {
      address,
      record: { filename, file },
    } of records) {
      let stored: ReturnType<typeof parseStoredEvent>;
      try {
        stored = parseStoredEvent(file.content, filename);
      } catch {
        retireRejectedStoredSchedule(file, "invalid record");
        continue;
      }
      const { payload, registrationId, personalSchedule } = stored;
      if (personalSchedule) continue;
      if (
        this.#scheduleRecord(
          address,
          { filename, payload, size: 0, mtimeMs: 0 },
          registrationId ?? file.identity,
          file,
          (reason) => retireRejectedStoredSchedule(file, reason),
        )
      )
        loaded++;
    }
    log.logInfo(`Event scheduler started, tracking ${loaded} records`);
  }

  stop(): void {
    for (const entry of this.scheduled.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.cron?.stop();
    }
    this.scheduled.clear();
    log.logInfo("Event scheduler stopped");
  }

  scheduledCount(): number {
    return this.scheduled.size;
  }

  periodicEvents(address: OfficeAddress): PeriodicEventInfo[] {
    const prefix = `${officeKey(address)}/`;
    const results: PeriodicEventInfo[] = [];
    for (const [key, entry] of this.scheduled) {
      if (!key.startsWith(prefix) || entry.event.type !== "periodic" || !entry.cron) continue;
      results.push({
        platform: entry.event.platform,
        conversationId: entry.event.conversationId,
        text: entry.event.text,
        schedule: entry.event.schedule,
        nextRun: entry.cron.nextRun()?.toISOString() ?? null,
      });
    }
    return results;
  }

  scheduleRecord(record: EventRecord): void {
    const issued = takeEventRegistration(record);
    if (issued) this.#scheduleRecord(issued.address, record, issued.registrationId, issued.file);
  }
  #scheduleRecord(
    address: OfficeAddress,
    record: EventRecord,
    registrationId: string,
    file: Scheduled["file"],
    rejectStored?: (reason: string) => false,
  ): boolean {
    const key = this.key(address, record.filename);
    this.cancelKey(key);
    let event: MikanEvent;
    try {
      event = this.resolve(record, address);
    } catch {
      if (rejectStored) return rejectStored("invalid office address");
      log.logWarning("Rejecting event: invalid office address");
      file.retire();
      return false;
    }
    const entry: Scheduled = {
      address: Object.freeze({ ...address }),
      filename: record.filename,
      registrationId,
      file,
      event,
    };
    switch (event.type) {
      case "immediate":
        this.execute(entry);
        return true;
      case "one-shot": {
        const delay = new Date(event.at).getTime() - Date.now();
        if (delay <= 0) {
          log.logInfo(
            `One-shot event is ${Math.round(-delay / 1000)}s late, firing now: ${record.filename}`,
          );
          this.execute(entry);
          return true;
        }
        this.scheduled.set(key, entry);
        this.armOneShot(key, entry, new Date(event.at).getTime());
        return true;
      }
      case "periodic":
        try {
          entry.cron = new Cron(event.schedule, { timezone: event.timezone }, (cron) => {
            const tick = cron.currentRun();
            if (tick) this.execute(entry, false, tick.toISOString());
          });
        } catch {
          if (rejectStored) return rejectStored("invalid cron schedule");
          log.logWarning("Rejecting event: invalid cron schedule");
          file.retire();
          return false;
        }
        this.scheduled.set(key, entry);
        return true;
      default:
        event satisfies never;
        return false;
    }
  }

  cancelRecord(address: OfficeAddress, filename: string): void {
    this.cancelKey(this.key(address, filename));
  }

  private armOneShot(key: string, entry: Scheduled, atMs: number): void {
    const delay = atMs - Date.now();
    if (delay > NODE_MAX_TIMEOUT_MS) {
      entry.timer = setTimeout(() => this.armOneShot(key, entry, atMs), NODE_MAX_TIMEOUT_MS);
      return;
    }
    entry.timer = setTimeout(() => {
      this.scheduled.delete(key);
      this.execute(entry);
    }, delay);
  }

  private key(address: OfficeAddress, filename: string): string {
    return `${officeKey(address)}/${filename}`;
  }

  private cancelKey(key: string): void {
    const entry = this.scheduled.get(key);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.cron?.stop();
    this.scheduled.delete(key);
  }

  private resolve(record: EventRecord, address: OfficeAddress): MikanEvent {
    const { payload } = record;
    const platform = (payload.platform ?? address.platform).toLowerCase();
    if (platform !== address.platform || payload.conversationId !== address.conversationId)
      throw new Error("event payload does not address its owning office");
    return { ...payload, platform, conversationKind: payload.conversationKind ?? "shared" };
  }
  private execute(entry: Scheduled, deleteAfter = true, tick?: string): void {
    const { event, address, filename } = entry,
      key = this.key(address, filename);
    if (!entry.file.current()) {
      this.cancelKey(key);
      return;
    }
    if (tick && entry.tickAwaitingDelivery) return;
    entry.tickAwaitingDelivery = tick !== undefined;
    this.scheduled.set(key, entry);
    const occurrence = eventRunId(filename);
    const deliver = this.#register({
      address,
      sessionKey: tick
        ? makeScheduledRunSessionKey(
            address.conversationId,
            eventRunName(occurrence) ?? filename,
            tick,
          )
        : address.conversationId,
      thread: undefined,
      kind: "scheduled",
      occurrence,
      fireId: JSON.stringify([
        entry.registrationId,
        tick ??
          (event.type === "one-shot"
            ? new Date(event.at).toISOString()
            : entry.file.registeredTime),
      ]),
    });
    void deliver({ kind: "scheduled", text: buildEventPrompt(event) })
      .then(
        (outcome) => {
          if (this.scheduled.get(key) !== entry) return;
          if (outcome !== "accepted") this.reportQueueFailure(entry, deleteAfter, outcome);
          if (deleteAfter) {
            this.scheduled.delete(key);
            if (outcome === "accepted") entry.file.retire();
          }
        },
        () => log.logWarning("Scheduled event queue admission unconfirmed"),
      )
      .catch(() => log.logWarning("Scheduled event queue outcome handling failed"))
      .finally(() => {
        entry.tickAwaitingDelivery = false;
      });
  }
  private reportQueueFailure(entry: Scheduled, deleteAfter: boolean, outcome: QueueOutcome): void {
    reportUserFacingError(new Error(`Scheduled event delivery failed: queue ${outcome}`), {
      domain: "events",
      surface: "event_delivery",
      operation: "event_execute",
      severity: "error",
      platform: entry.event.platform,
      context: {
        failure: `queue_${outcome}`,
        filename: entry.filename,
        eventType: entry.event.type,
        conversationId: entry.event.conversationId,
        conversationKind: entry.event.conversationKind,
        deleteAfter,
        triggeredByEventFile: true,
        textLength: entry.event.text.length,
      },
    });
  }
}

export function periodicRunDefinition(
  files: Parameters<typeof periodicDefinition>[0],
  address: OfficeAddress,
  occurrence: string,
  sessionKey: string,
) {
  const name = scheduledRunEventOf(sessionKey);
  if (name === undefined || eventRunName(occurrence) !== name) return undefined;
  const file = `${name}.json`;
  const definition = eventRunId(file) === occurrence ? periodicDefinition(files, file) : undefined;
  if (!definition) return undefined;
  const { payload, summary } = definition;
  const platform = (payload.platform ?? address.platform).toLowerCase();
  if (platform !== address.platform || payload.conversationId !== address.conversationId)
    return undefined;
  const conversationKind = payload.conversationKind ?? "shared";
  return {
    file,
    sha256: summary.sha256,
    prompt: buildEventPrompt({ ...payload, platform, conversationKind }),
  };
}

export function buildEventPrompt(event: MikanEvent): string {
  switch (event.type) {
    case "one-shot":
      return [
        "Please deliver the following reminder to the user in a short, natural way.",
        "Do not greet, do not introduce yourself, and do not ask generic follow-up questions.",
        "",
        `Reminder: ${event.text}`,
      ].join("\n");
    case "periodic":
      return [
        "Handle the following recurring task.",
        "Respond concisely.",
        "",
        `Task: ${event.text}`,
      ].join("\n");
    case "immediate":
      return [
        "Handle the following event/update in a concise, context-appropriate way.",
        "If it reads like a reminder or follow-up, deliver it directly without greeting or generic offers to help.",
        "",
        `Event: ${event.text}`,
      ].join("\n");
  }
}
