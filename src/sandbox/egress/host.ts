import { execFile, spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isRecord } from "../../unknown-values.js";
import { PUSH_SPOOL_BYTES, type Decision, type HostMessage } from "./proxy.js";
import type {
  ContainerFacts,
  EgressHost,
  EgressHostOptions,
  GitHubResponse,
  GuestProfile,
  LaunchSpec,
  MatchedFacts,
  MatchedGitHubRequest,
  SidecarLaunch,
  SidecarProcess,
  WorkChannel,
  WorkEgress,
  WorkEgressBinding,
  WorkRoute,
  WorkStatus,
} from "./types.js";

const execFileAsync = promisify(execFile);

export const EGRESS_PLACEHOLDER = "mikan-egress-placeholder";
const GUEST_ROOT = "/run/mikan-egress";
const UID_MIN = 100_000;
const UID_MAX = 1_000_000_000;
const SPOOL_TMPFS_BYTES = PUSH_SPOOL_BYTES + 1024 * 1024;

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export function containerFactsOf(id: string, hostConfig: unknown): ContainerFacts {
  const config = isRecord(hostConfig) ? hostConfig : {};
  const text = (name: string) => (typeof config[name] === "string" ? String(config[name]) : "");
  return {
    id,
    capDrop: strings(config.CapDrop),
    capAdd: strings(config.CapAdd),
    securityOpt: strings(config.SecurityOpt),
    privileged: config.Privileged === true,
    networkMode: text("NetworkMode"),
    pidMode: text("PidMode"),
    usernsMode: text("UsernsMode"),
  };
}

export function scopeEnforcementGap(facts: ContainerFacts): string | undefined {
  if (facts.privileged) return "the sandbox is privileged";
  if (!facts.capDrop.some((cap) => cap.toUpperCase() === "ALL")) {
    return "the sandbox keeps Linux capabilities";
  }
  if (facts.capAdd.length > 0) return "the sandbox adds Linux capabilities";
  if (!facts.securityOpt.some((option) => /^no-new-privileges(?::true|=true)?$/.test(option))) {
    return "the sandbox allows privilege escalation";
  }
  const network = facts.networkMode;
  if (network === "host" || network === "none" || network.startsWith("container:")) {
    return "the sandbox has no private network namespace";
  }
  if (facts.pidMode === "host") return "the sandbox shares the host process namespace";
  if (facts.usernsMode === "host") return "the sandbox shares the host user namespace";
  return undefined;
}

async function inspectWithEngine(engine: string, container: string): Promise<ContainerFacts> {
  const { stdout } = await execFileAsync(engine, [
    "inspect",
    "--type",
    "container",
    "--format",
    "{{json .Id}} {{json .HostConfig}}",
    container,
  ]);
  const space = stdout.indexOf(" ");
  const id: unknown = JSON.parse(stdout.slice(0, space));
  const hostConfig: unknown = JSON.parse(stdout.slice(space + 1));
  if (typeof id !== "string" || id === "") throw new Error(`container ${container} has no ID`);
  return containerFactsOf(id, hostConfig);
}

export function processUidsOf(topOutput: string): number[] {
  const uids = topOutput
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => Number(line.split(/\s+/)[0]));
  if (uids.some((uid) => !Number.isInteger(uid))) {
    throw new Error("process list has an unreadable uid");
  }
  return uids;
}

async function processUidsWithEngine(engine: string, container: string): Promise<number[]> {
  const { stdout } = await execFileAsync(engine, ["top", container, "-eo", "uid,pid"]);
  return processUidsOf(stdout);
}

function sidecarSource(): { source: string; inputType: string } {
  const compiled = fileURLToPath(new URL("./proxy.js", import.meta.url));
  const typed = fileURLToPath(new URL("./proxy.ts", import.meta.url));
  const path = existsSync(compiled) ? compiled : typed;
  return {
    source: `${readFileSync(path, "utf8")}\nawait runSidecar();\n`,
    inputType: path === compiled ? "module" : "module-typescript",
  };
}

const GENERATION_LABEL = "mikan.egress-generation";
const INSTANCE_LABEL = "mikan.egress-instance";

