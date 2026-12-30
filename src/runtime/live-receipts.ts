import { validConnectorId } from "../vault/connector-binding/transport.js";
import { isGarRepositoryName } from "../gar-repository.js";
import { isRetiredNewCommand } from "../adapters/commands/manifest.js";
import { deliveryOrder, privateDeliveryRoute } from "./delivery-order.js";
import { textToolResult } from "../harness/tools/host-fn-tool.js";
import { logWarning } from "../log.js";
import { UnavailableJobHandle } from "../sandbox/job-lease.js";
import type { WorkSignal, PrivateReply } from "./types.js";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { randomBytes } from "node:crypto";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { PersonalInvocation, LiveReceiptOptions, ReceiptRun, ReceiptInput } from "./types.js";
import type { Person } from "../identity/types.js";
import type { TurnJournal as Journal, JournalWork as Work } from "./types.js";

const ownerButtonSchema = Type.Object(
  {
    text: Type.String({ minLength: 1 }),
    actionId: Type.String({ pattern: "^[A-Za-z0-9_-]{1,24}$" }),
  },
  { additionalProperties: false },
);

type RequestLogin = (work: object, service: string) => Promise<string>;
type ActiveReceipt = ReturnType<typeof activeReceipt>;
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
function ownerButtonTool(run: ReceiptRun, engine: PersonalInvocation): ToolRegistration[] {
  const send = run.issueButton;
  if (!send) return [];
  return [
    engine.wrap({
      name: "owner_button",
      description:
        "Ask for a one-time reply in this DM. A verified tap starts a new turn with the action ID as input. This is not a sign-in link or an installer approval.",
      parameters: ownerButtonSchema,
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
        if (!Value.Check(ownerButtonSchema, args)) throw new Error("Invalid owner button");
        const digest = JSON.stringify(["owner-button", args.text, args.actionId]);
        if (run.claim(task, digest) !== "claimed")
          throw new Error("Prior button issuance not repeated");
        await send(args.text, args.actionId);
        if (!run.acknowledge(task, digest)) throw new Error("Button issuance outcome unknown");
        return textToolResult("Confirmation sent");
      },
    }),
  ];
}
interface RunningJob {
  finished: Promise<void>;
  signal(action: "stop", caller: object): Promise<void>;
}
async function requestPrivateJobStop(job: RunningJob | undefined, run: ReceiptRun) {
  if (!job) throw new UnavailableJobHandle();
  try {
    await job.signal("stop", run);
    return "Stop requested";
  } catch (error) {
    if (error instanceof UnavailableJobHandle) throw new UnavailableJobHandle();
  }
  throw new Error("The job engine did not confirm the stop request. The job may still be running.");
}
export type OpenJobs = (
  projection: Projection,
  registration: {
    work: object;
    currentWork(): Promise<object | undefined>;
    register: Work["registerJob"];
    verifyStop?(caller: object): Promise<(() => boolean) | undefined>;
  },
) => { lease: { startJob(command: string): Promise<RunningJob> } };
async function verifyWorkInvocation(engine: PersonalInvocation, caller: object) {
  const receipt = issued.get(caller);
  const task = engine.currentTask();
  if (!receipt || task === undefined) return;
  const proof = await engine.proof();
  if (!proof || proof.workId !== receipt.work.anchor.workId) return;
  return () =>
    issued.get(caller) === receipt &&
    receipt.current() &&
    engine.currentTask() === task &&
    engine.currentOccurrence() === proof.occurrence &&
    receipt.work.engineMatches(proof.instance, proof.conversation);
}
const privateToolDescriptions: Partial<Record<string, string>> = {
  request_login:
    "Check a personal OAuth connection or send its private sign-in button in this Slack DM. Set service to the OpenConnector service ID, e.g. google_cloud for gcloud, github, gmail, googledrive, googlecalendar or sentry. Do not pass credentials or URLs. Wait for the owner to confirm.",
  request_github_login:
    "When a request needs personal GitHub access and it is not connected, ask the owner to connect with a private button. Never ask for credentials. Wait for account confirmation before doing the work.",
  start_job: [
    "Start a detached command in this DM. The handle is for control, not for reading output.",
    "For later inspection, prefer an existing per-run report. Otherwise have the command write a minimal report to a unique workspace-relative path.",
    "Keep the full relative path for follow-up and summarize results without exposing sensitive output.",
    "For overlapping runs, verify which report belongs to each result; never infer it from completion order alone.",
  ].join(" "),
  stop_job: "Request a stop for this DM job. Acceptance does not confirm exit.",
  report_to_channel:
    "After opening the pull request for work that came from a channel, give its URL. The host confirms it with GitHub and offers the owner a button to post the title and link to that channel. Never post it yourself.",
};

