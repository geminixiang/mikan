import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InstallHost, InstallReview, InstallTarget } from "../adapters/slack/types.js";
import { readSmallTextFileNoFollowIfExists } from "../file-guards.js";
import * as log from "../log.js";
import {
  exceedsInstallLimit,
  installLayout,
  npmLockAllowed,
  openInstallStage,
  readInstallInputs,
  type InstallInputs,
  type InstallManager,
} from "../office/install-stage.js";
import { createRelayLeaf } from "../sandbox/github-leaf.js";
import { installRelay } from "../sandbox/install-relay.js";
import { installCommand } from "../sandbox/installer.js";
import type { ContainerMount } from "../sandbox/types.js";
import { errorMessage } from "../unknown-values.js";
import type { InstallAdmission } from "../vault/personal-kernel.js";

type Person = InstallAdmission["person"];
interface Installer {
  attach(path: string, signal: AbortSignal, failed: () => void): Promise<void>;
  exec(argv: readonly string[], env: Record<string, string>): Promise<number>;
  remove(): Promise<void>;
}
interface DownloadRequest {
  segments: readonly string[];
  maxBytes: number;
  signal: AbortSignal;
  write(chunk: Uint8Array, signal: AbortSignal): Promise<void>;
}
interface PrivateInstallDeps {
  workspaceRoot(): string;
  office(channel: string): { key: string; dir: string } | undefined;
  cloudAccount(
    person: Person,
    office: string,
  ): Pick<InstallReview, "account" | "generation" | "label"> | undefined;
  downloadCloud(holder: object, request: DownloadRequest): Promise<void>;
  installer(options: {
    mounts: ContainerMount[];
    workdir: string;
    host: string;
    lifetimeSeconds: number;
    computer: string;
  }): Promise<Installer>;
  freeBytes(path: string): number;
  available(): boolean;
}
const defaults = {
  artifactBytes: 64 * 1024 * 1024,
  relayBytes: 512 * 1024 * 1024,
  candidate: { bytes: 2 * 1024 ** 3, entries: 500_000 },
  reserveBytes: 1024 ** 3,
  deadlineMs: 15 * 60_000,
  watchMs: 5_000,
};
type Limits = typeof defaults;
type Reviewed = InstallReview & { inputs: InstallInputs };
type Failure = keyof typeof failures;
const failures = {
  busy: "another install is already running in this conversation",
  start: "the installer could not start",
  command: "the package manager reported an error",
  download: "a private download was refused",
  deadline: "the install ran past its time limit",
  size: "the dependencies exceed the size limit",
  space: "the workspace is low on disk space",
  "inputs-changed": "the manifest or lock changed during the install",
  "project-moved": "the directory was moved or replaced",
};
const refusals = {
  source:
    "source must be the exact HTTPS root of one Artifact Registry repository for this package manager, such as https://us-central1-npm.pkg.dev/project/repository.",
  unavailable: "Private installs are unavailable in this conversation.",
  account:
    "No confirmed Google Cloud account in this DM. Ask the owner to run /pi-login google_cloud and confirm the account.",
  inputs:
    "The directory must contain regular manifest and lock files (package.json and package-lock.json, or pyproject.toml and uv.lock) and no symbolic links.",
  lock: "package-lock.json may only resolve packages from the approved repository or https://registry.npmjs.org, each with an integrity hash; git, file, link and workspace entries are not supported.",
};
const grants = new WeakMap<object, InstallAdmission>();
export function installAdmission(holder: object) {
  return grants.get(holder);
}
export function parseInstallSource(text: string, manager: InstallManager) {
  const url = URL.parse(text);
  if (
    !url ||
    url.href !== text ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash ||
    !url.hostname.endsWith(manager === "npm" ? "-npm.pkg.dev" : "-python.pkg.dev")
  )
    return;
  const [root, project, repository, ...rest] = url.pathname.split("/");
  return root === "" && project && repository && !rest.length ? url : undefined;
}
function review(deps: PrivateInstallDeps, target: InstallTarget): Reviewed | string {
  const { manager, directory, channel } = target;
  const source = parseInstallSource(target.source, manager);
  if (!source) return refusals.source;
  const office = deps.office(channel);
  if (!office || !deps.available()) return refusals.unavailable;
  const person = { platform: "slack", installation: target.installation, user: target.owner };
  const account = deps.cloudAccount(person, channel);
  if (!account) return refusals.account;
  const inputs = readInstallInputs(office.dir, directory, manager);
  if (inputs === "target-exists")
    return `${installLayout[manager].output} already exists there. Only a first install into a missing directory is supported.`;
  if (typeof inputs === "string") return refusals.inputs;
  if (manager === "npm" && !npmLockAllowed(inputs.lock, source.href)) return refusals.lock;
  const { label, generation } = account;
  const { digest, manifestDigest } = inputs;
  return { account: account.account, generation, label, digest, manifestDigest, inputs };
}
interface Session {
  target: InstallTarget;
  approved: Reviewed;
  office: { key: string; dir: string };
  stop: AbortController;
  signal: AbortSignal;
  refused: { downloads: number };
}
function admit(session: Session, source: URL) {
  const { target, approved, signal } = session;
  const [, project, repository] = source.pathname.split("/");
  const closers = new Set<() => Promise<void>>();
  const holder = Object.freeze({});
  grants.set(holder, {
    person: { platform: "slack", installation: target.installation, user: target.owner },
    office: target.channel,
    account: approved.account,
    generation: approved.generation,
    allows: (segments) =>
      segments[0] === source.hostname && segments[1] === project && segments[2] === repository,
    current: () => !signal.aborted,
    onClose(close) {
      closers.add(close);
      return () => closers.delete(close);
    },
  });
  return {
    holder,
    repository: [project ?? "", repository ?? ""] as const,
    async close() {
      grants.delete(holder);
      await Promise.allSettled([...closers].map((close) => close()));
    },
  };
}
function watchLimits(session: Session, paths: string[], deps: PrivateInstallDeps, limits: Limits) {
  let measuring = false;
  const timer = setInterval(() => {
    if (measuring || session.signal.aborted) return;
    measuring = true;
    void exceedsAny(paths, limits)
      .then((exceeded) => {
        if (exceeded) session.stop.abort("size");
        else if (deps.freeBytes(paths[0]!) < limits.reserveBytes) session.stop.abort("space");
      })
      .catch(() => session.stop.abort("size"))
      .finally(() => (measuring = false));
  }, limits.watchMs);
  timer.unref();
  return () => clearInterval(timer);
}
async function exceedsAny(paths: string[], limits: Limits) {
  for (const path of paths) if (await exceedsInstallLimit(path, limits.candidate)) return true;
  return false;
}
function abortReason(signal: AbortSignal): Failure | "shutdown" {
  const { reason } = signal;
  if (reason === "shutdown") return reason;
  return reason === "size" || reason === "space" || reason === "start" ? reason : "deadline";
}
type Stage = ReturnType<typeof openInstallStage>;
function quietly(warning: string, cleanup: () => void) {
  try {
    cleanup();
  } catch (error) {
    log.logWarning(warning, errorMessage(error));
  }
}
interface RelayPlan {
  session: Session;
  grant: ReturnType<typeof admit>;
  host: string;
  scratch: string;
  limits: Limits;
  download(request: DownloadRequest): Promise<void>;
}
function relayServer({ session, grant, host, scratch, limits, download }: RelayPlan) {
  const leaf = createRelayLeaf(host);
  writeFileSync(join(scratch, "relay.crt"), leaf.cert);
  let spent = 0;
  return createServer(
    installRelay({
      host,
      repository: grant.repository,
      leaf,
      signal: session.signal,
      spend: (bytes) => (spent += bytes) <= limits.relayBytes,
      download: async (segments, write, lifetime) => {
        try {
          await download({ segments, maxBytes: limits.artifactBytes, signal: lifetime, write });
        } catch (error) {
          if (!lifetime.aborted) session.refused.downloads++;
          throw error;
        }
      },
    }),
  );
}
async function execute(session: Session, stage: Stage, deps: PrivateInstallDeps, limits: Limits) {
  const { target, signal, stop } = session;
  const source = parseInstallSource(target.source, target.manager);
  if (!source) return "start";
  const grant = admit(session, source);
  let socketDir: string | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let installer: Installer | undefined;
  let finished = false;
  const kill = () => void installer?.remove().catch(() => undefined);
  signal.addEventListener("abort", kill, { once: true });
  const unwatch = watchLimits(session, [stage.candidate, stage.scratch], deps, limits);
  try {
    socketDir = mkdtempSync(join(tmpdir(), "mgi-"));
    const path = join(socketDir, "relay");
    const download = (request: DownloadRequest) => deps.downloadCloud(grant.holder, request);
    const { scratch } = stage;
    server = relayServer({ session, grant, host: source.hostname, scratch, limits, download });
    server.listen(path);
    await once(server, "listening", { signal });
    installer = await deps.installer({
      mounts: stage.mounts,
      workdir: stage.workdir,
      host: source.hostname,
      lifetimeSeconds: Math.ceil(limits.deadlineMs / 1000) + 60,
      computer: session.office.key,
    });
    if (signal.aborted) return abortReason(signal);
    await installer.attach(path, signal, () => {
      if (!finished) stop.abort("start");
    });
    const command = installCommand(target.manager);
    const exit = await installer.exec(command.argv, command.env);
    finished = true;
    return signal.aborted ? abortReason(signal) : exit;
  } catch (error) {
    log.logWarning("Private install could not run", errorMessage(error));
    return signal.aborted ? abortReason(signal) : "start";
  } finally {
    unwatch();
    signal.removeEventListener("abort", kill);
    await installer?.remove().catch(() => undefined);
    server?.close();
    await grant.close();
    const sockets = socketDir;
    if (sockets)
      quietly("Install relay socket could not be removed", () =>
        rmSync(sockets, { recursive: true, force: true }),
      );
  }
}
function commandFailure(session: Session, stage: Stage, exit: number) {
  quietly("Install log could not be read", () => {
    const tail = readSmallTextFileNoFollowIfExists(join(stage.scratch, "install.log"), 1024 * 1024);
    log.logWarning(`Private install exited ${exit}`, tail?.text.slice(-2000) ?? "");
  });
  return session.refused.downloads ? "download" : "command";
}
async function install(session: Session, deps: PrivateInstallDeps, limits: Limits) {
  const { target, approved, office } = session;
  let stage: Stage | undefined;
  try {
    const root = deps.workspaceRoot();
    if (deps.freeBytes(root) < limits.reserveBytes) return "space";
    const { manager, directory } = target;
    const { inputs } = approved;
    stage = openInstallStage({ root, office: office.key, directory, manager, inputs });
    const exit = await execute(session, stage, deps, limits);
    if (typeof exit === "string") return exit;
    if (exit !== 0) return commandFailure(session, stage, exit);
    if (await exceedsAny([stage.candidate], limits)) return "size";
    if (deps.freeBytes(root) < limits.reserveBytes) return "space";
    return stage.publish(office.dir);
  } catch (error) {
    log.logWarning("Private install failed", errorMessage(error));
    return "start";
  } finally {
    const staged = stage;
    if (staged) quietly("Install stage could not be removed", () => staged.discard());
  }
}
function resultText(target: InstallTarget, outcome: Awaited<ReturnType<typeof install>> | "busy") {
  const { manager, directory } = target;
  if (outcome === "published")
    return `Installed the locked dependencies in ${directory} with ${manager === "npm" ? "npm ci" : "uv sync"}. Install scripts were not run.`;
  if (outcome === "shutdown") return;
  const reason =
    outcome === "target-exists"
      ? `${installLayout[manager].output} appeared during the install`
      : failures[outcome];
  return `Nothing was installed in ${directory}: ${reason}. I did not retry.`;
}
export function privateInstalls(deps: PrivateInstallDeps, overrides: Partial<Limits> = {}) {
  const limits = { ...defaults, ...overrides };
  const running = new Map<string, { stop: AbortController; done: Promise<void> }>();
  const host: InstallHost<Reviewed> = {
    available: () => deps.available(),
    review: (target) => review(deps, target),
    dispatch(target, approved, report) {
      const tell = async (outcome: Parameters<typeof resultText>[1]) => {
        try {
          const text = resultText(target, outcome);
          if (text) await report(text);
        } catch (error) {
          log.logWarning("Private install result was not delivered", errorMessage(error));
        }
      };
      let office: ReturnType<PrivateInstallDeps["office"]>;
      try {
        office = deps.office(target.channel);
      } catch {
        office = undefined;
      }
      if (!office || running.has(office.key)) {
        void tell(office ? "busy" : "start");
        return;
      }
      const { key } = office;
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(limits.deadlineMs)]);
      const session = { target, approved, office, stop, signal, refused: { downloads: 0 } };
      const done = install(session, deps, limits)
        .catch(() => "start" as const)
        .then((outcome) => {
          running.delete(key);
          return tell(outcome);
        });
      running.set(key, { stop, done });
    },
  };
  return {
    ...host,
    async close() {
      const active = [...running.values()];
      for (const { stop } of active) stop.abort("shutdown");
      await Promise.allSettled(active.map(({ done }) => done));
    },
  };
}
