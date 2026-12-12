import { Cron } from "croner";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export function periodicRegistration(
  db: DatabaseSync,
  work: string,
  input: { text: string; cron: string; timezone: string },
) {
  const label = [...input.text.trim().replace(/\s+/gu, " ")].slice(0, 60).join("");
  if (!label || !input.timezone || !input.cron.trim()) return undefined;
  let due: Date | null;
  try {
    const timezone = new Intl.DateTimeFormat("en", { timeZone: input.timezone }).resolvedOptions()
      .timeZone;
    due = new Cron(input.cron, { timezone, paused: true }).nextRun();
  } catch {
    return undefined;
  }
  if (!due) return undefined;
  const id = randomUUID();
  db.prepare("INSERT INTO personal_schedules VALUES(?,?,?,?,?)").run(
    id,
    work,
    label,
    input.text,
    due.toISOString(),
  );
  db.prepare("INSERT INTO periodic_rules VALUES(?,?,?)").run(id, input.cron, input.timezone);
  return Object.freeze({ label });
}
export function advancePeriodic(db: DatabaseSync, id: string, due: string, through: Date) {
  const rule = db.prepare("SELECT cron,timezone FROM periodic_rules WHERE schedule=?").get(id);
  if (!rule) return undefined;
  const cron = new Cron(String(rule.cron), { timezone: String(rule.timezone), paused: true });
  let count = 0,
    next: Date | null = new Date(due);
  while (next && next <= through) {
    count++;
    next = cron.nextRun(next);
  }
  db.prepare("UPDATE personal_schedules SET due=? WHERE id=?").run(
    next?.toISOString() ?? "never",
    id,
  );
  return { count, next: next?.toISOString() ?? "none" };
}
