import { execFile, spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { errorMessage, isRecord } from "../../unknown-values.js";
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
  WorkEgress,
  WorkEgressBinding,
  WorkRoute,
} from "./types.js";

const execFileAsync = promisify(execFile);

export const EGRESS_PLACEHOLDER = "mikan-egress-placeholder";
const GUEST_ROOT = "/run/mikan-egress";
const UID_MIN = 100_000;
const UID_MAX = 1_000_000_000;
const SIDECAR_USER = "65534:65534";
const SPOOL_TMPFS_BYTES = PUSH_SPOOL_BYTES + 1024 * 1024;

interface Route<Effect> {
  routeId: string;
  uid: number;
  port: number;
  sidecar: Sidecar<Effect>;
  binding: WorkEgressBinding<Effect>;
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
  launch: (launch: SidecarLaunch) => Promise<SidecarProcess>;
  diagnostics: (message: string) => void;
  sidecars: Map<string, Promise<Sidecar<Effect>>>;
  issuedUids: Set<number>;
  routes: WeakMap<WorkRoute, Route<Effect>>;
  requests: WeakMap<MatchedGitHubRequest, Pending<Effect>>;
}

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

export function sidecarName(container: string): string {
  return `${container}-egress`;
}

function sidecarRunArgs(image: string, launch: SidecarLaunch): string[] {
  const { source, inputType } = sidecarSource();
  return [
    "run",
    "--rm",
    "-i",
    "--name",
    sidecarName(launch.container),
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
    SIDECAR_USER,
    "--pids-limit",
    "64",
    "--label",
    "mikan.managed=true",
    "--label",
    `mikan.egress-for=${launch.container}`,
    "--entrypoint",
    "node",
    image,
    `--input-type=${inputType}`,
    "-e",
    source,
  ];
}

