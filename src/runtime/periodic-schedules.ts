import { Cron } from "croner";
import type { DatabaseSync } from "node:sqlite";
export type ScheduleTiming =
  | { text: string; at: string }
  | { text: string; cron: string; timezone: string };
export interface ScheduleFiles {
  register(platform: string, office: string, timing: ScheduleTiming): string;
  recover(): Map<string, ScheduleTiming & { current(): boolean }>;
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
