import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import {
  atomicWritePrivateFile,
  pinDirectoryNoFollow,
  readSmallTextFileNoFollowIfExists,
  parseJsonSchemaValue,
} from "../file-guards.js";
import type { PinnedDirectory } from "../infrastructure/types.js";
import { createRegistrationSource } from "../runtime/registered-notice.js";
import type { ConnectNotices } from "../runtime/types.js";
import * as log from "../log.js";
import type { Office } from "../office/types.js";
import { errorMessage } from "../unknown-values.js";

import type { BackgroundJobSink, BackgroundJobStart } from "./types.js";

export interface JobContainers {
  retain(containerKey: string): () => void;
  exec(containerKey: string, command: string[]): Promise<unknown>;
}

interface BackgroundJobsOptions {
  containers?: JobContainers;
  limitMs?: number;
  now?: () => number;
}

const JOBS_DIR_NAME = ".jobs";
const JOB_LIMIT_MS = 2 * 60 * 60 * 1000;
const JOB_NOTICE_COMMAND_CHARS = 200;
const POLL_INTERVAL_MS = 1000;
const DELIVERED_RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EXIT_FILE_BYTES = 16;
const KILL_GROUP_SCRIPT = 'kill -- -"$(cat "$1")"';

const JOB_RUN_ID_PREFIX = "job:";

export function jobRunId(id: string): string {
  return `${JOB_RUN_ID_PREFIX}${id}`;
}