function launchWithEngine(engine: string, image: string, diagnostics: (message: string) => void) {
  return async (launch: SidecarLaunch): Promise<SidecarProcess> => {
    await execFileAsync(engine, ["rm", "-f", sidecarName(launch.container)]).catch(() => undefined);
    const child = spawn(engine, sidecarRunArgs(image, launch), {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const exited = new Promise<void>((resolve) => {
      child.once("error", (error) => {
        diagnostics(`egress sidecar for ${launch.container} failed to start: ${error.message}`);
        resolve();
      });
      child.once("exit", () => resolve());
    });
    child.stdin.on("error", () => undefined);
    createInterface({ input: child.stderr }).on("line", (line) =>
      diagnostics(`egress sidecar ${launch.container}: ${line}`),
    );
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
  const { kind, effectClass, origin, method, target, bodyDigest, bodySize } = value;
  if (kind !== "git" && kind !== "rest" && kind !== "graphql") return undefined;
  if (effectClass !== "read" && effectClass !== "mutation") return undefined;
  if (origin !== "github.com" && origin !== "api.github.com") return undefined;
  if (typeof method !== "string" || typeof target !== "string") return undefined;
  if (typeof bodyDigest !== "string" || typeof bodySize !== "number") return undefined;
  return { kind, effectClass, origin, method, target, bodyDigest, bodySize };
}

function outcomeOf(value: unknown): GitHubResponse["outcome"] {
  return value === "acknowledged" || value === "refused" ? value : "unknown";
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
    !route.sidecar.closed &&
    route.sidecar.routes.get(route.routeId) === route &&
    route.binding.workStatus() === "active"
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
  if (!facts || !route || route.uid !== uid || !routeIsLive(route)) {
    decide(sidecar, id, { allow: false, status: 403, message: "this process has no live route" });
    return;
  }
  const pending: Pending<Effect> = { id, route, facts, state: "pending" };
  const request: MatchedGitHubRequest = Object.freeze(Object.create(null));
  state.requests.set(request, pending);
  try {
    if (facts.effectClass === "mutation") {
      const receipt = await route.binding.authorizeMutation(request);
      await receipt.dispatchOnce();
    } else {
      await forward(state, request, route.binding.issueReadEffect(request));
    }
  } catch (error) {
    state.diagnostics(`egress request was not dispatched: ${errorMessage(error)}`);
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
  }
}

function sidecarReady(container: string, lines: Interface): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    lines.once("close", () =>
      reject(new Error(`egress sidecar for ${container} exited before it was ready`)),
    );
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
  const child = await state.launch({ container, containerId });
  const lines = createInterface({ input: child.output, crlfDelay: Infinity });
  const ready = sidecarReady(container, lines);
  const start: HostMessage = { type: "start", upstreamCa: state.options.upstreamCa };
  child.input.write(`${JSON.stringify(start)}\n`);
  const ca = await ready.catch((error: unknown) => {
    child.stop();
    throw error;
  });
  const sidecar: Sidecar<Effect> = {
    containerId,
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
  void child.exited.then(() => retire(sidecar));
  return sidecar;
}

async function sidecarFor<Effect>(
  state: HostState<Effect>,
  container: string,
  containerId: string,
): Promise<Sidecar<Effect>> {
  const existing = state.sidecars.get(container);
  if (existing) {
    const sidecar = await existing.catch(() => undefined);
    if (sidecar && !sidecar.closed && sidecar.containerId === containerId) return sidecar;
    if (sidecar) {
      retire(sidecar);
      sidecar.child.stop();
    }
    if (state.sidecars.get(container) === existing) state.sidecars.delete(container);
  }
  const started = startSidecar(state, container, containerId);
  state.sidecars.set(container, started);
  started.catch(() => {
    if (state.sidecars.get(container) === started) state.sidecars.delete(container);
  });
  return started;
}

async function allocateUid<Effect>(state: HostState<Effect>, container: string): Promise<number> {
  const live = new Set(await state.processUids(container));
  for (;;) {
    const uid = randomInt(UID_MIN, UID_MAX);
    if (state.issuedUids.has(uid) || live.has(uid)) continue;
    state.issuedUids.add(uid);
    return uid;
  }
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
  binding: WorkEgressBinding<Effect>,
): Promise<Route<Effect>> {
  if (binding.workStatus() !== "active") throw new Error("egress refused: the work has ended");
  const facts = await state.inspect(binding.container);
  const gap = scopeEnforcementGap(facts);
  if (gap) throw new Error(`egress refused for ${binding.container}: ${gap}`);
  const uid = await allocateUid(state, binding.container);
  const sidecar = await sidecarFor(state, binding.container, facts.id);
  const routeId = randomBytes(12).toString("hex");
  const port = await openRoute(sidecar, routeId, uid);
  const route: Route<Effect> = { routeId, uid, port, sidecar, binding, closed: false };
  sidecar.routes.set(routeId, route);
  return route;
}

function closeRoute<Effect>(route: Route<Effect>): void {
  if (route.closed) return;
  route.closed = true;
  if (route.sidecar.routes.get(route.routeId) === route) route.sidecar.routes.delete(route.routeId);
  send(route.sidecar, { type: "close", routeId: route.routeId });
}

function workEgress<Effect>(
  state: HostState<Effect>,
  binding: WorkEgressBinding<Effect>,
): WorkEgress {
  let attached: Promise<Route<Effect>> | undefined;
  let closed = false;
  return Object.freeze({
    attach: async (): Promise<WorkRoute> => {
      if (closed) throw new Error("egress refused: this work egress is closed");
      attached ??= attach(state, binding);
      const route = await attached;
      if (closed || route.closed) throw new Error("egress refused: this work egress is closed");
      const handle: WorkRoute = Object.freeze(Object.create(null));
      state.routes.set(handle, route);
      return handle;
    },
    close: async (): Promise<void> => {
      closed = true;
      const route = await attached?.catch(() => undefined);
      if (route) closeRoute(route);
    },
  });
}

function pendingFor<Effect>(
  state: HostState<Effect>,
  request: MatchedGitHubRequest,
): Pending<Effect> {
  const pending = state.requests.get(request);
  if (!pending) throw new Error("not a matched GitHub request");
  return pending;
}

async function forward<Effect>(
  state: HostState<Effect>,
  request: MatchedGitHubRequest,
  effect: Effect,
): Promise<GitHubResponse> {
  const pending = pendingFor(state, request);
  if (pending.state !== "pending") throw new Error("this request was already dispatched");
  if (!routeIsLive(pending.route)) throw new Error("the route for this request is closed");
  return pending.route.binding.dispatch(request, effect);
}

async function transport<Effect>(
  state: HostState<Effect>,
  request: MatchedGitHubRequest,
  authorization: string,
): Promise<GitHubResponse> {
  const pending = pendingFor(state, request);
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

async function stopHost<Effect>(state: HostState<Effect>): Promise<void> {
  const all = await Promise.allSettled(state.sidecars.values());
  state.sidecars.clear();
  for (const result of all) {
    if (result.status !== "fulfilled") continue;
    retire(result.value);
    result.value.child.stop();
    await result.value.child.exited;
  }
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
    launch: options.launchSidecar ?? launchWithEngine(options.engine, options.image, diagnostics),
    sidecars: new Map(),
    issuedUids: new Set(),
    routes: new WeakMap(),
    requests: new WeakMap(),
  };
  return Object.freeze({
    workEgress: (binding: WorkEgressBinding<Effect>) => workEgress(state, binding),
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
    describe: (request: MatchedGitHubRequest) =>
      Object.freeze({ ...pendingFor(state, request).facts }),
    forwarder: Object.freeze({
      forward: (request: MatchedGitHubRequest, effect: Effect) => forward(state, request, effect),
    }),
    transport: (request: MatchedGitHubRequest, authorization: string) =>
      transport(state, request, authorization),
    stop: () => stopHost(state),
  });
}