export function sidecarRunArgs(image: string, launch: SidecarLaunch): string[] {
  const { source, inputType } = sidecarSource();
  return [
    "run",
    "--rm",
    "-i",
    "--network",
    `container:${launch.containerId}`,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--read-only",
    "--tmpfs",
    `/spool:rw,noexec,nosuid,nodev,size=${SPOOL_TMPFS_BYTES},uid=65534,gid=65534,mode=0700`,
    "--user",
    "65534:65534",
    "--pids-limit",
    "64",
    "--env",
    "NODE_OPTIONS=",
    "--label",
    "mikan.managed=true",
    "--label",
    `${INSTANCE_LABEL}=${launch.containerId}`,
    "--label",
    `${GENERATION_LABEL}=${launch.generation}`,
    "--entrypoint",
    "node",
    image,
    "--disable-sigusr1",
    `--input-type=${inputType}`,
    "-e",
    source,
  ];
}

function launchWithEngine(engine: string, image: string, diagnostics: (code: string) => void) {
  return async (launch: SidecarLaunch): Promise<SidecarProcess> => {
    const child = spawn(engine, sidecarRunArgs(image, launch), {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const exited = new Promise<void>((resolve) => {
      child.once("error", () => {
        diagnostics("sidecar-start-failed");
        resolve();
      });
      child.once("exit", () => resolve());
    });
    child.stdin.on("error", () => undefined);
    child.stderr.resume();
    return {
      input: child.stdin,
      output: child.stdout,
      exited,
      stop: () => {
        child.stdin.end();
        child.kill();
      },
    };
  };
}

async function engineOutput(engine: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(engine, args);
  return stdout;
}

export function githubCliProfile(spec: LaunchSpec, ghPath: string): GuestProfile {
  const directory = `${GUEST_ROOT}/${spec.runAsUid}`;
  const proxy = `http://127.0.0.1:${spec.loopbackProxyPort}`;
  const caPath = `${directory}/ca.pem`;
  const proxyEnv = [
    `HTTPS_PROXY=${proxy}`,
    `https_proxy=${proxy}`,
    "HTTP_PROXY=",
    "http_proxy=",
    "NO_PROXY=",
    "no_proxy=",
    `SSL_CERT_FILE=${caPath}`,
    "SSL_CERT_DIR=/nonexistent",
  ].join(" ");
  return {
    pathPrepend: `${directory}/bin`,
    files: [
      { path: caPath, content: spec.caCertificatePem, mode: 0o444 },
      {
        path: `${directory}/bin/gh`,
        content: `#!/bin/sh\n${proxyEnv} exec ${ghPath} "$@"\n`,
        mode: 0o555,
      },
    ],
    env: {
      GH_TOKEN: EGRESS_PLACEHOLDER,
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "http.https://github.com/.proxy",
      GIT_CONFIG_VALUE_0: proxy,
      GIT_CONFIG_KEY_1: "http.https://github.com/.sslCAInfo",
      GIT_CONFIG_VALUE_1: caPath,
      GIT_CONFIG_KEY_2: "credential.https://github.com.helper",
      GIT_CONFIG_VALUE_2: "",
    },
  };
}

function sidecarMessage(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function factsOf(value: unknown): MatchedFacts | undefined {
  if (!isRecord(value)) return undefined;
  const { kind, effectClass, origin, method, target, resource, profile, bodyDigest, bodySize } =
    value;
  if (kind !== "git" && kind !== "rest") return undefined;
  if (effectClass !== "read" && effectClass !== "mutation") return undefined;
  if (origin !== "github.com" && origin !== "api.github.com") return undefined;
  if (
    profile !== "json" &&
    profile !== "git-upload-advertisement" &&
    profile !== "git-receive-advertisement" &&
    profile !== "git-upload-result" &&
    profile !== "git-receive-result"
  ) {
    return undefined;
  }
  if (typeof method !== "string" || typeof target !== "string" || typeof resource !== "string") {
    return undefined;
  }
  if (typeof bodyDigest !== "string" || typeof bodySize !== "number") return undefined;
  return { kind, effectClass, origin, method, target, resource, profile, bodyDigest, bodySize };
}

function outcomeOf(value: unknown): GitHubResponse["outcome"] {
  return value === "acknowledged" || value === "refused" ? value : "unknown";
}

const DIAGNOSTIC_CODE = /^[a-z][a-z-]{0,40}$/;

interface Channel<Effect> {
  container: string;
  workStatus: WorkStatus;
  binding: WorkEgressBinding<Effect> | undefined;
  route: Promise<Route<Effect>> | undefined;
  closed: boolean;
}

interface Route<Effect> {
  routeId: string;
  uid: number;
  port: number;
  sidecar: Sidecar<Effect>;
  channel: Channel<Effect>;
  closed: boolean;
}

interface Pending<Effect> {
  id: number;
  route: Route<Effect>;
  facts: MatchedFacts;
  state: "pending" | "dispatched" | "finished";
}

interface Sidecar<Effect> {
  containerId: string;
  generation: string;
  child: SidecarProcess;
  ca: string;
  routes: Map<string, Route<Effect>>;
  results: Map<number, (response: GitHubResponse) => void>;
  opened: Map<number, (port: number) => void>;
  nextId: number;
  closed: boolean;
}

interface HostState<Effect> {
  options: EgressHostOptions;
  inspect: (container: string) => Promise<ContainerFacts>;
  processUids: (container: string) => Promise<number[]>;
  candidateUid: () => number;
  launch: (launch: SidecarLaunch) => Promise<SidecarProcess>;
  diagnostics: (code: string) => void;
  engineCommand: (args: string[]) => Promise<string>;
  live: Set<Sidecar<Effect>>;
  issuedUids: Set<number>;
  routes: WeakMap<WorkRoute, Route<Effect>>;
  requests: WeakMap<MatchedGitHubRequest, Pending<Effect>>;
}

function send<Effect>(sidecar: Sidecar<Effect>, message: HostMessage): void {
  if (!sidecar.closed) sidecar.child.input.write(`${JSON.stringify(message)}\n`);
}

function decide<Effect>(sidecar: Sidecar<Effect>, id: number, decision: Decision): void {
  send(sidecar, { type: "decide", id, decision });
}

function routeIsLive<Effect>(route: Route<Effect>): boolean {
  return (
    !route.closed &&
    !route.channel.closed &&
    !route.sidecar.closed &&
    route.sidecar.routes.get(route.routeId) === route &&
    route.channel.workStatus() === "active"
  );
}

function retire<Effect>(sidecar: Sidecar<Effect>): void {
  sidecar.closed = true;
  for (const route of sidecar.routes.values()) route.closed = true;
  sidecar.routes.clear();
  for (const resolve of sidecar.results.values()) resolve({ status: 0, outcome: "unknown" });
  sidecar.results.clear();
}

async function submitted<Effect>(
  state: HostState<Effect>,
  sidecar: Sidecar<Effect>,
  message: Record<string, unknown>,
): Promise<void> {
  const body = isRecord(message.request) ? message.request : {};
  const { id, routeId, uid } = body;
  const facts = factsOf(body.facts);
  if (typeof id !== "number") return;
  const route = typeof routeId === "string" ? sidecar.routes.get(routeId) : undefined;
  const binding = route?.channel.binding;
  if (!facts || !route || !binding || route.uid !== uid || !routeIsLive(route)) {
    decide(sidecar, id, { allow: false, status: 403, message: "this process has no live route" });
    return;
  }
  const pending: Pending<Effect> = { id, route, facts, state: "pending" };
  const request: MatchedGitHubRequest = Object.freeze(Object.create(null));
  state.requests.set(request, pending);
  try {
    if (facts.effectClass === "mutation") {
      const receipt = await binding.authorizeMutation(request);
      await receipt.dispatchOnce();
    } else {
      await forward(state, route.channel, request, binding.issueReadEffect(request));
    }
  } catch {
    state.diagnostics("dispatch-refused");
  } finally {
    if (pending.state === "pending") {
      decide(sidecar, id, { allow: false, status: 403, message: "this request is not authorized" });
    }
    pending.state = "finished";
  }
}

function receive<Effect>(
  state: HostState<Effect>,
  sidecar: Sidecar<Effect>,
  message: Record<string, unknown>,
): void {
  const { type } = message;
  if (type === "request") {
    void submitted(state, sidecar, message);
  } else if (type === "opened" && typeof message.id === "number") {
    const port = message.port;
    if (typeof port === "number") sidecar.opened.get(message.id)?.(port);
    sidecar.opened.delete(message.id);
  } else if (type === "result" && isRecord(message.result)) {
    const { id, status, outcome } = message.result;
    if (typeof id !== "number") return;
    sidecar.results.get(id)?.({
      status: typeof status === "number" ? status : 0,
      outcome: outcomeOf(outcome),
    });
    sidecar.results.delete(id);
  } else if (type === "diagnostic" && typeof message.code === "string") {
    state.diagnostics(DIAGNOSTIC_CODE.test(message.code) ? message.code : "sidecar-diagnostic");
  }
}

function sidecarReady(lines: Interface): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    lines.once("close", () => reject(new Error("egress sidecar exited before it was ready")));
    lines.on("line", function first(line) {
      const message = sidecarMessage(line);
      if (message?.type !== "ready" || typeof message.ca !== "string") return;
      lines.off("line", first);
      resolve(message.ca);
    });
  });
}

