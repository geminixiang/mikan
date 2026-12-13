import type { WorkSignal, PrivateReply } from "./types.js";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { canonicalActionInput } from "./personal-action-input.js";
import { pinnedActionInputs } from "./pinned-action-inputs.js";
import { randomBytes } from "node:crypto";
import type {
  CurrentEngineInvocation,
  PersonalInvocation,
  LiveReceiptOptions,
  ReceiptRun,
  ReceiptInput,
} from "./types.js";
import type { Person } from "../identity/types.js";
import type { startTurnJournal } from "./turn-journal.js";

type Journal = ReturnType<typeof startTurnJournal>;
type Work = NonNullable<ReturnType<Journal["start"]>>;

import type { publicReadTools } from "./public-read.js";
interface ActiveReceipt {
  ownMessage?: boolean;
  work: Work;
  journal: Journal;
  cleanup: Set<() => Promise<void>>;
  retired: AbortSignal;
}
const issued = new WeakMap<object, ActiveReceipt>();
type Projection = ReturnType<ReceiptRun["workspaceProjection"]>;
interface ComputerAdmission {
  person: Person;
  office: string;
  verify(): Promise<boolean>;
}
const computerAdmissions = new WeakMap<
  object,
  { journal: Journal; admission: ComputerAdmission }
>();
export function verifiedComputerAdmission(journal: Journal, projection: object) {
  const item = computerAdmissions.get(projection);
  return item?.journal === journal ? item.admission : undefined;
}
function untilAbort<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  return Promise.race([result, interrupted]).finally(() =>
    signal.removeEventListener("abort", abort),
  );
}
interface VerifiedSelectionWork {
  action?: string;
  signal?: AbortSignal;
  work: object;
  owner: Person;
  office: string;
  current(): boolean;
  ownsInvocation(): Promise<boolean>;
  onClose(cleanup: () => Promise<void>): void;
}
export function privateReceiptSelections<Result>(
  journal: Journal,
  engine: CurrentEngineInvocation,
) {
  const empty = Object.freeze({ labels: Object.freeze([]), boundActions: Object.freeze([]) });
  let consume: ((work: VerifiedSelectionWork) => Promise<Result>) | undefined;
  return Object.freeze({
    installPrivateSelection(receiver: (work: VerifiedSelectionWork) => Promise<Result>) {
      if (consume) throw new Error("Private selection already installed");
      consume = receiver;
    },
    async select(run: ReceiptRun, signal?: AbortSignal, action?: string) {
      const receipt = issued.get(run);
      if (signal?.aborted || !consume || !receipt || receipt.journal !== journal || !run.current())
        return empty;
      const proof = await engine.proof(signal);
      if (
        !proof ||
        !run.current() ||
        proof.workId !== run.workId ||
        !run.engineMatches(proof.instance, proof.conversation)
      )
        return empty;
      const current = () =>
        !signal?.aborted &&
        issued.get(run) === receipt &&
        engine.currentOccurrence() === proof.occurrence &&
        run.engineMatches(proof.instance, proof.conversation);
      if (!current()) return empty;
      return consume(
        Object.freeze({
          signal,
          action,
          work: run,
          owner: run.owner,
          office: run.conversationId,
          current,
          async ownsInvocation() {
            const actual = await engine.proof(signal);
            return (
              !!actual &&
              current() &&
              actual.occurrence === proof.occurrence &&
              actual.workId === run.workId &&
              actual.instance === proof.instance &&
              actual.conversation === proof.conversation
            );
          },
          onClose(fn: () => Promise<void>) {
            const close = async () => {
              await fn();
              receipt.cleanup.delete(close);
            };
            receipt.cleanup.add(close);
            engine.onInvocationEnd(
              signal
                ? () =>
                    untilAbort(close(), signal).catch((error: unknown) => {
                      if (!signal.aborted || error !== signal.reason) throw error;
                    })
                : close,
            );
          },
        }),
      );
    },
  });
}

type FailureReason = Parameters<Work["recordPersonalFailure"]>[0];
const safetyNotices = {
  confirmed:
    "An action was confirmed. Do not repeat it. Check the result before continuing with the remaining request.",
  unknown:
    "I couldn't confirm whether the action completed. Do not repeat it until you've checked the provider state.",
  invalid: "Narrow the request and send it again with valid, smaller input.",
  stale: "The action did not start. Send a new request if you still want it.",
};