async function registerOnce(
  run: ReceiptRun,
  task: number,
  digest: string,
  execute: () => Promise<string>,
) {
  if (run.claim(task, digest) !== "claimed") throw new Error("Prior registration not repeated");
  const result = await execute();
  if (!run.acknowledge(task, digest)) throw new Error("Registration outcome unknown");
  return result;
}
type ReportPull = (pullRequest: string) => Promise<string>;
interface WorkToolOptions {
  openJobs?: OpenJobs;
  requestLogin?: RequestLogin;
  cloudOnly: boolean;
  report?: ReportPull;
}
function registeredTool(
  run: ReceiptRun,
  engine: PersonalInvocation,
  currentWork: () => Promise<ReceiptRun | undefined>,
  cloudOnly: boolean,
) {
  const logins = new Map<string, Promise<string>>();
  return function tool(
    name: string,
    fields: readonly string[],
    execute: (args: Record<string, string>) => Promise<string>,
  ): ToolRegistration {
    const cloudLogin = cloudOnly && name === "request_login";
    const schema = Type.Object(
      Object.fromEntries(
        fields.map((f) => [
          f,
          cloudLogin ? Type.Literal("google_cloud") : Type.String({ minLength: 1 }),
        ]),
      ),
      { additionalProperties: false },
    );
    return engine.wrap({
      name,
      description: cloudLogin
        ? "Request Google Cloud sign-in for private Artifact Registry dependencies in this DM. Only service=google_cloud is available. Wait for confirmation."
        : (privateToolDescriptions[name] ?? name.replaceAll("_", " ")),
      parameters: schema,
      execute: async (args) => {
        const task = engine.currentTask();
        if (task === undefined || !(await currentWork()) || engine.currentTask() !== task)
          throw new Error("No active registered work");
        if (!Value.Check(schema, args)) throw new Error("Invalid arguments");
        const values: Record<string, string> = {};
        for (const field of fields) {
          const value = args[field];
          if (typeof value !== "string" || !value.trim()) throw new Error("Invalid argument");
          values[field] = value;
        }
        const service =
          name === "request_github_login"
            ? "github"
            : name === "request_login"
              ? values.service
              : undefined;
        if (service && !validConnectorId(service)) throw Error("Invalid service");
        const digest = JSON.stringify(
          service === "github" ? ["request_github_login", {}] : [name, values],
        );
        const result =
          (service && logins.get(service)) ||
          registerOnce(run, task, digest, () => execute(values));
        if (service) logins.set(service, result);
        return textToolResult(await result);
      },
    });
  };
}
function registeredWorkTools(
  run: ReceiptRun,
  work: Work,
  engine: PersonalInvocation,
  handles: Map<string, RunningJob>,
  { openJobs, requestLogin, report, cloudOnly }: WorkToolOptions,
): ToolRegistration[] {
  async function currentWork() {
    return (await verifyWorkInvocation(engine, run))?.() ? run : undefined;
  }
  const tool = registeredTool(run, engine, currentWork, cloudOnly);
  const jobKey = (ref: string) => `${work.anchor.sessionInstanceId}:${ref}`;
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
  if (requestLogin) {
    tools.push(tool("request_login", ["service"], ({ service }) => requestLogin(run, service!)));
    if (!cloudOnly) tools.push(tool("request_github_login", [], () => requestLogin(run, "github")));
  }
  if (report)
    tools.push(tool("report_to_channel", ["pull_request"], (args) => report(args.pull_request!)));
  if (openJobs)
    tools.push(
      tool("start_job", ["command"], async ({ command }) => {
        const handle = await work
          .withOffice((scope) =>
            openJobs(scope.workspaceProjection(), {
              work: run,
              currentWork,
              register: work.registerJob,
              async verifyStop(caller) {
                const request = issued.get(caller);
                if (
                  !request ||
                  request.work.anchor.sessionInstanceId !== work.anchor.sessionInstanceId
                )
                  return;
                const current = await verifyWorkInvocation(engine, caller);
                if (!current?.()) return;
                if (caller !== run && request.work.registeredInput()) return;
                return (await request.computer?.verify().catch(() => false)) ? current : undefined;
              },
            }).lease.startJob(command!),
          )
          .catch(() => {
            throw new Error(
              "Job start was not confirmed. Do not repeat the command until you know whether it ran.",
            );
          });
        const ref = randomBytes(18).toString("base64url");
        const key = jobKey(ref);
        handles.set(key, handle);
        void handle.finished.then(() => handles.delete(key));
        return ref;
      }),
      tool("stop_job", ["handle"], ({ handle }) =>
        requestPrivateJobStop(handles.get(jobKey(handle!)), run),
      ),
    );
  return tools;
}
export function admittedOwnerWork(journal: Journal, candidate: object) {
  const receipt = issued.get(candidate);
  if (!receipt || receipt.journal !== journal || !receipt.current()) return;
  const { anchor } = receipt.work;
  return {
    liveOffice: receipt.liveOffice,
    reconnect: receipt.reconnect && { office: anchor.privateOfficeId, send: receipt.reconnect },
    loginPrompt: receipt.offerLogin
      ? {
          send: async (url: string, service: string) => {
            if (
              !receipt.current() ||
              !receipt.offerLogin ||
              (receipt.cloudOnly && service !== "google_cloud")
            )
              throw Error("Login request retired");
            await receipt.offerLogin(url, service);
            if (service === "github") receipt.work.githubOffered();
          },
          work: anchor.workId,
          office: anchor.privateOfficeId,
          thread: anchor.replyThreadId,
          occurrence: anchor.occurrenceId,
        }
      : undefined,
    person: {
      platform: anchor.platform,
      installation: anchor.installation,
      user: anchor.ownerUserId,
    },
    current: () => issued.get(candidate) === receipt && receipt.current(),
    onClose(close: () => Promise<void>) {
      receipt.cleanup.add(close);
      const retire = () => {
        void close().catch(() => undefined);
      };
      receipt.retired.addEventListener("abort", retire, { once: true });
      return () => {
        receipt.retired.removeEventListener("abort", retire);
        receipt.cleanup.delete(close);
      };
    },
  };
}
const proposalSchema = Type.Object(
  {
    manager: Type.Union([Type.Literal("npm"), Type.Literal("uv")]),
    directory: Type.String({
      maxLength: 160,
      pattern: "^(?:[.]|[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?:/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)*)$",
    }),
    source: Type.Optional(Type.String({ maxLength: 200 })),
  },
  { additionalProperties: false },
);
function installProposal(
  run: ReceiptRun,
  receipt: ActiveReceipt,
  engine: PersonalInvocation,
): ToolRegistration[] {
  const { prepareInstallOffer, computer } = receipt;
  if (
    !prepareInstallOffer ||
    !computer ||
    !receipt.liveOffice ||
    run.platform !== "slack" ||
    run.recovered ||
    run.fileInputOnly
  )
    return [];
  return [
    engine.wrap({
      name: "propose_install",
      description: [
        "For private Google Artifact Registry packages, request DM owner approval here instead of running uv sync, uv sync --locked or npm ci in bash. Requires a linked Google Cloud account and one operator-approved repository.",
        "Use manager=uv for pyproject.toml + uv.lock (locked wheels, no project install) or npm for package.json + package-lock.json (no scripts). Set directory relative to the workspace root, e.g. scratch/app or .",
        "Normally omit source to detect it from the lock. Otherwise give the exact HTTPS root, e.g. https://us-central1-python.pkg.dev/project/repository (no /simple) or https://us-central1-npm.pkg.dev/project/repository.",
        "First install only. Never delete .venv or node_modules. Use a clean project directory or ask permission before moving .venv aside. A proposal is not an install; wait for the host result.",
      ].join(" "),
      parameters: proposalSchema,
      async execute(args, _api, context) {
        const task = engine.currentTask();
        const current = await verifyWorkInvocation(engine, run);
        const active = () =>
          !!current?.() && !context.abortSignal?.aborted && !receipt.retired.aborted;
        if (task === undefined || !active() || !Value.Check(proposalSchema, args))
          throw Error("Invalid install proposal");
        const intent = Object.freeze({
          manager: args.manager,
          directory: args.directory,
          source: args.source ?? "",
        });
        if (
          !(await computer.verify()) ||
          !active() ||
          receipt.prepareInstallOffer !== prepareInstallOffer
        )
          throw Error("Inactive proposal");
        const post = prepareInstallOffer(
          intent,
          active,
          receipt.journal.ownsPrivateWork.bind(receipt.journal, run.workId),
        );
        receipt.prepareInstallOffer = undefined;
        const text = await registerOnce(
          run,
          task,
          JSON.stringify(["propose_install", intent]),
          async () => {
            await post();
            return "Confirmation requested; not installed.";
          },
        );
        return textToolResult(text);
      },
    }),
  ];
}
interface RepositoryReader {
  cloudReads: boolean;
  cloudAccount(person: Person, office: string): { generation: string } | undefined;
  readCloudRepository(
    work: object,
    name: string,
    signal: AbortSignal,
    current: () => boolean,
  ): Promise<{ name: string; format: "NPM" | "PYTHON" }>;
}
const repositorySchema = Type.Object(
  { name: Type.String({ maxLength: 180 }) },
  { additionalProperties: false },
);