async function startSidecar<Effect>(
  state: HostState<Effect>,
  container: string,
  containerId: string,
): Promise<Sidecar<Effect>> {
  const generation = randomBytes(16).toString("hex");
  const child = await state.launch({ container, containerId, generation });
  const lines = createInterface({ input: child.output, crlfDelay: Infinity });
  const ready = sidecarReady(lines);
  const start: HostMessage = { type: "start", upstreamCa: state.options.upstreamCa };
  child.input.write(`${JSON.stringify(start)}\n`);
  const ca = await ready.catch((error: unknown) => {
    child.stop();
    throw error;
  });
  const sidecar: Sidecar<Effect> = {
    containerId,
    generation,
    child,
    ca,
    routes: new Map(),
    results: new Map(),
    opened: new Map(),
    nextId: 1,
    closed: false,
  };
  lines.on("line", (line) => {
    const message = sidecarMessage(line);
    if (message) receive(state, sidecar, message);
  });
  state.live.add(sidecar);
  void child.exited.then(() => retire(sidecar));
  return sidecar;
}

async function removeSidecars<Effect>(state: HostState<Effect>, filter: string): Promise<void> {
  const ids = (await state.engineCommand(["ps", "-aq", "--filter", `label=${filter}`]))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (ids.length > 0) await state.engineCommand(["rm", "-f", ...ids]);
}