const serviceNames = new Map(
  Object.entries({
    github: "GitHub",
    sentry: "Sentry",
    gmail: "Gmail",
    googlecalendar: "Google Calendar",
    googledrive: "Google Drive",
    google_bigquery: "Google BigQuery",
    cloudflare_worker: "Cloudflare Workers",
    openai: "OpenAI",
    anthropic: "Anthropic",
    openrouter: "OpenRouter",
    gemini: "Gemini",
    vercel: "Vercel",
  }),
);
function personalFailureNotice(work: Work, failure = work.personalFailure()) {
  if (!failure) return;
  const { reason, action } = failure;
  const service =
    action && Object.hasOwn(pinnedActionInputs, action) ? action.split(".")[0] : undefined;
  const name = service && serviceNames.get(service);
  const subject = name ? `this ${name} action` : "this action";
  if (reason === "absent") {
    const command = work.anchor.platform === "slack" ? "/pi-login" : "/login";
    if (!name)
      return `Link the service with ${command} in your verified DM, then make a new request.`;
    return `I'm not connected to your ${name} yet. Send ${command} ${service} in this DM to connect.`;
  }
  if (reason === "login_disabled")
    return name
      ? `I'm not connected to your ${name}. Personal login for ${name} isn't enabled on this installation. Don't send an API key in this DM.`
      : "Personal login isn't enabled for this service. Don't send an API key in this DM.";
  if (reason === "policy")
    return `The service refused ${subject}. Ask the operator to check whether this action is allowed.`;
  if (reason === "provider_miss")
    return `The service couldn't find the connection for ${subject}. Check the connected account before making a new request.`;
  if (reason === "blocked")
    return `I couldn't verify access for ${subject}. Check your connection status in this DM.`;
  return safetyNotices[reason === "claimed" ? "unknown" : reason];
}
function terminalPersonalOutput(work: Work) {
  const failure = work.personalFailure();
  if (!failure) return;
  if (failure.reason === "claimed") work.recordPersonalFailure("blocked");
  const notice = personalFailureNotice(work, failure);
  return notice ? personalOutput(notice) : undefined;
}
function recordFailure(work: Work, reason: FailureReason, active: boolean, action: string) {
  if (!active) return personalOutput("Personal action unavailable");
  work.recordPersonalFailure(reason, action);
  return terminalPersonalOutput(work) ?? personalOutput(safetyNotices.unknown);
}
function personalOutput(text: string) {
  return { output: [{ type: "text" as const, text }], details: undefined };
}
interface SelectedActions {
  absent?: Readonly<{ action: string; loginAvailable: boolean }>;
  labels: readonly string[];
  boundActions: readonly {
    label: string;
    grantGeneration: string;
    invoke(
      effect: object,
      signal?: AbortSignal,
    ): Promise<{
      outcome: string;
      text: string;
      reason?: "blocked" | "policy" | "provider_miss" | "stale" | "invalid";
    }>;
  }[];
}
function selectedAction(selection: SelectedActions | undefined, id: string) {
  const matches = selection?.boundActions.filter((a) => a.label === id);
  if (matches?.length === 1) return matches[0]!;
  if (matches?.length === 0 && selection?.absent?.action === id)
    return selection.absent.loginAvailable ? "absent" : "login_disabled";
  return "blocked";
}
function ownerButtonTool(run: ReceiptRun, engine: PersonalInvocation): ToolRegistration[] {
  const send = run.issueButton;
  if (!send) return [];
  return [
    engine.wrap({
      name: "owner_button",
      description:
        "Post a one-use confirmation button in this DM. A verified tap starts the named action.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", minLength: 1 },
          actionId: { type: "string", pattern: "^[A-Za-z0-9_-]{1,24}$" },
        },
        required: ["text", "actionId"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const task = engine.currentTask(),
          proof = await engine.proof();
        if (
          task === undefined ||
          !proof ||
          proof.occurrence !== engine.currentOccurrence() ||
          proof.workId !== run.workId ||
          !issued.has(run) ||
          !run.engineMatches(proof.instance, proof.conversation)
        )
          throw new Error("No active owner button admission");
        if (
          !args ||
          typeof args !== "object" ||
          Reflect.ownKeys(args).length !== 2 ||
          !("text" in args) ||
          typeof args.text !== "string" ||
          !args.text ||
          !("actionId" in args) ||
          typeof args.actionId !== "string" ||
          !/^[A-Za-z0-9_-]{1,24}$/.test(args.actionId)
        )
          throw new Error("Invalid owner button");
        const digest = JSON.stringify(["owner-button", args.text, args.actionId]);
        if (run.claim(task, digest) !== "claimed")
          throw new Error("Prior button issuance not repeated");
        await send(args.text, args.actionId);
        if (!run.acknowledge(task, digest)) throw new Error("Button issuance outcome unknown");
        return { output: [{ type: "text", text: "Confirmation sent" }], details: undefined };
      },
    }),
  ];
}
export type OpenJobs = (
  projection: ReturnType<ReceiptRun["workspaceProjection"]>,
  registration: {
    work: object;
    currentWork(): Promise<object | undefined>;
    register: Work["registerJob"];
  },
) => { lease: { startJob(command: string): Promise<{ signal(action: "stop"): Promise<void> }> } };
function registeredWorkTools(
  run: ReceiptRun,
  work: Work,
  engine: PersonalInvocation,
  openJobs?: OpenJobs,
): ToolRegistration[] {
  const handles = new Map<string, { signal(action: "stop"): Promise<void> }>();
  async function currentWork() {
    const p = await engine.proof();
    return p &&
      issued.get(run)?.work === work &&
      work.current() &&
      p.occurrence === engine.currentOccurrence() &&
      p.workId === run.workId &&
      run.engineMatches(p.instance, p.conversation)
      ? run
      : undefined;
  }
  function tool(
    name: string,
    fields: readonly string[],
    execute: (args: Record<string, string>) => Promise<string>,
  ): ToolRegistration {
    return engine.wrap({
      name,
      description: name.replaceAll("_", " "),
      parameters: {
        type: "object",
        properties: Object.fromEntries(fields.map((f) => [f, { type: "string", minLength: 1 }])),
        required: [...fields],
        additionalProperties: false,
      },
      execute: async (args) => {
        const task = engine.currentTask();
        if (task === undefined || !(await currentWork()) || engine.currentTask() !== task)
          throw new Error("No active registered work");
        if (!args || typeof args !== "object" || Reflect.ownKeys(args).length !== fields.length)
          throw new Error("Invalid arguments");
        const values: Record<string, string> = {};
        for (const field of fields) {
          const value = Object.getOwnPropertyDescriptor(args, field)?.value;
          if (typeof value !== "string" || !value.trim()) throw new Error("Invalid argument");
          values[field] = value;
        }
        const digest = JSON.stringify([name, values]);
        if (run.claim(task, digest) !== "claimed")
          throw new Error("Prior registration not repeated");
        const text = await execute(values);
        if (!run.acknowledge(task, digest)) throw new Error("Registration outcome unknown");
        return { output: [{ type: "text", text }], details: undefined };
      },
    });
  }
  const tools = [
    tool("schedule_periodic", ["text", "cron", "timezone"], async ({ text, cron, timezone }) => {
      if (!work.registerPeriodic({ text: text!, cron: cron!, timezone: timezone! }))
        throw new Error("Periodic registration refused");
      return "Scheduled";
    }),
    tool("schedule_once", ["text", "at"], async ({ text, at }) => {
      if (!work.registerOnce({ text: text!, at: at! }))
        throw new Error("Schedule registration refused");
      return "Scheduled";
    }),
  ];
  if (openJobs)
    tools.push(
      tool("start_job", ["command"], async ({ command }) => {
        const handle = await work.withOffice((scope) =>
          openJobs(scope.workspaceProjection(), {
            work: run,
            currentWork,
            register: work.registerJob,
          }).lease.startJob(command!),
        );
        const ref = randomBytes(18).toString("base64url");
        handles.set(ref, handle);
        return ref;
      }),
      tool("stop_job", ["handle"], async ({ handle }) => {
        const job = handles.get(handle!);
        if (!job) throw new Error("Unknown job handle");
        await job.signal("stop");
        return "Stop requested";
      }),
    );
  return tools;
}
interface PersonalEffect {
  run: ReceiptRun;
  action: string;
  readGeneration(): string | undefined;
  input: NonNullable<ReturnType<typeof canonicalActionInput>>;
  signal?: AbortSignal;
  current(): boolean;
  claim(): boolean;
}
function effectClaims(effects: WeakMap<object, PersonalEffect>) {
  return {
    readEffectGeneration(effect: object) {
      const entry = effects.get(effect);
      return entry?.current() ? entry.readGeneration() : undefined;
    },
    claimEffect(effect: object, work: object, action: string, version: string) {
      const e = effects.get(effect);
      return e &&
        e.run === work &&
        e.action === action &&
        e.current() &&
        e.readGeneration() === version &&
        e.claim()
        ? { input: e.input, signal: e.signal }
        : undefined;
    },
  };
}
function matchesReceiptProof(
  run: ReceiptRun,
  occurrence: object | undefined,
  proof: Awaited<ReturnType<CurrentEngineInvocation["proof"]>>,
) {
  return (
    occurrence &&
    proof?.occurrence === occurrence &&
    proof.workId === run.workId &&
    run.engineMatches(proof.instance, proof.conversation)
  );
}
function personalActionDeadline(caller?: AbortSignal) {
  const budget = 30_000;
  const expires = performance.now() + budget;
  const timeout = AbortSignal.timeout(budget);
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  return { signal, inTime: () => !signal.aborted && performance.now() < expires };
}
function admittedOwnerWork(journal: Journal, candidate: object) {
  const receipt = issued.get(candidate);
  if (!receipt || receipt.journal !== journal || !receipt.work.current()) return;
  const { anchor } = receipt.work;
  return {
    person: {
      platform: anchor.platform,
      installation: anchor.installation,
      user: anchor.ownerUserId,
    },
    current: () => issued.get(candidate) === receipt && receipt.work.current(),
    onClose(close: () => Promise<void>) {
      receipt.cleanup.add(close);
      receipt.retired.addEventListener(
        "abort",
        () => {
          void close().catch(() => undefined);
        },
        { once: true },
      );
    },
  };
}
function admittedWorkTools(
  journal: Journal,
  engine: PersonalInvocation,
  openJobs?: OpenJobs,
  publicRead?: ReturnType<typeof publicReadTools>["tool"],
) {
  return (run: ReceiptRun) => {
    const admission = issued.get(run);
    if (!admission || admission.journal !== journal || !run.current()) return [];
    return ownerButtonTool(run, engine).concat(
      admission.ownMessage && publicRead
        ? [publicRead({ workId: run.workId, current: run.current, matches: run.engineMatches })]
        : [],
      registeredWorkTools(run, admission.work, engine, openJobs),
    );
  };
}
export function personalActionKernel(
  journal: Journal,
  engine: PersonalInvocation,
  openJobs?: OpenJobs,
  publicRead?: ReturnType<typeof publicReadTools>["tool"],
) {
  const selections = privateReceiptSelections<SelectedActions>(journal, engine);
  const effects = new WeakMap<object, PersonalEffect>();
  const workTools = admittedWorkTools(journal, engine, openJobs, publicRead);
  return {
    ...effectClaims(effects),
    installPrivateSelection: selections.installPrivateSelection,
    ownerAdmission: (candidate: object) => admittedOwnerWork(journal, candidate),
    workTools,
    tools(run: ReceiptRun): readonly ToolRegistration[] {
      const admission = issued.get(run);
      if (!admission || admission.journal !== journal || !run.current()) return [];
      return Object.freeze(
        workTools(run).concat(
          Object.entries(pinnedActionInputs).map(([id, parameters]) =>
            engine.wrap({
              name: "personal_" + id.replaceAll(".", "_"),
              description: "description" in parameters ? parameters.description : id,
              parameters,
              execute: async (args, _api, { abortSignal: caller }) => {
                const { signal, inTime } = personalActionDeadline(caller);
                const input = canonicalActionInput(id, args);
                const occurrence = engine.currentOccurrence(),
                  task = engine.currentTask();
                const active = () =>
                  issued.get(run) === admission &&
                  run.current() &&
                  engine.currentOccurrence() === occurrence &&
                  engine.currentTask() === task;
                const current = () => active() && inTime();
                const proof = await untilAbort(engine.proof(signal), signal).catch(() => undefined);
                if (task === undefined || !active() || !matchesReceiptProof(run, occurrence, proof))
                  return personalOutput("Personal action unavailable");
                const fail = (reason: FailureReason) =>
                  recordFailure(admission.work, reason, active(), id);
                const terminal = terminalPersonalOutput(admission.work);
                if (terminal) return terminal;
                if (!current()) return fail("stale");
                if (!input) return fail("invalid");
                const selected = await untilAbort(selections.select(run, signal, id), signal).catch(
                  () => undefined,
                );
                const concurrentFailure = terminalPersonalOutput(admission.work);
                if (concurrentFailure) return concurrentFailure;
                if (!current()) return fail("stale");
                const action = selectedAction(selected, id);
                if (typeof action === "string") return fail(action);
                const receipt = admission.work.stagePersonalOperation(
                  task,
                  id,
                  action.grantGeneration,
                  JSON.stringify(input),
                );
                if (!receipt) return fail("unknown");
                const effect = Object.freeze({});
                effects.set(effect, {
                  run,
                  action: id,
                  readGeneration: receipt.readGeneration,
                  input,
                  signal,
                  current,
                  claim: receipt.claim,
                });
                try {
                  const result = await untilAbort(action.invoke(effect, signal), signal);
                  if (result.outcome === "denied" && active()) {
                    const reason = result.reason ?? "blocked";
                    receipt.refuse(reason);
                    return terminalPersonalOutput(admission.work) ?? fail("unknown");
                  }
                  if (result.outcome !== "ok") return fail("unknown");
                  if (!current() || !receipt.acknowledge()) return fail("unknown");
                  return personalOutput(result.text);
                } catch {
                  return fail("unknown");
                } finally {
                  effects.delete(effect);
                }
              },
            }),
          ),
        ),
      );
    },
  };
}