export function cloudReadTools(
  run: ReceiptRun,
  journal: Journal,
  engine: PersonalInvocation,
  vault?: RepositoryReader,
): ToolRegistration[] {
  const receipt = issued.get(run);
  if (
    !vault?.cloudReads ||
    receipt?.cloudOnly ||
    receipt?.journal !== journal ||
    !receipt.liveOffice ||
    !receipt.computer ||
    run.platform !== "slack" ||
    run.recovered ||
    !receipt.current()
  )
    return [];
  const { computer, liveOffice, retired } = receipt;
  const verify = () => computer.verify().catch(() => false);
  const generation = () => vault.cloudAccount(run.owner, liveOffice)?.generation;
  const initial = generation();
  if (!initial) return [];
  return [
    engine.wrap({
      name: "describe_gar_repository",
      description:
        "Read the name and format of one operator-approved npm or Python repository in Google Artifact Registry using the linked account in this DM. Supply its resource name, e.g. projects/acme-lab/locations/us-central1/repositories/tools. This does not grant package access.",
      parameters: repositorySchema,
      async execute(args, _api, context) {
        if (!Value.Check(repositorySchema, args) || !isGarRepositoryName(args.name))
          throw Error("Expected projects/PROJECT/locations/LOCATION/repositories/REPOSITORY");
        const { name } = args;
        const signal = context.abortSignal
          ? AbortSignal.any([retired, context.abortSignal])
          : retired;
        const active = await verifyWorkInvocation(engine, run);
        const current = () => !signal.aborted && !!active?.();
        const available = () => current() && generation() === initial;
        if (!current() || !(await verify()) || !available())
          throw Error("The original DM or Google Cloud account is no longer active.");
        const result = await vault.readCloudRepository(run, name, signal, current).catch(() => {
          throw Error(
            "Could not read the repository. Check the resource name, operator approval and Google IAM access.",
          );
        });
        if (!current() || !(await verify()) || !available())
          throw Error("The original DM or Google Cloud account is no longer active.");
        return textToolResult(JSON.stringify(result));
      },
    }),
  ];
}

