import { Cron } from "croner";
import type { ConnectNotices, QueueOutcome } from "../runtime/types.js";
import { createRegistrationSource } from "../runtime/registered-notice.js";
import * as log from "../log.js";
import { officeKey } from "../office/index.js";
import { reportUserFacingError } from "../observability/index.js";
import type { OfficeAddress } from "../office/types.js";
import {
  takeEventRegistration,
  eventRunId,
  eventRunName,
  parseStoredEvent,
  periodicDefinition,
  scheduleDefinitionHash,
} from "./index.js";
import { makeThreadSessionKey } from "../sessions/session-key.js";
import type {
  EventPayload,
  EventScan,
  EventRecord,
  EventScheduleSink,
  MikanEvent,
  PeriodicEventInfo,
  RegisteredEventFile,
} from "./types.js";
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

function retireRejectedSchedule(
  file: Scheduled["file"],
  reason: string,
  source: "stored schedule" | "event",
): false {
  log.logWarning(`Rejecting ${source}: ${reason}`);
  try {
    file.retire();
  } catch (error) {
    if (source !== "stored schedule" || !isRecord(error) || error.code !== "EACCES") throw error;
    log.logWarning("Could not retire rejected stored schedule: permission denied (EACCES)");
  }
  return false;
}

function stopEntry(entry: Scheduled): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.cron?.stop();
}

export class EventScheduler implements EventScheduleSink {
  private readonly scheduled = new Map<string, Scheduled>();

  readonly #register: ReturnType<typeof createRegistrationSource>;
  constructor(
    private readonly recover: () => EventScan,
    connect: ConnectNotices,
    private readonly project?: (address: OfficeAddress) => boolean,
  ) {
    this.#register = createRegistrationSource(connect);
  }

  start(): void {
    const { records, accessDenied, unsafe } = this.recover();
    if (this.project && records.some(({ address }) => this.project!(address)))
      throw Error(
        "A Slack DM selected for SSH still has reminders. Remove the binding and cancel its reminders before changing computers.",
      );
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
        retireRejectedSchedule(file, "invalid record", "stored schedule");
        continue;
      }
      const { payload, registrationId, personalSchedule } = stored;
      if (personalSchedule) continue;
      if (
        this.#scheduleRecord(
          address,
          { filename, payload },
          registrationId ?? file.identity,
          file,
          "stored schedule",
        )
      )
        loaded++;
    }
    log.logInfo(`Event scheduler started, tracking ${loaded} records`);
  }

  stop(): void {
    for (const entry of this.scheduled.values()) stopEntry(entry);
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
        thread: entry.event.thread,
        parentMessageId: entry.event.parentMessageId,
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
    { filename, payload }: Pick<EventRecord, "filename" | "payload">,
    registrationId: string,
    file: Scheduled["file"],
    source: "stored schedule" | "event" = "event",
  ): boolean {
    const key = this.key(address, filename);
    this.cancelKey(key);
    let event: MikanEvent | undefined;
    try {
      event = resolveOwnedEvent(payload, address);
    } catch {}
    if (!event) return retireRejectedSchedule(file, "invalid office address", source);
    const entry: Scheduled = {
      address: Object.freeze({ ...address }),
      filename,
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
            `One-shot event is ${Math.round(-delay / 1000)}s late, firing now: ${filename}`,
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
            if (tick) this.execute(entry, tick.toISOString());
          });
        } catch {
          return retireRejectedSchedule(file, "invalid cron schedule", source);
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
    stopEntry(entry);
    this.scheduled.delete(key);
  }

  private execute(entry: Scheduled, tick?: string): void {
    const deleteAfter = tick === undefined;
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
      sessionKey: eventSessionKey(event),
      thread: event.thread,
      kind: "scheduled",
      occurrence,
      scheduleDefinitionHash:
        event.type === "periodic" && address.platform === "slack"
          ? scheduleDefinitionHash({
              channel: address.conversationId,
              thread: event.thread,
              text: event.text,
              cron: event.schedule,
              timezone: event.timezone,
            })
          : undefined,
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
        () => {
          if (deleteAfter && this.scheduled.get(key) === entry) this.scheduled.delete(key);
          log.logWarning("Scheduled event queue admission unconfirmed");
        },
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

function eventSessionKey({ conversationId, thread, parentMessageId }: MikanEvent) {
  const suffix = thread ?? parentMessageId;
  return suffix === undefined ? conversationId : makeThreadSessionKey(conversationId, suffix);
}

export function periodicRunDefinition(
  files: Parameters<typeof periodicDefinition>[0],
  address: OfficeAddress,
  occurrence: string,
  sessionKey: string,
) {
  const name = eventRunName(occurrence);
  if (name === undefined) return undefined;
  const file = `${name}.json`;
  const definition = eventRunId(file) === occurrence ? periodicDefinition(files, file) : undefined;
  if (!definition) return undefined;
  const event = resolveOwnedEvent(definition.payload, address);
  if (!event || eventSessionKey(event) !== sessionKey) return undefined;
  return { file, sha256: definition.summary.sha256, prompt: buildEventPrompt(event) };
}

function resolveOwnedEvent(payload: EventPayload, address: OfficeAddress): MikanEvent | undefined {
  const platform = (payload.platform ?? address.platform).toLowerCase();
  if (platform !== address.platform || payload.conversationId !== address.conversationId)
    return undefined;
  return { ...payload, platform, conversationKind: payload.conversationKind ?? "shared" };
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