async function teardown<Effect>(state: HostState<Effect>, sidecar: Sidecar<Effect>): Promise<void> {
  retire(sidecar);
  sidecar.child.stop();
  await sidecar.child.exited;
  state.live.delete(sidecar);
  await removeSidecars(state, `${GENERATION_LABEL}=${sidecar.generation}`).catch(() =>
    state.diagnostics("sidecar-remove-failed"),
  );
}

const UID_ATTEMPTS = 64;

async function allocateUid<Effect>(state: HostState<Effect>, container: string): Promise<number> {
  const live = new Set(await state.processUids(container));
  for (let attempt = 0; attempt < UID_ATTEMPTS; attempt += 1) {
    const uid = state.candidateUid();
    if (!Number.isInteger(uid) || uid < UID_MIN || uid >= UID_MAX) continue;
    if (state.issuedUids.has(uid) || live.has(uid)) continue;
    state.issuedUids.add(uid);
    return uid;
  }
  throw new Error("egress refused: no unused work uid");
}

function openRoute<Effect>(
  sidecar: Sidecar<Effect>,
  routeId: string,
  uid: number,
): Promise<number> {
  const id = sidecar.nextId++;
  const port = new Promise<number>((resolve, reject) => {
    sidecar.opened.set(id, resolve);
    void sidecar.child.exited.then(() => reject(new Error("egress sidecar exited")));
  });
  send(sidecar, { type: "open", id, routeId, uid });
  return port;
}

async function attach<Effect>(
  state: HostState<Effect>,
  channel: Channel<Effect>,
): Promise<Route<Effect>> {
  if (channel.workStatus() !== "active") throw new Error("egress refused: the work has ended");
  const facts = await state.inspect(channel.container);
  const gap = scopeEnforcementGap(facts);
  if (gap) throw new Error(`egress refused: ${gap}`);
  const uid = await allocateUid(state, channel.container);
  const sidecar = await startSidecar(state, channel.container, facts.id);
  const routeId = randomBytes(12).toString("hex");
  const port = await openRoute(sidecar, routeId, uid).catch(async (error: unknown) => {
    await teardown(state, sidecar);
    throw error;
  });
  const route: Route<Effect> = { routeId, uid, port, sidecar, channel, closed: false };
  sidecar.routes.set(routeId, route);
  if (channel.closed) await closeRoute(state, route);
  return route;
}

async function closeRoute<Effect>(state: HostState<Effect>, route: Route<Effect>): Promise<void> {
  route.closed = true;
  send(route.sidecar, { type: "close", routeId: route.routeId });
  await teardown(state, route.sidecar);
}

function workEgress<Effect>(state: HostState<Effect>, channel: Channel<Effect>): WorkEgress {
  return Object.freeze({
    attach: async (): Promise<WorkRoute> => {
      if (channel.closed) throw new Error("egress refused: this work egress is closed");
      channel.route ??= attach(state, channel);
      const route = await channel.route;
      const instance = await state.inspect(channel.container).catch(() => undefined);
      if (instance?.id !== route.sidecar.containerId) await closeRoute(state, route);
      if (channel.closed || route.closed || !routeIsLive(route)) {
        throw new Error("egress refused: this work egress is closed");
      }
      const handle: WorkRoute = Object.freeze(Object.create(null));
      state.routes.set(handle, route);
      return handle;
    },
    close: async (): Promise<void> => {
      channel.closed = true;
      const route = await channel.route?.catch(() => undefined);
      if (route) await closeRoute(state, route);
    },
  });
}

