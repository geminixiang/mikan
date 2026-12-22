import type { DatabaseSync } from "node:sqlite";
import { Type } from "typebox";
import { Value } from "typebox/value";

export const jobOutcomePrefix = "job-outcome:";
export const offlinePrefix = "offline:";
export const interruptedJob = "Background job: Interrupted; outcome unknown";

const MissedRunsSchema = Type.Object(
  {
    count: Type.Integer({ minimum: 1 }),
    next: Type.String(),
  },
  { additionalProperties: false },
);

export function interruptedSchedule(due: string, neverStarted: boolean) {
  const status = neverStarted
    ? "Missed after restart; did not start"
    : "Interrupted; outcome unknown";
  const when = new Date(due).toJSON() === due ? ` (${due})` : "";
  return `Scheduled task${when}: ${status}`;
}

const nextRun = " while offline; next run at ";
function formatMissedRuns(count: number, next: string) {
  return `Missed ${count} runs${nextRun}${next}`;
}

export function encodeMissedRuns(count: number, next: string) {
  return JSON.stringify({ count, next });
}

function validNextRun(next: string): boolean {
  return next === "none" || new Date(next).toJSON() === next;
}

function storedMissedRuns(text: string) {
  const fallback = "Scheduled runs were missed while offline.";
  if (text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Value.Check(MissedRunsSchema, parsed) && validNextRun(parsed.next)) {
        return formatMissedRuns(parsed.count, parsed.next);
      }
      return fallback;
    } catch {
      return fallback;
    }
  }
  const count = Number(text.split(" ", 2)[1]);
  const boundary = text.lastIndexOf(nextRun);
  if (!Number.isSafeInteger(count) || count < 1 || boundary < 0) return fallback;
  const next = text.slice(boundary + nextRun.length);
  if (!validNextRun(next)) return fallback;
  const summary = formatMissedRuns(count, next);
  if (text === summary) return summary;
  const prefix = `Missed ${count} runs of `;
  return text.startsWith(prefix) && boundary > prefix.length ? summary : fallback;
}

export function replyText(db: DatabaseSync, id: string, text: string) {
  if (id.startsWith(jobOutcomePrefix)) return interruptedJob;
  if (id.startsWith(offlinePrefix)) return storedMissedRuns(text);
  if (!id.startsWith('["')) return text;
  const fire = db.prepare("SELECT due,child FROM schedule_fires WHERE id=?").get(id);
  if (!fire) return "Scheduled task: outcome unknown after restart.";
  return interruptedSchedule(String(fire.due), fire.child === null);
}
