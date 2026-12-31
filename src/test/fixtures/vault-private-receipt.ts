import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import { listenSlackReceipts } from "../../adapters/slack/live-receipts.js";
import type { SlackSocketEventArgs } from "../../adapters/slack/types.js";
import {
  divertEnrollmentCommands,
  enrollmentCommandOf,
  loginDecisionOf,
} from "../../adapters/enrollment-commands.js";
import { enrollmentRouting } from "../../runtime/enrollment-routing.js";
import type { VerifiedInteraction, Cause } from "../../identity/types.js";
import { createIdentity } from "../../identity/index.js";
import type { mountPersonalVault } from "../../vault/personal-kernel.js";
import type { ReceiptRun } from "../../runtime/types.js";
import { runTestTool } from "../tool-api.js";
import {
  admittedWorkTools,
  admittedEventSchedule,
  mountLiveReceipts,
  InterruptedReceiptExecution,
} from "../../runtime/live-receipts.js";
import { connectOfficeRecords } from "../../office/scope.js";
import { registeredScheduleFiles } from "./registered-schedule-files.js";
import { startTurnJournal } from "../../runtime/turn-journal.js";

type GitHubPort = Pick<
  Awaited<ReturnType<typeof mountPersonalVault>>,
  "pendingGitHub" | "githubCurrent" | "loginDecision"
>;
interface ReceiptFixtureOptions {
  onResume?(run: ReceiptRun, journal: ReturnType<typeof startTurnJournal>): Promise<void>;
  handoffs?: Parameters<typeof listenSlackReceipts>[0]["handoffs"];
  thread?: string;
  firstSequence?: number;
  peer?: (channel: string) => string | Promise<string>;
  installation?: string;
  office?: string;
  journal?: ReturnType<typeof startTurnJournal>;
}