interface AdmittedReceipt {
  ownMessage?: boolean;
  native?: LiveReceiptOptions<unknown, unknown>["source"]["recovery"];
  journal: Journal;
  work: Work;
  owner: Person;
  recovered: boolean;
  sendButton?: NonNullable<
    ReturnType<LiveReceiptOptions<object, object>["source"]["delivery"]>
  >["replyWithButton"];
  input: ReceiptInput;
  consume: LiveReceiptOptions<unknown, unknown>["consume"];
}
function livePreview(
  {
    native,
    recovered,
    owner,
    work,
  }: Pick<AdmittedReceipt, "native" | "recovered" | "owner" | "work">,
  consuming: () => boolean,
) {
  let lastPhase: string | undefined;
  let streamed: string | undefined;
  let append: ((text: string) => Promise<void>) | undefined;
  return !recovered &&
    native &&
    native.platform === owner.platform &&
    native.installation === owner.installation &&
    ["slack", "telegram", "discord"].includes(native.platform)
    ? async (draft: string) => {
        if (typeof draft !== "string" || !consuming() || !work.current()) return;

        const a = work.anchor;
        try {
          const dest = await native.locate(a.privateOfficeId, a.replyThreadId, a.occurrenceId);
          if (!consuming() || !work.current() || !dest?.editPreview || dest.peer !== owner.user)
            return;
          const text = work.previewText(draft);
          if (!text || text === lastPhase) return;
          lastPhase = text;
          const target = work.previewTarget();
          const active = () => consuming() && work.current();
          if (target === null && dest.stream?.reserve()) {
            const stream = await dest.stream.start(text, active);
            work.confirmPreview(stream.message, true);
            append = stream.append;
            streamed = text;
            return;
          }
          if (target && streamed !== undefined) {
            if (!append) return;
            const delta = text.startsWith(streamed)
              ? text.slice(streamed.length)
              : streamed === "Thinking…"
                ? "\n" + text
                : undefined;
            if (delta) {
              const send = append;
              append = undefined;
              await send(delta);
              append = send;
              streamed = text;
            } else if (delta === undefined && dest.stream && work.claimPreviewClose()) {
              append = undefined;
              await dest.stream.stop(target);
              work.confirmPreviewClose();
              if (!active()) return;
              streamed = undefined;
              const bound = await native.locate(a.privateOfficeId, a.replyThreadId, a.occurrenceId);
              if (active() && bound?.peer === owner.user) await bound.editPreview?.(target, text);
            }
            return;
          }
          if (target === null) {
            const send: (
              text: string,
              confirm?: (ref: { channel: string; message: string }) => void,
            ) => Promise<void> = dest.reply;
            await send(text, (ref) => {
              if (ref.channel === a.privateOfficeId && ref.message.trim())
                work.confirmPreview(ref.message);
            });
          } else if (target) await dest.editPreview(target, text);
        } catch {
          /* Progress is best effort; settlement still owns the answer. */
        }
      }
    : undefined;
}
function transientWorkSignals(
  send: (kind: WorkSignal) => Promise<void>,
  refresh: number | undefined,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let typing = false;
  const stop = () => {
    typing = false;
    clearTimeout(timer);
  };
  const tick = async () => {
    await send("typing");
    if (typing && refresh) timer = setTimeout(() => void tick(), refresh).unref();
  };
  return {
    stop,
    async signal(kind: WorkSignal) {
      if (kind === "typing") {
        if (!typing) {
          typing = true;
          await tick();
        }
        return;
      }
      if (kind === "idle") stop();
      await send(kind);
    },
  };
}
function livePresentation(
  {
    native,
    recovered,
    owner,
    work,
  }: Pick<AdmittedReceipt, "native" | "recovered" | "owner" | "work">,
  consuming: () => boolean,
) {
  let pending = Promise.resolve();
  const active = () => consuming() && work.current();
  const preview = livePreview({ native, recovered, owner, work }, consuming);
  const send =
    preview && native
      ? (kind: WorkSignal | { thinking: string }) =>
          (pending = pending
            .then(async () => {
              if (!active()) return;
              const a = work.anchor;
              const dest = await native.locate(a.privateOfficeId, a.replyThreadId, a.occurrenceId);
              if (!active() || dest?.peer !== owner.user) return;
              if (typeof kind === "string") await dest.signal?.(kind, active);
              else {
                const text = work.displayText(kind.thinking);
                if (text !== undefined)
                  await dest.postDiagnostic?.(`_${text}_`, work.confirmedPreview(), active);
              }
            })
            .catch(() => {}))
      : undefined;
  const signals = send ? transientWorkSignals(send, native?.typingRefreshMs) : undefined;
  return {
    displayThinking: send ? (thinking: string) => send({ thinking }) : undefined,
    signal: signals?.signal,
    progress: preview
      ? (draft: string) =>
          (pending = pending.then(async () => {
            await preview(draft);
            if (native?.platform === "discord" && work.confirmedPreview()) signals?.stop();
          }))
      : undefined,
    drain: () => {
      signals?.stop();
      return pending;
    },
  };
}
function privateComputerAdmission({
  native,
  owner,
  work,
}: Pick<AdmittedReceipt, "native" | "owner" | "work">) {
  return native && native.platform === owner.platform && native.installation === owner.installation
    ? Object.freeze({
        person: owner,
        office: work.anchor.privateOfficeId,
        verify: async () =>
          (
            await native.locate(
              work.anchor.privateOfficeId,
              work.anchor.replyThreadId,
              work.anchor.occurrenceId,
            )
          )?.peer === owner.user,
      })
    : undefined;
}
async function consumeReceipt({
  ownMessage,
  native,
  journal,
  work,
  owner,
  recovered,
  sendButton,
  input,
  consume,
}: AdmittedReceipt) {
  return work.withOffice(async (scope) => {
    let projection: Projection | undefined;
    const admission = privateComputerAdmission({ native, owner, work });
    let consuming = true;
    const current = () => consuming && work.current();
    const { drain, ...liveOutput } = livePresentation(
      { native, recovered, owner, work },
      () => consuming,
    );
    const retirement = new AbortController();
    const run: ReceiptRun = Object.freeze({
      messagingInfo:
        admission && native?.messagingInfo
          ? async () => {
              if (!current() || !(await admission.verify()) || !current()) return;
              const info = native.messagingInfo?.();
              if (!info) return;
              const { name, formattingGuide, users, channels, showsSuggestedReplies } = info;
              return { name, formattingGuide, users, channels, showsSuggestedReplies };
            }
          : undefined,
      finalSuggestions: work.finalSuggestions,
      ...liveOutput,
      fileInputOnly: work.anchor.fileInputOnly,
      attachBytes: work.attachBytes,
      chat: scope.chat,
      sessionStorage: scope.sessionStorage,
      officeView: scope.officeView,
      workspaceProjection() {
        const handle = scope.workspaceProjection();
        if (admission && issued.has(run) && work.current()) {
          projection = handle;
          computerAdmissions.set(handle, { journal, admission });
        }
        return handle;
      },
      slackBlockKitStore: scope.slackBlockKitStore,
      platform: work.anchor.platform,
      conversationId: work.anchor.privateOfficeId,
      installation: work.anchor.installation,
      userId: work.anchor.ownerUserId,
      thread: work.anchor.replyThreadId,
      occurrence: work.anchor.occurrenceId,
      workId: work.anchor.workId,
      sessionInstanceId: work.anchor.sessionInstanceId,
      current: work.current,
      forkPoint() {
        if (arguments.length || !consuming || !work.current()) return undefined;
        scope.officeView();
        return work.forkPoint();
      },
      owner,
      recovered,
      issueButton: sendButton
        ? async (text: string, actionId: string) => {
            if (!issued.has(run) || !work.current() || !actionId || !text)
              throw new Error("Inactive button issuance");
            const value = randomBytes(24).toString("base64url");
            const ref = await sendButton(text, { actionId, value });
            if (
              !issued.has(run) ||
              ref.channel !== work.anchor.privateOfficeId ||
              !work.rememberButton(ref.message, actionId, value)
            )
              throw new Error("Owner button was not registered");
          }
        : undefined,
      retire: (...args: Parameters<typeof work.settle>) => {
        retirement.abort();
        return work.settle(...args);
      },
      claim: (task: number, digest: string) => work.claimMutation(task, 0, digest),
      acknowledge: (task: number, digest: string) => work.acknowledge(task, 0, digest),
      attachEngine: work.attachEngine,
      engineMatches: work.engineMatches,
    });
    const cleanup = new Set<() => Promise<void>>();
    if (!work.anchor.fileInputOnly)
      issued.set(run, { journal, work, cleanup, ownMessage, retired: retirement.signal });
    try {
      return await consume(input, run);
    } finally {
      consuming = false;
      await drain();
      if (projection) computerAdmissions.delete(projection);
      issued.delete(run);
      await Promise.all([...cleanup].map((fn) => fn()));
    }
  });
}

