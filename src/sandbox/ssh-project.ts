import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
  awaitWithContext,
  BACKGROUND_CONTEXT,
  withAbortSignal,
  withCancel,
} from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { packagedDaemon, RemoteExecutionEnv, sshConnection } from "@earendil-works/pi-env";
import type { RunnerExecutionContext } from "../harness/types.js";
import { logWarning } from "../log.js";
import type { PublishedAttachment } from "../office/types.js";
import { ProjectUnavailable } from "./project-error.js";
import { verifySshProject, type SshProject } from "./ssh-projects.js";

export interface ProjectAdmission {
  readonly projectRevision?: string;
  readonly office: string;
  readonly person: {
    readonly user: string;
    readonly installation: string;
    readonly platform: string;
  };
  verify(): Promise<boolean>;
  inputs(
    attachments: readonly PublishedAttachment[],
  ): readonly { readonly name: string; readonly bytes: Uint8Array }[];
}

function connect(project: SshProject, resources: AsyncDisposableStack) {
  const pin = verifySshProject(project);
  const pins = resources.use(mkdtempDisposableSync(join(project.stateDir, "mikan-pin-")));
  const knownHostsFile = join(pins.path, "known_hosts");
  writeFileSync(knownHostsFile, pin + "\n", { flag: "wx", mode: 0o600 });

  let started = false;
  const { host, port, user, identityFile, hostKeyAlias } = project.target;
  const { connection } = sshConnection({
    host,
    port,
    user,
    identityFile,
    knownHostsFile,
    hostKeyAlias,
    configFile: "/dev/null",
    identityAgent: "none",
    binary(remote) {
      if (started || remote.platform === "windows") throw new ProjectUnavailable();
      started = true;
      return packagedDaemon(remote);
    },
  });
  resources.defer(() => connection.close());
  return connection;
}

function inputDirectory(created: string, tmpdir: string) {
  const leaf = posix.basename(created);
  if (
    !posix.isAbsolute(tmpdir) ||
    created !== posix.join(tmpdir, leaf) ||
    !/^mikan-input-[a-zA-Z0-9]+$/.test(leaf)
  )
    throw new ProjectUnavailable();
  return created;
}

const ABORT_CLEANUP_GRACE_MS = 5_000;

async function removeInputs(
  env: RemoteExecutionEnv,
  dir: string,
  paths: string[],
  interrupted: boolean,
  caller?: AbortSignal,
) {
  const signal = interrupted ? AbortSignal.timeout(ABORT_CLEANUP_GRACE_MS) : caller;
  const context = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
  if (interrupted) await awaitWithContext(env.cleanup(context), context);
  for (const path of paths) {
    signal?.throwIfAborted();
    getOrThrow(
      await awaitWithContext(env.remove(path, { recursive: false, force: true }, context), context),
    );
  }
  signal?.throwIfAborted();
  const result = getOrThrow(
    await awaitWithContext(env.exec(["rmdir", dir], { cwd: "/" }, context), context),
  );
  if (result.exitCode !== 0) throw new ProjectUnavailable();
}

function owner(project: SshProject, admission: ProjectAdmission | undefined) {
  if (
    !admission ||
    admission.projectRevision !== project.id ||
    admission.office !== project.office ||
    admission.person.platform !== "slack" ||
    admission.person.installation !== project.installation ||
    admission.person.user !== project.user
  )
    throw new ProjectUnavailable();
  return admission;
}

function projectRun(
  project: SshProject,
  lookup: () => ProjectAdmission | undefined,
  signal?: AbortSignal,
) {
  const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
  let admission: ProjectAdmission | undefined;
  const resources = new AsyncDisposableStack();
  let env: RemoteExecutionEnv | undefined;
  let ready = false;
  let staged = false;
  let closing: Promise<void> | undefined;
  let dir: string | undefined;
  const paths: string[] = [];
  function current() {
    try {
      return !context.abortSignal?.aborted && owner(project, lookup()) === admission;
    } catch {
      return false;
    }
  }
  function check() {
    if (!current()) throw new ProjectUnavailable();
  }
  async function verify() {
    check();
    if (!admission || !(await admission.verify())) throw new ProjectUnavailable();
  }
  async function prepare(attachments: readonly PublishedAttachment[]) {
    signal?.throwIfAborted();
    signal?.addEventListener("abort", interrupt, { once: true });
    admission = owner(project, lookup());
    await verify();
    check();
    const inputs = admission.inputs(attachments);
    if (inputs.length !== attachments.length) throw new ProjectUnavailable();
    check();
    const connection = connect(project, resources);
    const info = await connection.info(context.abortSignal);
    check();
    if (info.separator !== "/" || !posix.isAbsolute(project.cwd)) throw new ProjectUnavailable();
    env = new RemoteExecutionEnv({ connection, id: project.id, cwd: project.cwd });
    const folder = getOrThrow(await env.fileInfo(project.cwd, context));
    if (folder.kind !== "directory") throw new ProjectUnavailable();
    await verify();
    check();
    if (inputs.length) {
      const created = getOrThrow(await env.createTempDir("mikan-input-", context));
      dir = inputDirectory(created, info.tmpdir);
      for (const [index, input] of inputs.entries()) {
        check();
        const leaf = input.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-100);
        const path = posix.join(dir, `${index}-${leaf}`);
        paths.push(path);
        getOrThrow(await env.writeFile(path, input.bytes, context));
      }
      staged = true;
      await verify();
      check();
    }
    ready = true;
    return {
      inputPaths: [...paths],
      pathContext: { runtimeWorkspaceRoot: project.cwd },
      projection: { readableConversationIds: [project.office] },
    };
  }
  async function finish(interrupted: boolean) {
    signal?.removeEventListener("abort", interrupt);
    cancel();
    if (dir && env) {
      try {
        if (interrupted && !staged) throw new ProjectUnavailable();
        await removeInputs(env, dir, paths, interrupted, signal);
      } catch {
        logWarning("SSH project input cleanup was not confirmed");
      }
    }
    try {
      await resources.disposeAsync();
    } catch {
      logWarning("SSH project disconnect was not confirmed");
    }
  }
  function interrupt() {
    closing ??= finish(true);
  }
  return {
    prepare: (attachments: readonly PublishedAttachment[]) =>
      awaitWithContext(prepare(attachments), context),
    env() {
      if (!ready) return;
      if (current()) return env;
      interrupt();
      return undefined;
    },
    close: (failed = false) => (closing ??= finish(!ready && !failed)),
    cancelled: () => signal?.aborted || context.abortSignal?.aborted,
  };
}

export function sshProject(
  project: SshProject,
  admit: (handle: object) => ProjectAdmission | undefined,
): RunnerExecutionContext {
  let active: ReturnType<typeof projectRun> | undefined;
  async function release(run: ReturnType<typeof projectRun>, failed = false) {
    await run.close(failed);
    if (active === run) active = undefined;
  }
  return {
    projectOnly: true,
    env: () => active?.env(),
    async resolveForRun(handle, signal, attachments = []) {
      if (active || !handle) throw new ProjectUnavailable();
      const run = projectRun(project, () => admit(handle), signal);
      active = run;
      try {
        return await run.prepare(attachments);
      } catch {
        const cancelled = run.cancelled();
        await release(run, true);
        if (cancelled) throw new DOMException("Project cancelled", "AbortError");
        throw new ProjectUnavailable();
      }
    },
    async endRun() {
      if (active) await release(active);
    },
  };
}