export function isJobRunId(id: string): boolean {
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
interface OfficeJobs {
  office: Office;
  jobs: JobRecord[];
}

function jobRecordsPath(office: Office): string {
  return join(office.stateDir, "jobs.json");
}

function formatJobDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function readJobFile(office: Office, id: string, name: "exit" | "stop") {
  let jobs: PinnedDirectory | undefined;
  let job: PinnedDirectory | undefined;
  try {
    jobs = pinDirectoryNoFollow(join(office.dir, JOBS_DIR_NAME));
    job = pinDirectoryNoFollow(jobs.pathOf(id));
    return readSmallTextFileNoFollowIfExists(job.pathOf(name), EXIT_FILE_BYTES);
  } catch {
    return undefined;
  } finally {
    job?.close();
    jobs?.close();
  }
}

function readExit(office: Office, id: string): { exitCode: number; at: number } | undefined {
  const file = readJobFile(office, id, "exit");
  const text = file?.text.trim() ?? "";
  if (!file || !/^\d{1,3}$/.test(text) || Number(text) > 255) return undefined;
  return { exitCode: Number(text), at: file.mtimeMs };
}

export class BackgroundJobs implements BackgroundJobSink {
  private readonly offices = new Map<string, OfficeJobs>();
  private readonly recovered = new Map<RegisteredJobJournal, JobRecord[]>();
  private readonly retains = new Map<string, () => void>();
  private readonly stopped = new Set<string>();
  private readonly containers: JobContainers | undefined;
  private readonly limitMs: number;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  readonly #register: ReturnType<typeof createRegistrationSource>;
  readonly #pending = new WeakMap<JobRecord, Promise<void>>();

  constructor(
    private readonly recover: () => readonly RegisteredJobJournal[],
    connect: ConnectNotices,
    options: BackgroundJobsOptions = {},
  ) {
    this.#register = createRegistrationSource(connect);
    this.containers = options.containers;
    this.limitMs = options.limitMs ?? JOB_LIMIT_MS;
    this.now = options.now ?? Date.now;
  }

  restore(): void {
    for (const journal of this.recover()) {
      if (!journal.current()) continue;
      try {
        const { jobs } = parseJsonSchemaValue(
          journal.content,
          JobFileSchema,
          (detail) => `Malformed job records: ${detail}`,
        );
        if (jobs.some((job) => !job.delivered)) this.recovered.set(journal, jobs);
      } catch (error) {
        log.logWarning("Ignoring unreadable registered job journal", errorMessage(error));
      }
    }
  }

  start(): void {
    this.poll();
    this.timer = setInterval(() => this.poll(), POLL_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  register(office: Office, start: BackgroundJobStart): void {
    const entry = this.offices.get(office.key) ?? { office, jobs: [] };
    if (entry.jobs.some((job) => job.id === start.id)) return;
    entry.jobs = [...entry.jobs, { ...start, startedAt: this.now(), delivered: false }];
    this.offices.set(office.key, entry);
    this.save(entry);
    this.retain(office, start.id);
  }

  forget(office: Office, id: string): void {
    const entry = this.offices.get(office.key);
    if (!entry) return;
    entry.jobs = entry.jobs.filter((job) => job.id !== id);
    this.save(entry);
    this.release(office, id);
  }

  async poll(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const entry of this.offices.values())
      for (const job of entry.jobs) {
        if (job.delivered) continue;
        let task = this.#pending.get(job);
        if (!task) {
          task = this.advance(entry, job).finally(() => this.#pending.delete(job));
          this.#pending.set(job, task);
        }
        pending.push(task);
      }
    for (const [journal, jobs] of this.recovered) {
      if (!journal.current()) {
        this.recovered.delete(journal);
        continue;
      }
      for (const job of jobs) {
        if (job.delivered) continue;
        let task = this.#pending.get(job);
        if (!task) {
          task = this.resume(journal, jobs, job).finally(() => this.#pending.delete(job));
          this.#pending.set(job, task);
        }
        pending.push(task);
      }
    }
    await Promise.all(pending);
  }

  private async resume(journal: RegisteredJobJournal, jobs: JobRecord[], job: JobRecord) {
    if (!journal.current()) return;
    const notice = job.ended
      ? this.notice(job)
      : `[job ${job.id} outcome unknown: engine result unavailable after restart]`;
    const outcome = await this.sendNotice(journal.address, job, notice);
    if (outcome !== "accepted" || !journal.current()) return;
    job.delivered = true;
    journal.replace(`${JSON.stringify({ jobs })}\n`);
    if (jobs.every((row) => row.delivered)) this.recovered.delete(journal);
  }

  private async advance(entry: OfficeJobs, job: JobRecord): Promise<void> {
    if (job.delivered) return;
    try {
      if (!job.ended) this.check(entry, job);
      if (job.ended) await this.deliver(entry, job);
    } catch (error) {
      log.logWarning(`Job ${job.id} of ${entry.office.key} was not checked`, errorMessage(error));
    }
  }

  private check(entry: OfficeJobs, job: JobRecord): void {
    const { office } = entry;
    const exit = readExit(office, job.id);
    const key = `${office.key}/${job.id}`;
    if (!exit && !this.stopped.has(key) && readJobFile(office, job.id, "stop")) {
      this.stopped.add(key);
      void this.kill(office, job, "on request").then((signalled) => {
        if (!signalled) this.stopped.delete(key);
      });
    }
    if (!exit && this.now() - job.startedAt < this.limitMs) return;
    this.stopped.delete(key);
    job.ended = exit
      ? { at: Math.min(Math.max(exit.at, job.startedAt), this.now()), exitCode: exit.exitCode }
      : { at: this.now(), exitCode: undefined };
    this.save(entry);
    if (!exit) void this.kill(office, job, "at its limit");
    this.release(office, job.id);
  }

  private async kill(office: Office, job: JobRecord, when: string): Promise<boolean> {
    try {
      await this.containers?.exec(office.key, [
        "sh",
        "-c",
        KILL_GROUP_SCRIPT,
        "kill",
        `${job.guestDir}/pid`,
      ]);
      return true;
    } catch (error) {
      log.logInfo(`Job ${job.id} of ${office.key} was not killed ${when}: ${errorMessage(error)}`);
      return false;
    }
  }

  private async deliver(entry: OfficeJobs, job: JobRecord): Promise<void> {
    const outcome = await this.sendNotice(entry.office.address, job, this.notice(job));
    if (outcome !== "accepted" || !entry.jobs.includes(job)) return;
    job.delivered = true;
    this.save(entry);
  }

  private sendNotice(address: RegisteredJobJournal["address"], job: JobRecord, text: string) {
    const deliver = this.#register({
      address,
      sessionKey: job.sessionKey,
      thread: job.threadTs,
      kind: "job-completed",
      occurrence: jobRunId(job.id),
      fireId: job.id,
    });
    return deliver({ kind: "job-completed", text });
  }

  private notice(job: JobRecord): string {
    const duration = formatJobDuration((job.ended?.at ?? this.now()) - job.startedAt);
    const exitCode = job.ended?.exitCode;
    const outcome =
      exitCode === undefined
        ? `ended without an exit code after ${duration}: it reached the ${formatJobDuration(this.limitMs)} limit and was killed, or its sandbox stopped`
        : `exited ${exitCode} after ${duration}`;
    const command = job.command.replace(/\s+/g, " ").slice(0, JOB_NOTICE_COMMAND_CHARS);
    return `[job ${job.id} ${outcome}] ${command}\nIts output is in ${job.guestDir}/log; read it with bash.`;
  }

  private save(entry: OfficeJobs): void {
    const cutoff = this.now() - DELIVERED_RECORD_TTL_MS;
    entry.jobs = entry.jobs.filter((job) => !job.delivered || (job.ended?.at ?? 0) > cutoff);
    mkdirSync(entry.office.stateDir, { recursive: true, mode: 0o700 });
    atomicWritePrivateFile(
      jobRecordsPath(entry.office),
      `${JSON.stringify({ jobs: entry.jobs } satisfies Static<typeof JobFileSchema>)}\n`,
    );
  }

  private retain(office: Office, id: string): void {
    const key = `${office.key}/${id}`;
    if (this.retains.has(key) || !this.containers) return;
    this.retains.set(key, this.containers.retain(office.key));
  }

  private release(office: Office, id: string): void {
    const key = `${office.key}/${id}`;
    this.retains.get(key)?.();
    this.retains.delete(key);
  }
}
