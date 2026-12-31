import { Cron } from "croner";
import type { DatabaseSync } from "node:sqlite";
import type { ScheduleTiming } from "../events/types.js";
interface ScheduleRegistration {
  id: string;
  current(): boolean;
  retire(): void;
}
export interface ScheduleFiles {
  register(
    record: object,
    timing: ScheduleTiming,
    replyThreadId: string | null,
  ): ScheduleRegistration & { filename: string };
  resolve(record: object, filename: string): ScheduleRegistration;
  eventName(id: string): string;
  recover(phase?: "tick"): Map<string, ScheduleTiming & { current(): boolean }>;
}
export function scheduleLabel(text: string) {
  return [...text.trim().replace(/\s+/gu, " ")].slice(0, 60).join("");
}
export function firstDue(timing: ScheduleTiming) {
  if ("at" in timing)
    return Number.isFinite(Date.parse(timing.at)) ? new Date(timing.at).toISOString() : undefined;
  try {
    if (!timing.cron.trim() || !timing.timezone) return undefined;
    return new Cron(timing.cron, { timezone: timing.timezone, paused: true })
      .nextRun()
      ?.toISOString();
  } catch {
    return undefined;
  }
}
export function advancePeriodic(
  db: DatabaseSync,
  id: string,
  rule: ScheduleTiming,
  due: string,
  through: Date,
) {
  if (!("cron" in rule)) return undefined;
  const cron = new Cron(rule.cron, { timezone: rule.timezone, paused: true });
  let count = 0,
    next: Date | null = new Date(due);
  while (next && next <= through) {
    count++;
    next = cron.nextRun(next);
  }
  db.prepare("UPDATE schedule_bindings SET due=? WHERE id=?").run(
    next?.toISOString() ?? "never",
    id,
  );
  return { count, next: next?.toISOString() ?? "none" };
}