import { incompleteAttachmentNotice, startFailureNotice } from "./turn-start-error.js";
export class InterruptedReceiptExecution extends Error {}

type ConnectedOutbox = ReturnType<Journal["connectOutbox"]>;
interface ExecutionDelivery {
  work: Work;
  execute(): Promise<PrivateReply>;
  outbox: ConnectedOutbox;
  reply?: (text: string) => Promise<void>;
  unconfirmed?: string;
}
async function finishExecution({ work, execute, outbox, reply, unconfirmed }: ExecutionDelivery) {
  let result: PrivateReply;
  try {
    result = await execute();
  } catch (error) {
    if (
      !(error instanceof InterruptedReceiptExecution) &&
      work.settle(personalFailureNotice(work) ?? unconfirmed ?? startFailureNotice(error))
    )
      await outbox.send(work.replyId, reply);
    throw error;
  }
  const failure = personalFailureNotice(work);
  if (failure) result = failure;
  else if (result !== undefined) await work.captureAnswer();
  else result = unconfirmed;
  if (work.settle(result) && result !== undefined) await outbox.send(work.replyId, reply);
}

interface EnqueueReceipt extends AdmittedReceipt {
  queue(commit: () => Promise<void>): void;
  outbox: ConnectedOutbox;
  reply(text: string): Promise<void>;
}
function enqueueReceipt(admission: EnqueueReceipt) {
  const { work, queue, outbox, reply } = admission;
  let consumed = false;
  queue(async function commit() {
    if (arguments.length || consumed || !work.current()) return;
    consumed = true;
    await finishExecution({ work, execute: () => consumeReceipt(admission), outbox, reply });
  });
}
const STALE_BUTTON_HINT = "This button is no longer available. Ask me for a new proposal.";
function occurrenceCoordinates(r: {
  office: { platform: string; conversationId: string };
  installation: string;
  occurrence: string;
}) {
  return [r.office.platform, r.installation, r.office.conversationId, r.occurrence] as const;
}
function frozenInput(text: string, files: ReceiptInput["attachments"]): ReceiptInput {
  return Object.freeze({
    text,
    attachments: Object.freeze(
      files.map(({ name, workspaceFile }) => Object.freeze({ name, workspaceFile })),
    ),
  });
}
type LiveDelivery = NonNullable<
  ReturnType<LiveReceiptOptions<unknown, unknown>["source"]["delivery"]>
