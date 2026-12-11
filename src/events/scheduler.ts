import { Cron } from "croner";
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { ConversationKind, PlatformName } from "../office/types.js";
import type { MessagingBot } from "../runtime/types.js";
import * as log from "../log.js";
import { listRegisteredOffices, officeKey } from "../office/index.js";
import { createConversationEvent } from "../runtime/conversation-input.js";
import type { Workspace } from "../office/types.js";
import { reportUserFacingError } from "../observability/index.js";
import type { OfficeAddress } from "../office/types.js";
import { eventRunId, officeEventsDir, parseEventPayload } from "./index.js";
import type { EventRecord, EventScheduleSink, MikanEvent, PeriodicEventInfo } from "./types.js";
import { errorMessage } from "../unknown-values.js";

const NODE_MAX_TIMEOUT_MS = 2 ** 31 - 1;

interface Scheduled {
  address: OfficeAddress;
  filename: string;
  event: MikanEvent;
  bot: MessagingBot;
  timer?: NodeJS.Timeout;
  cron?: Cron;
}

export class EventScheduler implements EventScheduleSink {
  private readonly scheduled = new Map<string, Scheduled>();

  constructor(
    private readonly workspace: Workspace,
    private readonly botsByPlatform: Record<string, MessagingBot>,
  ) {}

  start(): void {
    let loaded = 0;
    for (const record of listRegisteredOffices(this.workspace.stateDir)) {
      const office = this.workspace.office(record);
      const dir = officeEventsDir(office);
      if (!existsSync(dir)) continue;
      for (const filename of readdirSync(dir).filter((name) => name.endsWith(".json"))) {
        const path = join(dir, filename);
        try {
          const payload = parseEventPayload(readFileSync(path, "utf-8"), filename);
          this.scheduleRecord(office.address, { filename, payload, size: 0, mtimeMs: 0 });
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

  scheduleRecord(address: OfficeAddress, record: EventRecord): void {
    const key = this.key(address, record.filename);
    this.cancelKey(key);
    let resolved: { event: MikanEvent; bot: MessagingBot };
    try {
      resolved = this.resolve(record, address);
    } catch (error) {
      log.logWarning(`Rejecting event ${record.filename}`, errorMessage(error));
      this.removeFile(address, record.filename);
      return;
    }
    const { event, bot } = resolved;
    const entry: Scheduled = { address, filename: record.filename, event, bot };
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
          entry.cron = new Cron(event.schedule, { timezone: event.timezone }, () =>
            this.execute(entry, false),
          );
        } catch (error) {
          log.logWarning(`Invalid cron schedule for ${record.filename}`, String(error));
          this.removeFile(address, record.filename);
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

  private resolve(
    record: EventRecord,
    address: OfficeAddress,
  ): { event: MikanEvent; bot: MessagingBot } {
    const { payload } = record;
    const platform = (payload.platform ?? address.platform).toLowerCase();
    if (platform !== address.platform || payload.conversationId !== address.conversationId) {
      throw new Error("event payload does not address its owning office");
    }
    const bot = this.botsByPlatform[platform];
    if (!bot) throw new Error(`no bot configured for platform '${platform}'`);
    const conversationKind: ConversationKind =
      payload.conversationKind ?? bot.conversationKindOf(payload.conversationId);
    return { event: { ...payload, platform, conversationKind }, bot };
  }

  private execute(entry: Scheduled, deleteAfter = true): void {
    const { event, filename, address, bot } = entry;
    const enqueued = bot.enqueueEvent(
      createConversationEvent({
        platform: event.platform as PlatformName,
        type: "mention",
        conversationId: event.conversationId,
        conversationKind: event.conversationKind,
        user: event.userId ?? "EVENT",
        text: buildEventPrompt(event),
        ts: eventRunId(filename),
      }),
    );
    if (!enqueued) {
      log.logWarning(`Event queue full, discarded: ${filename}`);
      this.reportQueueFull(entry, deleteAfter);
    }
    if (deleteAfter) this.removeFile(address, filename);
  }

  private reportQueueFull(entry: Scheduled, deleteAfter: boolean): void {
    reportUserFacingError(new Error("Scheduled event delivery failed: queue full"), {
      domain: "events",
      surface: "event_delivery",
      operation: "event_execute",
      severity: "error",
      platform: entry.event.platform,
      context: {
        failure: "queue_full",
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
