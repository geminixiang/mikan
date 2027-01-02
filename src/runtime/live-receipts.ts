import { frozenAttachments, receiptInputs } from "../office/receipt-files.js";
import { cloudMcpService } from "../cloud-mcp-consent.js";
import { validConnectorId } from "../vault/connector-binding/transport.js";
import { isGarRepositoryName } from "../gar-repository.js";
import { isRetiredNewCommand } from "../adapters/commands/manifest.js";
import { deliveryOrder, privateDeliveryRoute } from "./delivery-order.js";
import { textToolResult } from "../harness/tools/host-fn-tool.js";
import { logWarning } from "../log.js";
import { UnavailableJobHandle } from "../sandbox/job-lease.js";
import type { WorkSignal, PrivateReply } from "./types.js";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { PersonalEventWrite } from "../events/types.js";
import { createHash, randomBytes } from "node:crypto";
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
  readonly projectRevision?: string;
  current(): boolean;
  inputs(attachments: ReceiptInput["attachments"]): readonly { name: string; bytes: Uint8Array }[];
  verify(): Promise<boolean>;
}
const computerAdmissions = new WeakMap<
  object,
  { journal: Journal; admission: ComputerAdmission }
>();
export function verifiedComputerAdmission(journal: Journal, projection: object) {
  const item = computerAdmissions.get(projection);
  return item?.journal === journal && item.admission.current() ? item.admission : undefined;
}
function ownerButtonTool(run: ReceiptRun, engine: PersonalInvocation): ToolRegistration[] {
  const send = run.issueButton;
  if (!send) return [];
  return [
    engine.wrap({
      name: "owner_button",
      description:
        "Ask for a one-time reply in this DM. A verified tap starts a new turn with the action ID as input. This is not a sign-in link.",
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
    "Check a personal OAuth connection or send its private sign-in button in this Slack DM. Set service to the OpenConnector service ID, e.g. google_cloud for Artifact Registry packages only, github, gmail, googledrive, googledocs, googlesheets, googlecalendar, googlechat, googleforms, googlemeet, googleslides, googletasks or sentry. Do not pass credentials or URLs. Wait for the owner to confirm.",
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
  const tools: ToolRegistration[] = [];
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
    cloudMcpOffice: receipt.cloudMcpOffice,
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
interface RepositoryReader {
  cloudReads: boolean;
  cloudAccount(
    person: Person,
    office: string,
  ): { generation: string; computerReads: boolean } | undefined;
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
        "Read the name and format of one operator-approved npm or Python repository in Google Artifact Registry using the linked account in this DM. Supply its resource name, e.g. projects/acme-lab/locations/us-central1/repositories/tools. This lookup is not required for installation and does not grant package access.",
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

export function withCloudMcpLogin(tool: ToolRegistration): ToolRegistration {
  if (tool.name !== "request_login") return tool;
  return {
    ...tool,
    description: `${tool.description} For Google Cloud MCP use service=${cloudMcpService}, separate from Artifact Registry.`,
  };
}

export async function cloudContext(
  run: ReceiptRun,
  journal: Journal,
  tools: readonly ToolRegistration[],
  vault?: Pick<RepositoryReader, "cloudAccount"> & {
    cloudDownloads: boolean;
    cloudMcpConfigured(): Promise<boolean>;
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
  const checkMcp = receipt.cloudMcpOffice ? vault : undefined;
  const configured = checkMcp && (await checkMcp.cloudMcpConfigured());
  if (!receipt.current()) return;
  const mcp = checkMcp && (configured ? checkMcp.loginState(run, cloudMcpService) : "unavailable");
  const account = vault?.cloudAccount(run.owner, receipt.liveOffice);
  const linked = account?.computerReads;
  const login = tools.some((t) => t.name === "request_login");
  const status = !vault
    ? "unavailable"
    : linked
      ? "linked (repository IAM not checked)"
      : account
        ? "NOT connected for package access; computer access needs confirmation"
        : "no confirmed link available";
  const packages = !vault?.cloudDownloads
    ? "package relay unavailable"
    : linked
      ? "uv and npm can request private packages from operator-approved repositories; linking does not guarantee access"
      : login
        ? "For private GAR packages call request_login with service=google_cloud before installing. After Google Cloud confirmation the owner must reply here to continue. This does not apply to GitHub confirmation"
        : "package access not confirmed";
  const lookup = tools.some((t) => t.name === "describe_gar_repository")
    ? "describe_gar_repository can check the name and format of an approved repository separately."
    : "No repository description tool this turn.";
  const googleCloudMcp = !!mcp && mcp !== "unavailable";
  const personalContext = [
    `Current private Slack DM. GitHub: ${vault?.loginState(run, "github") ?? "unavailable"} (host binding, not repository permissions). Google Cloud: ${status}. Artifact Registry only: ${packages}. ${lookup}`,
    "The google_cloud package link does not sign in gcloud, provide ADC, or authorize Cloud Logging, Cloud Run or IAM. It is absent from MCP search_actions and list_connections. Empty results and 401s do not prove IAM denial. A separate native login is independent.",
    googleCloudMcp
      ? `Google Cloud MCP: ${mcp} (host binding only, not proof of server enablement or IAM). For capability questions explain the difference without initiating login. Never use the package login for Cloud management.`
      : mcp
        ? "Google Cloud MCP: unavailable."
        : "",
  ]
    .filter(Boolean)
    .join(" ");
  return { personalContext, googleCloudMcp };
}

export function admittedEventSchedule(run: ReceiptRun) {
  const receipt = issued.get(run);
  if (!receipt || !receipt.current()) return undefined;
  return (task: number): PersonalEventWrite =>
    (payload, filename) => {
      if (issued.get(run) !== receipt || !receipt.current())
        throw Error("Schedule request retired");
      const definition =
        payload === "delete"
          ? ["delete"]
          : payload.type === "periodic"
            ? [payload.type, payload.schedule, payload.timezone, payload.text]
            : [payload.type, payload.type === "one-shot" ? payload.at : null, payload.text];
      const digest = createHash("sha256")
        .update(JSON.stringify(["event", filename ?? null, ...definition]))
        .digest("hex");
      if (run.claim(task, digest) !== "claimed")
        throw Error("Prior schedule registration not repeated");
      const saved = receipt.work.writeSchedule(payload, filename);
      if (!run.acknowledge(task, digest))
        throw Error("Schedule outcome unknown. List events before making changes.");
      return saved.filename;
    };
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
  cloudHint?: { task: number; text: string };
  reply?: LiveDelivery["reply"];
  unconfirmed?: string;
  failureFallback?: string;
  githubOrigin?: string;
  eventName?: string;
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
function privateComputerAdmission(
  receipt: AdmittedReceipt,
  active: () => boolean,
  retired: AbortSignal,
) {
  const { native, owner, work, authorized, input, recovered, directMessage } = receipt;
  if (!native || native.platform !== owner.platform || native.installation !== owner.installation)
    return;
  const { privateOfficeId: office, replyThreadId, occurrenceId } = work.anchor;
  const projectRevision =
    work.anchor.projectRevision &&
    owner.platform === "slack" &&
    !work.anchor.fileInputOnly &&
    (directMessage || (recovered && !work.hasAttachments() && !work.registeredInput()))
      ? work.anchor.projectRevision
      : undefined;
  const files = projectRevision && !recovered ? input.attachments : [];
  const current = () => !projectRevision || (!retired.aborted && active() && !native.retired?.());
  return Object.freeze({
    person: owner,
    office,
    projectRevision,
    current,
    inputs(attachments: ReceiptInput["attachments"]) {
      if (
        !projectRevision ||
        !current() ||
        files.length !== attachments.length ||
        files.some((file, index) => file !== attachments[index])
      )
        throw Error("Project input does not match the active receipt");
      return receiptInputs({ platform: "slack", conversationId: office }, files);
    },
    verify: async () =>
      current() &&
      (await native.locate(office, replyThreadId, occurrenceId))?.peer === owner.user &&
      current() &&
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
    cloudMcpOffice:
      receipt.directMessage && !receipt.recovered && computer
        ? work.anchor.privateOfficeId
        : undefined,
    liveOffice:
      receipt.directMessage || (receipt.githubOrigin && receipt.offerLogin)
        ? work.anchor.privateOfficeId
        : undefined,
    reconnect: reconnectSender(receipt, current),
    offerLogin: receipt.offerLogin,
  };
}
async function withReceiptCleanup(
  consume: () => Promise<PrivateReply>,
  cleanup: () => Promise<void>,
) {
  let result: PrivateReply;
  try {
    result = await consume();
  } catch (error) {
    await cleanup().catch(() => logWarning("Private receipt cleanup failed after a turn error"));
    throw error;
  }
  await cleanup();
  return result;
}
async function consumeReceipt(receipt: AdmittedReceipt) {
  const { native, journal, work, owner, recovered, sendButton, input, consume } = receipt;
  return work.withOffice(async (scope) => {
    let projection: Projection | undefined;
    let consuming = true;
    const active = () => consuming && work.current();
    const current = () => active() && (receipt.authorized?.() ?? true);
    const retirement = new AbortController();
    const admission = privateComputerAdmission(receipt, active, retirement.signal);
    const { drain, ...liveOutput } = livePresentation(receipt, active);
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
      cloudFailure(category: unknown, task: number) {
        const text = cloudHints.get(category);
        if (text && current() && receipt.directMessage && !recovered && owner.platform === "slack")
          receipt.cloudHint = { task, text };
      },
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
      eventName: receipt.eventName,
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
    async function cleanup() {
      consuming = false;
      await drain();
      if (projection) computerAdmissions.delete(projection);
      issued.delete(run);
      await Promise.all(Array.from(tools?.cleanup ?? []).map((fn) => fn()));
    }
    return withReceiptCleanup(() => consume(input, run), cleanup);
  });
}

import { incompleteAttachmentNotice, startFailureNotice } from "./turn-start-error.js";
export class InterruptedReceiptExecution extends Error {}

type ConnectedOutbox = ReturnType<Journal["connectOutbox"]>;
const cloudHints = new Map<unknown, string>([
  ["authentication", "Check the linked account."],
  ["scope", "Check the OAuth scope."],
  ["access", "Check IAM, OAuth scopes, organization policy and API enablement."],
  ["iam", "Check IAM permissions for this resource."],
  ["api_disabled", "Check API enablement and MCP availability in the consumer project."],
  ["quota_project", "Check the quota project and serviceusage.services.use."],
  ["billing", "Check billing in the consumer project."],
  ["quota", "Check rate limits and quota."],
  ["invalid_arguments", "Check the tool arguments against the current schema."],
  ["not_found", "Check the endpoint, tool name and resource."],
  ["input_required", "The tool requested additional input."],
  ["tool_error", "Check the tool arguments and access."],
  ["protocol", "Check MCP protocol support."],
  ["interrupted", "The request was interrupted."],
  ["invalid_output", "Check the result size and format."],
  ["request_failed", "Check the configured server and service status."],
]);
function uncertainReply(receipt: AdmittedReceipt) {
  return receipt.cloudHint && receipt.work.onlyUnconfirmed(receipt.cloudHint.task)
    ? `Google Cloud MCP: ${receipt.cloudHint.text}\n\n${unconfirmedActionNotice}`
    : unconfirmedActionNotice;
}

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
            ? uncertainReply(receipt)
            : startFailureNotice(error, failureFallback)),
      )
    )
      await outbox.send(work.replyId, reply);
    throw error;
  }
  if (work.hasUnconfirmedDispatch()) result = unconfirmed ?? uncertainReply(receipt);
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
    attachments: frozenAttachments(files),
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
  return { work, input };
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
  if (unconfirmed && anchor.projectRevision) {
    if (work.settle(unconfirmed)) await outbox.send(work.replyId);
    return;
  }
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
  const offerLogin =
    github && registered && !recovered && native.platform === "slack"
      ? bound.offerCloudLogin
      : undefined;
  if (github && registered && recovered && !work.hasEngine()) recovered = false;
  return finishExecution({
    ...dispatch,
    nativeOccurrence: native.platform === "telegram" ? occurrence : anchor.occurrenceId,
    owner,
    recovered,
    authorized: () => authorized() === true,
    githubOrigin: github ? registered?.occurrence : undefined,
    offerLogin,
    eventName: registered?.eventName,
    input: { text: recovered ? "" : registered!.text, attachments: [] },
    unconfirmed,
    failureFallback: recovered
      ? "I couldn't confirm the outcome of your earlier request. Check what happened before deciding whether to repeat it."
      : undefined,
    reply: unconfirmed ? undefined : bound.reply,
  });
}