>;
async function admitDmInput(
  journal: Journal,
  anchor: Parameters<Journal["start"]>[0],
  delivery: LiveDelivery,
  outbox: ConnectedOutbox,
) {
  const { text, materialize, reply, hasAttachments } = delivery;
  const staged = hasAttachments ? journal.start(anchor, { text, attachments: null }) : undefined;
  if (hasAttachments && !staged) return;
  let attachments: ReceiptInput["attachments"] | undefined;
  try {
    attachments = await materialize();
  } catch (error) {
    if (staged?.settle(incompleteAttachmentNotice)) await outbox.send(staged.replyId);
    throw error;
  }
  const input = frozenInput(text, attachments ?? []);
  const work =
    staged ?? journal.start(anchor, input, attachments ? undefined : incompleteAttachmentNotice);
  if (!work) return;
  if (!attachments) {
    if (!staged || staged.settle(incompleteAttachmentNotice))
      await outbox.send(work.replyId, reply);
    return;
  }
  if (staged && !staged.finishAttachments(input.attachments)) return;
  return { work, input };
}
export function mountLiveReceipts<H, C>(options: LiveReceiptOptions<H, C>) {
  const {
    source,
    journal,
    attestDM,
    bindAdmission,
    persistenceFor,
    causeOwner,
    recoveryFor,
    queue,
    consume,
  } = options;
  const outbox = journal.connectOutbox(source.recovery);
  const pending = new Set<string>();
  const admission = { journal, consume, queue, outbox, recovered: false, native: source.recovery };
  source.install(async (actual) => {
    const delivery = source.delivery(actual);
    const receipt = source.evidence(actual);
    if (
      !delivery ||
      receipt?.kind !== "direct" ||
      (receipt.origin !== "own_message" &&
        receipt.origin !== "owner_action" &&
        !(
          receipt.origin === "human_file" &&
          receipt.office.platform === "slack" &&
          delivery.hasAttachments
        )) ||
      !receipt.peer ||
      receipt.peer !== receipt.user
    )
      return;
    if (receipt.origin === "owner_action") {
      if (!receipt.click || !recoveryFor) return;
      const work = journal.consumeButton(actual);
      if (work === "unavailable") return delivery.ephemeral?.(STALE_BUTTON_HINT);
      if (!work) return;
      const owner = causeOwner(recoveryFor(work.record).restoreCause());
      if (!owner) {
        work.settle();
        return;
      }
      enqueueReceipt({
        ...admission,
        work,
        owner,
        input: { text: receipt.click.actionId, attachments: [] },
        reply: delivery.reply,
      });
      return;
    }
    const binding = bindAdmission(actual);
    const cause = attestDM(actual);
    if (!binding.admits(cause)) return;
    const owner = causeOwner(cause);
    if (
      !owner ||
      owner.platform !== receipt.office.platform ||
      owner.installation !== receipt.installation ||
      owner.user !== receipt.peer
    )
      return;
    const { reply, thread } = delivery;
    const coordinates = occurrenceCoordinates(receipt);
    const occurrence = JSON.stringify(coordinates);
    if (pending.has(occurrence) || journal.recorded(...coordinates)) return;
    pending.add(occurrence);
    try {
      const anchor = {
        ...(receipt.origin === "human_file" ? { fileInputOnly: true as const } : {}),
        platform: receipt.office.platform,
        privateOfficeId: receipt.office.conversationId,
        installation: receipt.installation,
        privatePeerId: receipt.peer,
        ownerUserId: owner.user,
        occurrenceId: receipt.occurrence,
        replyThreadId: thread,
        encodedCause: persistenceFor(cause).encodeCause(),
      };
      const batch = await admitDmInput(journal, anchor, delivery, outbox);
      if (!batch) return;
      enqueueReceipt({
        ...admission,
        ...batch,
        ownMessage: receipt.origin === "own_message",
        owner,
        sendButton: delivery.replyWithButton,
        reply,
      });
    } finally {
      pending.delete(occurrence);
    }
  });
  return mountRegisteredWork(options, outbox);
}
function mountRegisteredWork<H, C>(
  {
    source,
    journal,
    recoveryFor,
    causeOwner,
    consume,
    queue,
    installRegisteredTick,
  }: LiveReceiptOptions<H, C>,
  outbox: ConnectedOutbox,
) {
  const native = source.recovery;
  if (!native || !recoveryFor) return outbox.retry();
  const lookupRetries = new Set<Work>();
  const dispatch = async (work: Work, recovered: boolean) => {
    if (!work.current()) return;
    const outcome = await dispatchRegistered({
      work,
      recovered,
      retryLookup: recovered && !!installRegisteredTick,
      native,
      restore: () => causeOwner(recoveryFor(work.record).restoreCause()),
      journal,
      consume,
      outbox,
    });
    if (outcome === "lookup-failed" && work.current()) lookupRetries.add(work);
  };
  function enqueue(work: Work, recovered: boolean) {
    let started = false;
    queue(async function () {
      if (arguments.length || started) return;
      started = true;
      await dispatch(work, recovered);
    });
  }
  const claimed = journal.recover(native.platform, native.installation);
  return outbox.retry().then(async () => {
    await Promise.all(claimed.map((work) => dispatch(work, true)));
    installRegisteredTick?.(() => {
      for (const work of lookupRetries) {
        lookupRetries.delete(work);
        if (work.current()) enqueue(work, true);
      }
      for (const job of journal.acceptCompletedJobs(native)) enqueue(job, false);
      for (const fire of journal.acceptDueFires(native))
        queue(async function () {
          if (arguments.length) return;
          const work = fire.start();
          if (work) await dispatch(work, false);
        });
    });
  });
}

