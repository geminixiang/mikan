import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { createRegistrationSource } from "../runtime/registered-notice.js";
import type { ConnectNotices } from "../runtime/types.js";
import * as log from "../log.js";
import { errorMessage } from "../unknown-values.js";

const JOB_RUN_ID_PREFIX = "job:";
export function isJobRunId(id: string) {
  return id.startsWith(JOB_RUN_ID_PREFIX);
}

const JobRecordSchema = Type.Object({
  id: Type.String({ pattern: "^[a-z0-9]+$" }),
  command: Type.String(),
  label: Type.String(),
  sessionKey: Type.String(),
  threadTs: Type.Optional(Type.String()),
  userId: Type.String(),
  conversationKind: Type.Union([Type.Literal("direct"), Type.Literal("shared")]),
  guestDir: Type.String(),
  startedAt: Type.Number(),
  ended: Type.Optional(Type.Object({ at: Type.Number(), exitCode: Type.Optional(Type.Number()) })),
  delivered: Type.Boolean(),
});

const JobFileSchema = Type.Object({ jobs: Type.Array(JobRecordSchema) });

type JobRecord = Static<typeof JobRecordSchema>;

interface RegisteredJobJournal {
  readonly address: Parameters<ReturnType<typeof createRegistrationSource>>[0]["address"];
  readonly content: string;
  current(): boolean;
  replace(content: string): void;
}

export class BackgroundJobs {
  private readonly recovered = new Map<RegisteredJobJournal, JobRecord[]>();
  private readonly pending = new WeakMap<JobRecord, Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private restored = false;
  readonly #register: ReturnType<typeof createRegistrationSource>;
  constructor(
    private readonly recover: () => readonly RegisteredJobJournal[],
    connect: ConnectNotices,
    private readonly project?: (address: RegisteredJobJournal["address"]) => boolean,
  ) {
    this.#register = createRegistrationSource(connect);
  }
  restore() {
    if (this.restored) return;
    for (const journal of this.recover()) {
      if (!journal.current()) continue;
      try {
        const data: unknown = JSON.parse(journal.content);
        if (!Value.Check(JobFileSchema, data)) throw new Error("Malformed job journal");
        if (data.jobs.some((job) => !job.delivered)) this.recovered.set(journal, data.jobs);
      } catch (error) {
        log.logWarning("Ignoring unreadable registered job journal", errorMessage(error));
      }
    }
    for (const journal of this.recovered.keys())
      if (this.project?.(journal.address))
        throw Error(
          "Outstanding managed job in a Slack DM selected for SSH. Restore the previous configuration and settle job reports before switching computers.",
        );
    this.restored = true;
  }
  start() {
    if (this.timer || !this.recovered.size) return;
    void this.poll();
    this.timer = setInterval(() => void this.poll(), 1000);
    this.timer.unref();
  }
  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }
  async poll() {
    const pending: Promise<void>[] = [];
    for (const [journal, jobs] of this.recovered) {
      if (!journal.current()) {
        this.recovered.delete(journal);
        continue;
      }
      for (const job of jobs) {
        if (job.delivered) continue;
        let task = this.pending.get(job);
        if (!task) {
          task = this.resume(journal, jobs, job)
            .catch((error) => {
              log.logWarning("Could not settle recovered job", errorMessage(error));
            })
            .finally(() => this.pending.delete(job));
          this.pending.set(job, task);
        }
        pending.push(task);
      }
    }
    await Promise.all(pending);
    if (!this.recovered.size) this.stop();
  }
  private async resume(journal: RegisteredJobJournal, jobs: JobRecord[], job: JobRecord) {
    if (!journal.current()) return;
    const deliver = this.#register({
      address: journal.address,
      sessionKey: job.sessionKey,
      thread: job.threadTs,
      kind: "job-completed",
      occurrence: JOB_RUN_ID_PREFIX + job.id,
      fireId: job.id,
    });
    const outcome = await deliver({
      kind: "job-completed",
      text: `[job ${job.id} outcome unknown: engine result unavailable after restart]`,
    });
    if (outcome !== "accepted" || !journal.current()) return;
    job.delivered = true;
    try {
      journal.replace(JSON.stringify({ jobs }) + "\n");
    } catch (error) {
      job.delivered = false;
      throw error;
    }
    if (jobs.every((row) => row.delivered)) this.recovered.delete(journal);
  }
}
