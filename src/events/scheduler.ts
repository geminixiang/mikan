import { NoticeRecords } from "./notice-records.js";
import { Cron } from "croner";
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { ConnectNotices, QueueOutcome } from "../runtime/types.js";
import { createRegistrationSource } from "../runtime/registered-notice.js";
import * as log from "../log.js";
import { listRegisteredOffices, officeKey } from "../office/index.js";
import type { Workspace } from "../office/types.js";
import { reportUserFacingError } from "../observability/index.js";
import type { OfficeAddress } from "../office/types.js";
import {
  takeEventRegistration,
  eventRunId,
  officeEventsDir,
  parseStoredEvent,
  validateEventFilename,
} from "./index.js";
import type { EventRecord, EventScheduleSink, MikanEvent, PeriodicEventInfo } from "./types.js";
import { errorMessage } from "../unknown-values.js";

const NODE_MAX_TIMEOUT_MS = 2 ** 31 - 1;

interface Scheduled {
  address: OfficeAddress;
  filename: string;
  registrationId: string;
  remove(): void;
  event: MikanEvent;
  timer?: NodeJS.Timeout;
  cron?: Cron;
}

export class EventScheduler implements EventScheduleSink {
  private readonly scheduled = new Map<string, Scheduled>();

  readonly #register: ReturnType<typeof createRegistrationSource>;
  constructor(
    private readonly workspace: Workspace,
    connect: ConnectNotices,
  ) {
    this.#register = createRegistrationSource(connect);
  }

  start(): void {
    let loaded = 0;
    for (const record of listRegisteredOffices(this.workspace.stateDir)) {
      const office = this.workspace.office(record);
      const dir = officeEventsDir(office);
      if (!existsSync(dir)) continue;
      const records = new NoticeRecords(dir);
      const rows = records.list();
      const names = new Set(rows.map((row) => row.filename));
      for (const row of rows) {
        const remove = () => records.remove(row.filename, row.registration);
        try {
          const name = validateEventFilename(row.filename);
          if (name !== row.filename) throw new Error("Invalid notice alias");
          const legacy = join(dir, name);
          if (existsSync(legacy)) unlinkSync(legacy);
          const { payload } = parseStoredEvent(row.content, name);
          this.#scheduleRecord(
            office.address,
            {
              filename: row.filename,
              payload,
              size: Buffer.byteLength(row.content),
              mtimeMs: row.modified,
            },
            row.registration,
            remove,
          );
          loaded++;
        } catch (error) {
          log.logWarning(
            `Skipping invalid notice registration for ${office.key}`,
            errorMessage(error),
          );
        }
      }
      for (const filename of readdirSync(dir).filter(
        (name) => name.endsWith(".json") && !names.has(name),
      )) {
        const path = join(dir, filename);
        try {
          const { payload, registrationId } = parseStoredEvent(
            readFileSync(path, "utf-8"),
            filename,
          );
          this.#scheduleRecord(
            office.address,
            { filename, payload, size: 0, mtimeMs: 0 },
            registrationId ?? "legacy",
            () => this.removeFile(office.address, filename),
          );
          loaded++;
        } catch (error) {
          log.logWarning(
            `Removing unparseable event file ${filename} for ${office.key}`,
            errorMessage(error),
          );
          this.removeFile(office.address, filename);
        }
      }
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
    if (issued) this.#scheduleRecord(issued.address, record, issued.registrationId, issued.remove);
  }
  #scheduleRecord(
    address: OfficeAddress,
    record: EventRecord,
    registrationId: string,
    remove: () => void,
  ): void {
    const key = this.key(address, record.filename);
    this.cancelKey(key);
    let event: MikanEvent;
    try {
      event = this.resolve(record, address);
    } catch (error) {
      log.logWarning(`Rejecting event ${record.filename}`, errorMessage(error));
      remove();
      return;
    }
    const entry: Scheduled = {
      address: Object.freeze({ ...address }),
      filename: record.filename,
      registrationId,
      remove,
      event,
    };
    switch (event.type) {
      case "immediate":
        this.execute(entry);
        return;
      case "one-shot": {
        const delay = new Date(event.at).getTime() - Date.now();
        if (delay <= 0) {
          log.logInfo(
            `One-shot event is ${Math.round(-delay / 1000)}s late, firing now: ${record.filename}`,
          );
          this.execute(entry);
          return;
        }
        this.scheduled.set(key, entry);
        this.armOneShot(key, entry, new Date(event.at).getTime());
        return;
      }
      case "periodic":
        try {
          entry.cron = new Cron(event.schedule, { timezone: event.timezone }, (cron) => {
            const tick = cron.currentRun();
            if (tick) this.execute(entry, false, tick.toISOString());
          });
        } catch (error) {
          log.logWarning(`Invalid cron schedule for ${record.filename}`, String(error));
          remove();
          return;
        }
        this.scheduled.set(key, entry);
        return;
      default:
        event satisfies never;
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
    this.scheduled.set(key, entry);
    const deliver = this.#register({
      address,
      sessionKey: address.conversationId,
      thread: undefined,
      kind: "scheduled",
      occurrence: eventRunId(filename),
      fireId: JSON.stringify([filename, entry.registrationId, tick]),
    });
    void deliver({ kind: "scheduled", text: buildEventPrompt(event) })
      .then((outcome) => {
        if (this.scheduled.get(key) !== entry) return;
        if (outcome !== "accepted") this.reportQueueFailure(entry, deleteAfter, outcome);
        if (deleteAfter) {
          this.scheduled.delete(key);
          if (outcome === "accepted") entry.remove();
        }
      })
      .catch((error) => log.logWarning("Scheduled notice delivery failed", errorMessage(error)));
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

  private removeFile(address: OfficeAddress, filename: string): void {
    const path = join(officeEventsDir(this.workspace.office(address)), filename);
    try {
      unlinkSync(path);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code !== "ENOENT") {
        log.logWarning(`Failed to delete event file: ${filename}`, String(error));
      }
    }
  }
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