export async function privateReceiptFixture(
  dir: string,
  text = "probe",
  {
    handoffs,
    onResume,
    thread,
    firstSequence = 0,
    installation = "acme",
    office,
    journal: sharedJournal,
    peer = (channel: string) => (channel.toLowerCase() === "dm-two" ? "two" : "one"),
  }: ReceiptFixtureOptions = {},
) {
  const journal =
    sharedJournal ??
    startTurnJournal(join(dir, "receipt.sqlite"), connectOfficeRecords, undefined, undefined, {
      connectSchedules: registeredScheduleFiles(dir, installation, [office ?? "dm-one"]),
    });
  const postedButtons: string[] = [];
  const prompts: unknown[] = [];
  const messages: { channel: string; text: string | undefined }[] = [];
  let slash!: (args: SlackSocketEventArgs) => unknown;
  let deliver!: (args: SlackSocketEventArgs) => unknown;
  let action!: (args: SlackSocketEventArgs) => unknown;
  let vault: GitHubPort | undefined;
  let githubTick!: () => void;
  const resumed: string[] = [];
  let interrupt: "before attachment" | "after attachment" | undefined;
  let loseConfirmation = false;
  const jobs: (() => Promise<void>)[] = [];
  let ticking = false;
  let commit!: () => Promise<void>;
  let actual!: ReceiptRun;
  type Answer = string | ((text: string, run: ReceiptRun) => Promise<string>);
  let finish!: (answer?: Answer) => void;
  const hold = new Promise<Answer | undefined>((r) => {
    finish = r;
  });
  const source = await listenSlackReceipts({
    handoffs,
    socket: {
      on(event, listener) {
        if (event === "slash_commands") slash = listener;
        else if (event === "block_actions") action = listener;
        else if (event === "message") deliver = listener;
      },
    },

    current: () => true,
    ordinaryAction: async () => {
      throw Error("Unexpected public action");
    },
    slash: { claim: () => true, ordinary: async () => {} },
    web: {
      auth: { test: async () => ({ ok: true, team_id: installation, user_id: "bot" }) },
      users: {
        info: async ({ user }: { user: string }) => ({
          ok: true,
          user: {
            id: user === "two" ? "two" : "one",
            team_id: installation,
            is_bot: false,
            is_app_user: false,
          },
        }),
      },
      conversations: {
        info: async ({ channel }: { channel: string }) => ({
          ok: true,
          channel: {
            id: channel,
            is_im: true,
            user: await peer(channel),
          },
        }),
      },
      chat: {
        postEphemeral: async () => ({ ok: true }),
        postMessage: async (message) => {
          messages.push({
            channel: message.channel,
            text: "text" in message ? message.text : undefined,
          });
          if ("blocks" in message && message.blocks) {
            postedButtons.push(message.channel);
            prompts.push(message);
            if (loseConfirmation) throw Error("Slack acknowledgement lost");
          }
          return {
            ok: true,
            channel: message.channel,
            message: { thread_ts: message.thread_ts },
            ts: `500.${String(messages.length).padStart(6, "0")}`,
          };
        },
      },
    },
  });
  const identity = createIdentity({
    evidence: source.evidence,
    hostRecords: journal.facts,
    clock: Date.now,
  });
  const enrollment = enrollmentRouting<VerifiedInteraction, Cause>({
    ...identity,
    evidence: source.evidence,
    delivery: (handle) => {
      const delivery = source.delivery(handle);
      const parsed = delivery && enrollmentCommandOf(delivery.text);
      return parsed && delivery
        ? { ...parsed, thread: delivery.thread, reply: delivery.reply }
        : undefined;
    },
  });
  await mountLiveReceipts({
    ...identity,
    source: divertEnrollmentCommands(source, enrollment.route, async (handle) =>
      vault?.loginDecision(handle),
    ),
    pendingGitHub: (team) => vault?.pendingGitHub(team) ?? [],
    githubCurrent: (team, user, dm, version) =>
      vault?.githubCurrent(team, user, dm, version) ?? false,
    installRegisteredTick(fn) {
      githubTick = fn;
    },
    journal,
    queue(c) {
      if (ticking) {
        jobs.push(c);
        return;
      }
      commit = c;
    },
    consume: async (input, run) => {
      if (run.occurrence.startsWith("github-resume:")) {
        if (interrupt) {
          if (interrupt === "after attachment" && !run.attachEngine("test-engine", 1))
            throw Error("attach failed");
          throw new InterruptedReceiptExecution();
        }
        await onResume?.(run, journal);
        resumed.push(input.text);
        return "resumed";
      }
      actual = run;
      const answer = await hold;
      return typeof answer === "function" ? answer(input.text, run) : answer;
    },
  });
  const executing: Promise<void>[] = [];
  let sequence = firstSequence;
  async function another(user: "one" | "two" = "one") {
    await deliver({
      ack: async () => {},
      body: { team_id: installation },
      event: {
        type: "message",
        channel_type: "im",
        thread_ts: thread,
        channel: office ?? `dm-${user}`,
        user,
        ts: `100.${++sequence}`,
        text,
      },
    });
    executing.push(commit());
    if (!actual) throw new Error("No C1 admission");
    return actual;
  }
  const first = await another();
  async function close(answer?: Answer) {
    finish(answer);
    await Promise.all(executing.splice(0));
  }
  onTestFinished(async () => {
    await close();
    if (!sharedJournal) journal.close();
  });
  async function restart() {
    journal.close();
    const reopened = startTurnJournal(join(dir, "receipt.sqlite"), connectOfficeRecords);
    const recovering: Promise<void>[] = [];
    try {
      await mountLiveReceipts({
        ...createIdentity({
          evidence: source.evidence,
          hostRecords: reopened.facts,
          clock: Date.now,
        }),
        source: { ...source, install() {} },
        journal: reopened,
        queue(recover) {
          recovering.push(recover());
        },
        consume: async () => {
          throw Error("Terminal work must not resume");
        },
      });
      await Promise.all(recovering);
    } finally {
      reopened.close();
    }
  }
  async function registered(kind: "job" | "schedule" | "periodic") {
    const occurrence = {};
    if (!first.attachEngine("parent-engine", 1)) throw Error("Unadmitted parent");
    const engine = {
      currentTask: () => 1,
      currentOccurrence: () => occurrence,
      proof: async () => ({
        occurrence,
        workId: first.workId,
        instance: "parent-engine",
        conversation: 1,
      }),
      onInvocationEnd() {},
      wrap: <T>(t: T) => t,
    };
    const workTools = admittedWorkTools(journal, engine, (_projection, registration) => ({
      lease: {
        async startJob(command) {
          const job = registration.register(command);
          if (!job) throw Error("Job not registered");
          job.complete({ status: "exited", exitCode: 0 });
          return { finished: Promise.resolve(), async signal() {} };
        },
      },
    }));
    if (kind === "job") {
      await runTestTool(
        workTools(first).find((t) => t.name === "start_job")!,
        { command: "inventory" },
      );
    } else {
      const schedule = admittedEventSchedule(first);
      if (!schedule) throw Error("No personal event writer");
      schedule(1)({
        platform: first.platform,
        conversationId: first.conversationId,
        conversationKind: "direct",
        userId: first.userId,
        text: "inventory",
        ...(kind === "schedule"
          ? { type: "one-shot", at: new Date(0).toISOString() }
          : { type: "periodic", schedule: "* * * * * *", timezone: "UTC" }),
      });
    }
    await close("registered");
    journal.close();
    const restored = startTurnJournal(
      join(dir, "receipt.sqlite"),
      connectOfficeRecords,
      undefined,
      undefined,
      { connectSchedules: registeredScheduleFiles(dir, "acme", ["dm-one"]) },
    );
    let tick!: () => void, queued: (() => Promise<void>) | undefined;
    let admit!: (run: ReceiptRun) => void, release!: () => void;
    const ready = new Promise<ReceiptRun>((r) => {
        admit = r;
      }),
      held = new Promise<void>((r) => {
        release = r;
      });
    await mountLiveReceipts({
      ...createIdentity({
        evidence: source.evidence,
        hostRecords: restored.facts,
        clock: Date.now,
      }),
      source: { ...source, install() {} },
      journal: restored,
      installRegisteredTick(fn) {
        tick = fn;
      },
      queue(fn) {
        queued = fn;
      },
      consume: async (_input, run) => {
        admit(run);
        await held;
        return "finished";
      },
    });
    await vi.waitFor(
      () => {
        tick();
        expect(queued).toBeDefined();
      },
      { timeout: 5000, interval: 100 },
    );
    const done = queued!();
    const finishChild = async () => {
      release();
      await done;
    };
    onTestFinished(async () => {
      await finishChild();
      restored.close();
    });
    return { journal: restored, actual: await ready, close: finishChild };
  }
  async function loginSlash(user: string, args: string) {
    const count = messages.length;
    await slash({
      ack: async () => {},
      envelope_id: `envelope-${++sequence}`,
      body: {
        command: "/pi-login",
        text: args,
        user_id: user,
        channel_id: `DM-${user}`,
        team_id: installation,
        trigger_id: `trigger-${sequence}`,
      },
    });
    return messages.length > count ? messages.at(-1)?.text : undefined;
  }
  return {
    journal,
    actual: first,
    another,
    close,
    restart,
    registered,
    github: {
      connect: (v: GitHubPort) => {
        vault = v;
      },
      read: (handle: VerifiedInteraction) => loginDecisionOf(source, handle),
      recovery: source.recovery,
      interrupt(stage: "before attachment" | "after attachment") {
        interrupt = stage;
      },
      loseConfirmation() {
        loseConfirmation = true;
      },
      async reopen(next: GitHubPort) {
        journal.close();
        const reopened = startTurnJournal(join(dir, "receipt.sqlite"), connectOfficeRecords);
        const queued: (() => Promise<void>)[] = [];
        const inputs: string[] = [];
        let poll!: () => void;
        try {
          await mountLiveReceipts({
            ...createIdentity({
              evidence: source.evidence,
              hostRecords: reopened.facts,
              clock: Date.now,
            }),
            source: { ...source, install() {} },
            journal: reopened,
            pendingGitHub: next.pendingGitHub,
            githubCurrent: next.githubCurrent,
            installRegisteredTick(fn) {
              poll = fn;
            },
            queue(fn) {
              queued.push(fn);
            },
            consume: async (input, run) => {
              if (!run.current()) throw Error("not current");
              await onResume?.(run, reopened);
              inputs.push(input.text);
              return "finished";
            },
          });
          poll();
          poll();
          for (const job of queued) await job();
          return inputs;
        } finally {
          reopened.close();
        }
      },
      tick() {
        ticking = true;
        try {
          githubTick();
        } finally {
          ticking = false;
        }
      },
      async drain() {
        for (const job of jobs.splice(0)) await job();
      },
      resumed,
      another,
      async click(body: Record<string, unknown>) {
        await action({ ack: async () => {}, body });
      },
      queued: () => commit,
    },
    postedButtons,
    prompts,
    messages,
    enrollment,
    loginSlash,
  };
}