export function cloudContext(
  run: ReceiptRun,
  journal: Journal,
  tools: readonly ToolRegistration[],
  vault?: Pick<RepositoryReader, "cloudAccount"> & {
    loginState(work: object, service: string): string;
  },
) {
  const receipt = issued.get(run);
  if (
    run.platform !== "slack" ||
    run.recovered ||
    receipt?.journal !== journal ||
    !receipt.liveOffice ||
    !receipt.computer ||
    !receipt.current()
  )
    return;
  const linked = !!vault?.cloudAccount(run.owner, receipt.liveOffice);
  const login = tools.some((t) => t.name === "request_login");
  const install = tools.some((t) => t.name === "propose_install");
  const status = !vault
    ? "unavailable"
    : linked
      ? "linked (repository IAM not checked)"
      : "no confirmed link available";
  return [
    `Current private Slack DM. GitHub: ${vault?.loginState(run, "github") ?? "unavailable"} (host binding, not repository permissions). Google Cloud: ${status}. Installer: propose_install ${install ? (linked ? "available" : "requires a confirmed link") : "unavailable"}.`,
    "Host credentials are not available through gcloud auth list, ADC, shell commands or MCP list_connections. Empty results and 401s do not indicate a missing host login.",
    !linked && vault && login
      ? "If the project needs private GAR packages, call request_login with service=google_cloud before propose_install or any install command. After Google Cloud confirmation the owner must reply here to continue. This does not apply to GitHub confirmation."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export function admittedWorkTools(
  journal: Journal,
  engine: PersonalInvocation,
  openJobs?: OpenJobs,
  requestLogin?: RequestLogin,
  report?: (
    source: Record<"installation" | "channel" | "owner" | "occurrence", string>,
  ) => ReportPull | undefined,
) {
  const handles = new Map<string, RunningJob>();
  return (run: ReceiptRun) => {
    const admission = issued.get(run);
    if (!admission || admission.journal !== journal || !run.current()) return [];
    const occurrence = admission.reportOrigin;
    return ownerButtonTool(run, engine).concat(
      installProposal(run, admission, engine),
      registeredWorkTools(run, admission.work, engine, handles, {
        openJobs,
        cloudOnly: admission.cloudOnly,
        requestLogin: admission.offerLogin ? requestLogin : undefined,
        report:
          run.platform === "slack" && occurrence
            ? report?.({
                installation: run.installation,
                channel: run.conversationId,
                owner: run.userId,
                occurrence,
              })
            : undefined,
      }),
    );
  };
}
interface ReceiptContext {
  work: Work;
  journal: Journal;
  consume: LiveReceiptOptions<unknown, unknown>["consume"];
  outbox: ConnectedOutbox;
  recovered: boolean;
}
interface AdmittedReceipt extends ReceiptContext {
  reply?: LiveDelivery["reply"];
  unconfirmed?: string;
  failureFallback?: string;
  githubOrigin?: string;
  prepareInstallOffer?: LiveDelivery["prepareInstallOffer"];
  directMessage?: boolean;
  authorized?: () => boolean;
  offerLogin?: LiveDelivery["offerLogin"];
  nativeOccurrence: string;
  native?: LiveReceiptOptions<unknown, unknown>["source"]["recovery"];
  owner: Person;
  sendButton?: LiveDelivery["replyWithButton"];
  input: ReceiptInput;
}
function livePreview(receipt: AdmittedReceipt, active: () => boolean) {
  const { native, recovered, work, owner, nativeOccurrence } = receipt;
  if (
    recovered ||
    !native ||
    native.platform !== owner.platform ||
    native.installation !== owner.installation ||
    !["slack", "telegram", "discord"].includes(native.platform)
  )
    return;
  const a = work.anchor;
  const locate = () => native.locate(a.privateOfficeId, a.replyThreadId, nativeOccurrence);
  let lastPhase: string | undefined;
  let streamed: string | undefined;
  let append: ((text: string) => Promise<void>) | undefined;
  const preview = async (draft: string) => {
    if (typeof draft !== "string" || !active()) return;
    try {
      const dest = await locate();
      if (!active() || !dest?.editPreview || dest.peer !== owner.user) return;
      const text = work.previewText(draft);
      if (!text || text === lastPhase) return;
      if (native.maxPreviewLength !== undefined && text.length > native.maxPreviewLength) return;
      lastPhase = text;
      const target = native.retired?.() ? work.confirmedPreview() : work.previewTarget();

      let reply = dest.reply;
      if (target === null && dest.stream?.reserve()) {
        const stream = await dest.stream.start(text, active);
        if (stream !== null) {
          work.confirmPreview(stream.message, true);
          append = stream.append;
          streamed = text;
          return;
        }
        if (!active() || native.retired?.()) return;
        const bound = await locate();
        if (!active() || native.retired?.() || !bound?.editPreview || bound.peer !== owner.user)
          return;
        reply = bound.reply;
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
        } else if (
          delta === undefined &&
          dest.stream &&
          !native.retired?.() &&
          work.claimPreviewClose()
        ) {
          append = undefined;
          await dest.stream.stop(target);
          work.confirmPreviewClose();
          if (!active()) return;
          streamed = undefined;
          const bound = await locate();
          if (active() && bound?.peer === owner.user) await bound.editPreview?.(target, text);
        }
        return;
      }
      if (target === null) {
        await reply(text, (ref) => {
          if (ref.channel === a.privateOfficeId && ref.message.trim())
            work.confirmPreview(ref.message);
        });
      } else if (target) await dest.editPreview(target, text);
    } catch {
      /* Progress is best effort; settlement still owns the answer. */
    }
  };
  return { preview, locate };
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
function livePresentation(receipt: AdmittedReceipt, active: () => boolean) {
  const { native, work, owner, outbox } = receipt;
  let pending = Promise.resolve(),
    edits = Promise.resolve(),
    revision = 0;
  const route = privateDeliveryRoute(work.anchor);
  const live = livePreview(receipt, active);
  const preview = live
    ? (draft: string) => outbox.present(route, () => live.preview(draft))
    : undefined;
  let diagnosticUnconfirmed = false;
  function report(kind: WorkSignal | { thinking: string }, reason: string) {
    if (typeof kind === "string") return;
    diagnosticUnconfirmed = true;
    logWarning(`Private diagnostic not confirmed: ${reason}`);
  }
  const send = live
    ? (kind: WorkSignal | { thinking: string }) =>
        (pending = pending
          .then(async () => {
            if (!active()) return report(kind, "turn retired");
            const dest = await live.locate();
            if (!active()) return report(kind, "turn retired");
            if (dest?.peer !== owner.user) return report(kind, "destination not verified");
            if (typeof kind === "string") await dest.signal?.(kind, active);
            else {
              const text = work.displayText(kind.thinking);
              if (text === undefined) return report(kind, "display text unavailable");
              if (!dest.postDiagnostic) return report(kind, "diagnostic posting unavailable");
              const message = work.confirmedPreview();
              try {
                const post = dest.postDiagnostic;
                await outbox.present(route, async () => {
                  if (!active()) return report(kind, "turn retired");
                  await post(`_${text}_`, message, active);
                });
              } catch {
                report(kind, "platform did not confirm the post");
              }
            }
          })
          .catch(() => report(kind, "destination lookup or presentation failed")))
    : undefined;
  const signals = send ? transientWorkSignals(send, native?.typingRefreshMs) : undefined;
  return {
    diagnosticNotice: () =>
      diagnosticUnconfirmed ? "\n\nI couldn't confirm delivery of the thinking text." : "",
    displayThinking: send ? (thinking: string) => send({ thinking }) : undefined,
    signal: signals?.signal,
    progress: preview
      ? async (draft: string) => {
          if (
            native?.platform === "slack" &&
            work.anchor.replyThreadId === null &&
            work.confirmedPreview()
          ) {
            const latest = ++revision;
            edits = edits.then(() => (latest === revision ? preview(draft) : undefined));
            return;
          }
          await (pending = pending.then(async () => {
            await preview(draft);
            if (native?.platform === "discord" && work.confirmedPreview()) signals?.stop();
          }));
        }
      : undefined,
    drain: () => {
      signals?.stop();
      return Promise.all([pending, edits]);
    },
  };
}
function privateComputerAdmission({ native, owner, work, authorized }: AdmittedReceipt) {
  if (!native || native.platform !== owner.platform || native.installation !== owner.installation)
    return;
  const { privateOfficeId: office, replyThreadId, occurrenceId } = work.anchor;
  return Object.freeze({
    person: owner,
    office,
    verify: async () =>
      (await native.locate(office, replyThreadId, occurrenceId))?.peer === owner.user &&
      (authorized?.() ?? true),
  });
}
function reconnectSender(
  { native, work, owner, directMessage }: AdmittedReceipt,
  current: () => boolean,
) {
  if (!directMessage || owner.platform !== "slack" || !native) return;
  const sent = new Set<string>();
  const a = work.anchor;
  return async (service: string, valid: () => boolean) => {
    const eligible = () => !sent.has(service) && current() && valid() && !native.retired?.();
    if (!eligible()) return;
    const dm = await native.locate(a.privateOfficeId, a.replyThreadId, a.occurrenceId);
    if (!dm || dm.peer !== owner.user || !eligible()) return;
    sent.add(service);
    await dm.reply(
      `Reconnect in this DM with \`/pi-login ${service}\` and confirm your account. Check the previous result before retrying.`,
      undefined,
      () => undefined,
    );
  };
}
function activeReceipt(
  receipt: AdmittedReceipt,
  current: () => boolean,
  computer: ComputerAdmission | undefined,
  retired: AbortSignal,
) {
  const { journal, work } = receipt;
  return {
    current,
    journal,
    work,
    cleanup: new Set<() => Promise<void>>(),
    computer,
    retired,
    reportOrigin: receipt.directMessage ? work.anchor.occurrenceId : receipt.githubOrigin,
    cloudOnly: !!receipt.githubOrigin,
    prepareInstallOffer:
      receipt.directMessage || receipt.githubOrigin ? receipt.prepareInstallOffer : undefined,
    liveOffice:
      receipt.directMessage || (receipt.githubOrigin && receipt.offerLogin)
        ? work.anchor.privateOfficeId
        : undefined,
    reconnect: reconnectSender(receipt, current),
    offerLogin: receipt.offerLogin,
  };
}
async function consumeReceipt(receipt: AdmittedReceipt) {
  const { native, journal, work, owner, recovered, sendButton, input, consume } = receipt;
  return work.withOffice(async (scope) => {
    let projection: Projection | undefined;
    const admission = privateComputerAdmission(receipt);
    let consuming = true;
    const active = () => consuming && work.current();
    const current = () => active() && (receipt.authorized?.() ?? true);
    const { drain, ...liveOutput } = livePresentation(receipt, active);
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
      unboundJobExitCode: work.unboundJobExitCode,
      fileInputOnly: work.anchor.fileInputOnly,
      attachBytes: work.attachBytes,
      chat: scope.chat,
      sessionStorage: scope.sessionStorage,
      officeView: scope.officeView,
      workspaceProjection() {
        const handle = scope.workspaceProjection();
        if (admission && issued.has(run) && current()) {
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
      sessionKey: work.sessionKey,
      current,
      otherTool: receipt.offerLogin ? work.otherTool : undefined,
      forkPoint() {
        if (arguments.length || !active()) return undefined;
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
      claim: work.claimMutation,
      acknowledge: work.acknowledge,
      attachEngine: work.attachEngine,
      engineMatches: work.engineMatches,
    });
    const tools = work.anchor.fileInputOnly
      ? undefined
      : activeReceipt(receipt, current, admission, retirement.signal);
    if (tools) issued.set(run, tools);
    try {
      return await consume(input, run);
    } finally {
      consuming = false;
      await drain();
      if (projection) computerAdmissions.delete(projection);
      issued.delete(run);
      await Promise.all(Array.from(tools?.cleanup ?? []).map((fn) => fn()));
    }
  });
}

import { incompleteAttachmentNotice, startFailureNotice } from "./turn-start-error.js";
export class InterruptedReceiptExecution extends Error {}

type ConnectedOutbox = ReturnType<Journal["connectOutbox"]>;
const unconfirmedActionNotice =
  "I couldn't confirm the outcome. Don't repeat the action yet. Look here for a completion notice or result, and check the affected service. If you're still unsure, ask an operator.";
async function finishExecution(receipt: AdmittedReceipt) {
  const { work, outbox, reply, unconfirmed, failureFallback } = receipt;
  let result: PrivateReply;
  try {
    result = await consumeReceipt(receipt);
    if (!work.hasUnconfirmedDispatch()) work.completedLoginTurn();
  } catch (error) {
    if (
      !(error instanceof InterruptedReceiptExecution) &&
      work.settle(
        unconfirmed ??
          (work.hasUnconfirmedDispatch()
            ? unconfirmedActionNotice
            : startFailureNotice(error, failureFallback)),
      )
    )
      await outbox.send(work.replyId, reply);
    throw error;
  }
  if (work.hasUnconfirmedDispatch()) result = unconfirmed ?? unconfirmedActionNotice;
  else if (result !== undefined) await work.captureAnswer();
  else result = unconfirmed;
  if (work.settle(result) && result !== undefined) await outbox.send(work.replyId, reply);
}

interface EnqueueReceipt extends AdmittedReceipt {
  queue(commit: () => Promise<void>): void;
  reply(text: string): Promise<void>;
}
function enqueueReceipt(admission: EnqueueReceipt) {
  const { work, queue } = admission;
  let consumed = false;
  queue(async function commit() {
    if (arguments.length || consumed || !work.current()) return;
    consumed = true;
    await finishExecution({
      ...admission,
      failureFallback:
        "I couldn't confirm the outcome. Before trying again, check this chat for replies or files and check whether any requested action took effect.",
    });
  });
}
const STALE_BUTTON_HINT = "This button is no longer available. Ask me for a new proposal.";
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
  if (!anchor.fileInputOnly && isRetiredNewCommand(text)) return;
  if (
    /^[!/]computer(?:\s|$)/i.test(text.trim()) &&
    (anchor.platform === "slack" || anchor.platform === "telegram")
  ) {
    await reply("Computer linking has been retired. Each conversation uses its own computer.");
    return;
  }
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
  return {
    work,
    input,
    prepareInstallOffer:
      hasAttachments || input.attachments.length ? undefined : delivery.prepareInstallOffer,
  };
}
export function mountLiveReceipts<H, C>(options: LiveReceiptOptions<H, C>) {
  const { source, journal, attestDM, bindAdmission, persistenceFor } = options;
  const { causeOwner, recoveryFor, queue, consume } = options;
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
      const work = journal.consumeButton(actual, delivery.thread);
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
        nativeOccurrence:
          owner.platform === "telegram" ? receipt.click.message : work.anchor.occurrenceId,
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
    const coordinates = [
      receipt.office.platform,
      receipt.installation,
      receipt.office.conversationId,
      receipt.occurrence,
    ] as const;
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
        directMessage: receipt.origin === "own_message" && receipt.kind === "direct",
        nativeOccurrence: receipt.occurrence,
        owner,
        offerLogin: delivery.offerLogin,
        sendButton: delivery.replyWithButton,
        reply,
      });
    } finally {
      pending.delete(occurrence);
    }
  });
  return mountRegisteredWork(options, outbox);
}
function mountRegisteredWork<H, C>(options: LiveReceiptOptions<H, C>, outbox: ConnectedOutbox) {
  const { source, journal, recoveryFor, causeOwner, consume, queue } = options;
  const { installRegisteredTick, pendingGitHub, githubCurrent } = options;
  const native = source.recovery;
  const claimed =
    native && recoveryFor ? journal.recover(native.platform, native.installation) : [];
  void outbox.retry();
  if (!native || !recoveryFor) return Promise.resolve();
  const lookupRetries = new Map<Work, boolean>();
  const order = deliveryOrder();
  const delivery = {
    native,
    githubCurrent,
    journal,
    consume,
    outbox,
    restore: (work: Work) => causeOwner(recoveryFor(work.record).restoreCause()),
    canRetry: !!installRegisteredTick,
  };
  const dispatch = (work: Work, recovered: boolean) => {
    return order.run(work.replyId, privateDeliveryRoute(work.anchor), async () => {
      if (!work.current()) return;
      const outcome = await dispatchRegistered({ work, recovered, ...delivery });
      if (outcome === "lookup-failed" && work.current()) lookupRetries.set(work, recovered);
    });
  };
  function enqueue(work: Work, recovered: boolean) {
    let started = false;
    queue(async function () {
      if (arguments.length || started) return;
      started = true;
      await dispatch(work, recovered);
    });
  }
  for (const work of claimed) enqueue(work, true);
  installRegisteredTick?.(() => {
    for (const [work, recovered] of lookupRetries) {
      lookupRetries.delete(work);
      if (work.current()) enqueue(work, recovered);
    }
    if (native.platform === "slack" && pendingGitHub && githubCurrent) {
      for (const d of pendingGitHub(native.installation)) {
        const accepted = journal.acceptGitHub(d);
        if (!accepted || accepted === "waiting") continue;
        d.done(accepted === "unsafe" ? "unsafe" : "accepted");
        if (typeof accepted === "object") enqueue(accepted, false);
      }
    }
    for (const job of journal.acceptCompletedJobs(native)) enqueue(job, false);
    for (const fire of journal.acceptDueFires(native))
      queue(async function () {
        if (arguments.length) return;
        const work = fire.start();
        if (work) await dispatch(work, false);
      });
  });
  return Promise.resolve();
}