function pendingFor<Effect>(
  state: HostState<Effect>,
  channel: Channel<Effect>,
  request: MatchedGitHubRequest,
): Pending<Effect> {
  const pending = state.requests.get(request);
  if (!pending) throw new Error("not a matched GitHub request");
  if (pending.route.channel !== channel) throw new Error("this request belongs to another work");
  return pending;
}

async function forward<Effect>(
  state: HostState<Effect>,
  channel: Channel<Effect>,
  request: MatchedGitHubRequest,
  effect: Effect,
): Promise<GitHubResponse> {
  const pending = pendingFor(state, channel, request);
  const binding = channel.binding;
  if (pending.state !== "pending") throw new Error("this request was already dispatched");
  if (!binding || !routeIsLive(pending.route))
    throw new Error("the route for this request is closed");
  return binding.dispatch(request, effect);
}

async function transport<Effect>(
  state: HostState<Effect>,
  channel: Channel<Effect>,
  request: MatchedGitHubRequest,
  authorization: string,
): Promise<GitHubResponse> {
  const pending = pendingFor(state, channel, request);
  const { route } = pending;
  if (pending.state !== "pending") throw new Error("this request was already dispatched");
  if (!routeIsLive(route)) throw new Error("the route for this request is closed");
  pending.state = "dispatched";
  const response = new Promise<GitHubResponse>((resolve) => {
    route.sidecar.results.set(pending.id, resolve);
  });
  decide(route.sidecar, pending.id, { allow: true, authorization });
  return await response;
}

function workChannel<Effect>(
  state: HostState<Effect>,
  container: string,
  workStatus: WorkStatus,
): WorkChannel<Effect> {
  const channel: Channel<Effect> = {
    container,
    workStatus,
    binding: undefined,
    route: undefined,
    closed: false,
  };
  return Object.freeze({
    describe: (request: MatchedGitHubRequest) =>
      Object.freeze({ ...pendingFor(state, channel, request).facts }),
    forwarder: Object.freeze({
      forward: (request: MatchedGitHubRequest, effect: Effect) =>
        forward(state, channel, request, effect),
    }),
    transport: (request: MatchedGitHubRequest, authorization: string) =>
      transport(state, channel, request, authorization),
    open: (binding: WorkEgressBinding<Effect>): WorkEgress => {
      if (channel.binding) throw new Error("this work egress is already open");
      channel.binding = binding;
      return workEgress(state, channel);
    },
  });
}

async function stopHost<Effect>(state: HostState<Effect>): Promise<void> {
  await Promise.all([...state.live].map((sidecar) => teardown(state, sidecar)));
}

export function createEgressHost<Effect>(options: EgressHostOptions): EgressHost<Effect> {
  const diagnostics = options.diagnostics ?? (() => undefined);
  const state: HostState<Effect> = {
    options,
    diagnostics,
    inspect:
      options.inspectContainer ??
      ((container: string) => inspectWithEngine(options.engine, container)),
    processUids:
      options.processUids ??
      ((container: string) => processUidsWithEngine(options.engine, container)),
    candidateUid: options.candidateUid ?? (() => randomInt(UID_MIN, UID_MAX)),
    launch: options.launchSidecar ?? launchWithEngine(options.engine, options.image, diagnostics),
    engineCommand: options.engineCommand ?? ((args) => engineOutput(options.engine, args)),
    live: new Set(),
    issuedUids: new Set(),
    routes: new WeakMap(),
    requests: new WeakMap(),
  };
  return Object.freeze({
    workChannel: (container: string, workStatus: WorkStatus) =>
      workChannel(state, container, workStatus),
    launchSpec: (handle: WorkRoute): LaunchSpec => {
      const route = state.routes.get(handle);
      if (!route || !routeIsLive(route)) throw new Error("egress route is not live");
      return Object.freeze({
        runAsUid: route.uid,
        loopbackProxyPort: route.port,
        caCertificatePem: route.sidecar.ca,
        profile: "github-cli-v1",
      });
    },
    recover: () => removeSidecars(state, GENERATION_LABEL),
    stop: () => stopHost(state),
  });
}