interface RegisteredDispatch extends Pick<
  AdmittedReceipt,
  "work" | "recovered" | "journal" | "consume"
> {
  native: NonNullable<LiveReceiptOptions<unknown, unknown>["source"]["recovery"]>;
  retryLookup: boolean;
  restore(): Person | undefined;
  outbox: ConnectedOutbox;
}
async function dispatchRegistered({
  work,
  recovered,
  retryLookup,
  native,
  restore,
  journal,
  consume,
  outbox,
}: RegisteredDispatch) {
  const { anchor } = work;
  const registered = work.registeredInput();
  if (!recovered && !registered) throw new Error("Missing registered child input");
  const owner = restore();
  if (
    !owner ||
    owner.user !== anchor.ownerUserId ||
    owner.user !== anchor.privatePeerId ||
    owner.platform !== native.platform ||
    owner.installation !== native.installation
  ) {
    work.settle();
    return;
  }
  const failure = recovered && personalFailureNotice(work);
  if (failure) {
    if (work.settle(failure)) await outbox.send(work.replyId);
    return;
  }
  const unconfirmed =
    recovered && work.hasAttachments()
      ? "I couldn't confirm the outcome of your file request. Do not repeat it until you've checked the original conversation and any requested actions."
      : undefined;
  let bound;
  try {
    bound = await native.locate(
      anchor.privateOfficeId,
      anchor.replyThreadId,
      registered?.occurrence ?? anchor.occurrenceId,
    );
  } catch (error) {
    if (retryLookup) return "lookup-failed";
    throw error;
  }
  if (!work.current() || !bound || bound.peer !== anchor.privatePeerId) {
    if (work.settle(unconfirmed) && unconfirmed) await outbox.send(work.replyId);
    return;
  }
  return finishExecution({
    work,
    execute: () =>
      consumeReceipt({
        native,
        journal,
        work,
        owner,
        recovered,
        input: { text: recovered ? "" : registered!.text, attachments: [] },
        consume,
      }),
    outbox,
    unconfirmed,
    reply: unconfirmed ? undefined : bound.reply,
  });
}