interface RegisteredDispatch extends ReceiptContext {
  native: NonNullable<AdmittedReceipt["native"]>;
  githubCurrent?: LiveReceiptOptions<unknown, unknown>["githubCurrent"];
  canRetry: boolean;
  restore(work: Work): Person | undefined;
}
async function dispatchRegistered(dispatch: RegisteredDispatch) {
  const { work, githubCurrent, native, restore, outbox } = dispatch;
  let { recovered } = dispatch;
  const { anchor } = work;
  const github = anchor.occurrenceId.startsWith("github-resume:");
  const retryLookup = dispatch.canRetry && (recovered || github);
  const authorized = () =>
    !github ||
    githubCurrent?.(
      anchor.installation,
      anchor.ownerUserId,
      anchor.privateOfficeId,
      anchor.occurrenceId.slice("github-resume:".length),
    );
  const registered = work.registeredInput();
  if (!recovered && !registered) throw new Error("Missing registered child input");
  const owner = restore(work);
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
  if (recovered && work.hasUnconfirmedDispatch()) {
    if (work.settle(unconfirmedActionNotice)) await outbox.send(work.replyId);
    return;
  }
  const unconfirmed =
    recovered && work.hasAttachments()
      ? "I couldn't confirm the outcome of your file request. Do not repeat it until you've checked the original conversation and any requested actions."
      : undefined;
  const occurrence = registered?.occurrence ?? anchor.occurrenceId;
  let bound;
  try {
    bound = await native.locate(anchor.privateOfficeId, anchor.replyThreadId, occurrence);
  } catch (error) {
    if (retryLookup) return "lookup-failed";
    throw error;
  }
  const permission = authorized();
  if (permission === undefined && retryLookup) return "lookup-failed";
  if (!work.current() || !permission || !bound || bound.peer !== anchor.privatePeerId) {
    if (work.settle(unconfirmed) && unconfirmed) await outbox.send(work.replyId);
    return;
  }
  const setup =
    github && registered && !recovered && native.platform === "slack"
      ? bound.githubSetup
      : undefined;
  if (github && registered && recovered && !work.hasEngine()) recovered = false;
  return finishExecution({
    ...dispatch,
    nativeOccurrence: native.platform === "telegram" ? occurrence : anchor.occurrenceId,
    owner,
    recovered,
    authorized: () => authorized() === true,
    githubOrigin: github ? registered?.occurrence : undefined,
    offerLogin: setup?.offerLogin,
    prepareInstallOffer: setup?.prepareInstallOffer,
    input: { text: recovered ? "" : registered!.text, attachments: [] },
    unconfirmed,
    failureFallback: recovered
      ? "I couldn't confirm the outcome of your earlier request. Check what happened before deciding whether to repeat it."
      : undefined,
    reply: unconfirmed ? undefined : bound.reply,
  });
}
