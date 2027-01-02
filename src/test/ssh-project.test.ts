import { existsSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { err, ok } from "@earendil-works/pi-durable/env";
import { sshProject, type ProjectAdmission } from "../sandbox/ssh-project.js";
import { ProjectUnavailable } from "../sandbox/project-error.js";

const { open, remote, verifyFiles, warn, packagedDaemon } = vi.hoisted(() => ({
  open: vi.fn(),
  packagedDaemon: vi.fn(() => "packaged"),
  remote: vi.fn(),
  verifyFiles: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("@earendil-works/pi-env", () => ({
  sshConnection: open,
  RemoteExecutionEnv: remote,
  packagedDaemon,
}));
vi.mock("../sandbox/ssh-projects.js", () => ({ verifySshProject: verifyFiles }));
vi.mock("../log.js", () => ({ logWarning: warn }));
beforeEach(() => {
  vi.resetAllMocks();
  verifyFiles.mockReturnValue("machine test-public-pin");
});

const target = {
  host: "example.com",
  port: 22,
  user: "acme",
  identityFile: "/state/identity",
  knownHostsFile: "/state/pins",
  hostKeyAlias: "project",
};
const project = {
  stateDir: tmpdir(),
  office: "D1",
  installation: "T1",
  user: "U1",
  id: "revision",
  cwd: "/work",
  target,
};
const handle = {};
const confidential = new Error("private-diagnostics");
const temp = "/tmp/mikan-input-abcdef";
const attachments = [
  { name: "../../photo.png", workspaceFile: "first" },
  { name: "../../photo.png", workspaceFile: "second" },
];
const files = attachments.map(({ name }, i) => ({ name, bytes: Uint8Array.of(i) }));
function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
function fixture() {
  const info = vi.fn(async () => ({ separator: "/", tmpdir: "/tmp" }));
  const close = vi.fn(async () => {});
  const connection = { info, close };
  open.mockReturnValue({ connection });
  const env = {
    connection,
    fileInfo: vi.fn(async () => ok({ kind: "directory" })),
    createTempDir: vi.fn(async () => ok(temp)),
    writeFile: vi.fn(async (_path: string, _bytes: Uint8Array) => ok(undefined)),
    cleanup: vi.fn(async () => {}),
    remove: vi.fn(async () => ok(undefined)),
    exec: vi.fn(async () => ok({ exitCode: 0 })),
  };
  remote.mockImplementation(function () {
    return env;
  });
  const verify = vi.fn(async () => true);
  const inputs = vi.fn<ProjectAdmission["inputs"]>(() => []);
  const admission = {
    person: { platform: "slack", installation: "T1", user: "U1" },
    office: "D1",
    projectRevision: project.id,
    verify,
    inputs,
  };
  const admit = vi.fn((key: object): ProjectAdmission | undefined =>
    key === handle ? admission : undefined,
  );
  const execution = sshProject(project, admit);
  return { execution, connection, admit, admission, env };
}

test("selects only operator fields and projects only the verified DM; no tools or staging before admission", async () => {
  const { execution, connection, admission, env } = fixture();
  expect(execution.projectOnly).toBe(true);
  expect(execution.env()).toBeUndefined();
  const prepared = await execution.resolveForRun(handle);
  expect(prepared).toEqual({
    pathContext: { runtimeWorkspaceRoot: project.cwd },
    projection: { readableConversationIds: [project.office] },
    inputPaths: [],
  });
  expect(verifyFiles).toHaveBeenCalledWith(project);
  expect(verifyFiles).toHaveBeenCalledBefore(open);
  expect(admission.inputs).toHaveBeenCalledBefore(open);
  expect(open).toHaveBeenCalledWith({
    ...target,
    knownHostsFile: expect.any(String),
    configFile: "/dev/null",
    identityAgent: "none",
    binary: expect.any(Function),
  });
  expect(remote).toHaveBeenCalledWith({ connection, cwd: project.cwd, id: project.id });
  expect(env.fileInfo).toHaveBeenCalledWith(project.cwd, expect.anything());
  expect(env.createTempDir).not.toHaveBeenCalled();
  expect(execution.env()).toBe(env);
  await expect(execution.resolveForRun(handle)).rejects.toBeInstanceOf(ProjectUnavailable);
  await execution.endRun();
  expect(execution.env()).toBeUndefined();
  expect(connection.close).toHaveBeenCalledTimes(1);
});

test("allows only the first packaged daemon start, never a reconnect with new SSH diagnostics", async () => {
  const { execution } = fixture();
  await execution.resolveForRun(handle);
  const binary = open.mock.calls[0]?.[0].binary;
  const machine = { platform: "linux", arch: "arm64", home: "/home/acme", warnings: [] };
  expect(binary(machine)).toBe("packaged");
  expect(() => binary(machine)).toThrow(ProjectUnavailable);
  await execution.endRun();
  await execution.resolveForRun(handle);
  const next = open.mock.calls[1]?.[0].binary;
  expect(() => next({ ...machine, platform: "windows" })).toThrow(ProjectUnavailable);
  expect(packagedDaemon).toHaveBeenCalledTimes(1);
  await execution.endRun();
});

test.each([
  "revision",
  "office",
  "user",
  "installation",
  "platform",
  "handle",
  "peer",
  "trust",
  "files",
])("refuses %s before connecting without leaking details", async (field) => {
  const { execution, admission } = fixture();
  if (field === "revision") admission.projectRevision = "changed";
  if (field === "office") admission.office = "C1";
  if (field === "user") admission.person.user = "U2";
  if (field === "installation") admission.person.installation = "T2";
  if (field === "platform") admission.person.platform = "discord";
  if (field === "peer") admission.verify.mockResolvedValue(false);
  if (field === "trust")
    verifyFiles.mockImplementation(() => {
      throw confidential;
    });
  if (field === "files")
    admission.inputs.mockImplementation(() => {
      throw confidential;
    });
  await expect(execution.resolveForRun(field === "handle" ? {} : handle)).rejects.toBeInstanceOf(
    ProjectUnavailable,
  );
  expect(open).not.toHaveBeenCalled();
  expect(execution.env()).toBeUndefined();
});

test.each(["offline", "windows", "missing", "peer", "replaced"])(
  "closes failed %s preparation before sending inputs",
  async (field) => {
    const { execution, admission, admit, connection, env } = fixture();
    admission.inputs.mockReturnValue(files);
    if (field === "offline") connection.info.mockRejectedValue(confidential);
    if (field === "windows") connection.info.mockResolvedValue({ separator: "\\", tmpdir: "X:" });
    if (field === "missing") env.fileInfo.mockResolvedValue(ok({ kind: "file" }));
    if (field === "peer") admission.verify.mockResolvedValueOnce(true).mockResolvedValue(false);
    if (field === "replaced")
      env.fileInfo.mockImplementation(async () => {
        admit.mockReturnValue({ ...admission });
        return ok({ kind: "directory" });
      });
    const attempt = execution.resolveForRun(handle, undefined, attachments);
    await expect(attempt).rejects.toBeInstanceOf(ProjectUnavailable);
    expect(env.writeFile).not.toHaveBeenCalled();
    expect(execution.env()).toBeUndefined();
    expect(connection.close).toHaveBeenCalledTimes(1);
  },
);

test("hands exact attachments to the receipt, stages distinct private paths in order and removes only those paths", async () => {
  const { execution, admission, env, connection } = fixture();
  admission.inputs.mockReturnValue(files);
  const { inputPaths } = await execution.resolveForRun(handle, undefined, attachments);
  expect(admission.inputs.mock.calls[0]?.[0]).toBe(attachments);
  const paths = env.writeFile.mock.calls.map(([path]) => path);
  expect(paths).toHaveLength(2);
  expect(paths[0]).not.toBe(paths[1]);
  for (const path of paths) expect(path).toMatch(/^\/tmp\/mikan-input-abcdef\/[\w.-]+$/);
  expect(env.writeFile.mock.calls.map(([, bytes]) => bytes)).toEqual(
    files.map((file) => file.bytes),
  );
  expect(inputPaths).toEqual(paths);
  inputPaths?.push("/work/unrelated");
  await execution.endRun();
  expect(env.remove).toHaveBeenCalledTimes(2);
  for (const path of paths)
    expect(env.remove).toHaveBeenCalledWith(
      path,
      expect.objectContaining({ recursive: false }),
      expect.anything(),
    );
  expect(env.exec).toHaveBeenCalledWith(["rmdir", temp], expect.anything(), expect.anything());
  expect(env.exec).toHaveBeenCalledBefore(connection.close);
});

test("never retries a write or a cleanup of unknown outcome, exposes no partial environment or diagnostics", async () => {
  const { execution, admission, env, connection } = fixture();
  admission.inputs.mockReturnValue(files);
  env.writeFile.mockResolvedValueOnce(err(confidential));
  env.remove.mockRejectedValue(confidential);
  connection.close.mockRejectedValue(confidential);
  const error = await execution
    .resolveForRun(handle, undefined, attachments)
    .catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(ProjectUnavailable);
  expect(error).not.toHaveProperty("cause");
  expect(String(error)).not.toContain(confidential.message);
  expect(warn.mock.calls.flat().join(" ")).not.toContain(confidential.message);
  expect(execution.env()).toBeUndefined();
  await execution.endRun();
  expect(env.writeFile).toHaveBeenCalledTimes(1);
  expect(env.remove).toHaveBeenCalledTimes(1);
  expect(env.exec).not.toHaveBeenCalled();
  expect(connection.close).toHaveBeenCalledTimes(1);
});

test.each(["missing", "error"])(
  "a revoked projection (%s) closes the transport and cannot be revived by replacing it",
  async (state) => {
    const { execution, admission, admit, connection } = fixture();
    await execution.resolveForRun(handle);
    if (state === "error")
      admit.mockImplementation(() => {
        throw confidential;
      });
    else admit.mockReturnValue(undefined);
    expect(execution.env()).toBeUndefined();
    expect(connection.close).toHaveBeenCalledTimes(1);
    admit.mockReturnValue(admission);
    expect(execution.env()).toBeUndefined();
    await execution.endRun();
    expect(connection.close).toHaveBeenCalledTimes(1);
  },
);

test("refuses to stage or clean up a temp path outside Pi's temp directory", async () => {
  const { execution, admission, env, connection } = fixture();
  admission.inputs.mockReturnValue(files);
  env.createTempDir.mockResolvedValue(ok("/work/mikan-input-abcdef"));
  await expect(execution.resolveForRun(handle, undefined, attachments)).rejects.toBeInstanceOf(
    ProjectUnavailable,
  );
  expect(env.writeFile).not.toHaveBeenCalled();
  expect(env.remove).not.toHaveBeenCalled();
  expect(env.exec).not.toHaveBeenCalled();
  expect(connection.close).toHaveBeenCalledTimes(1);
});

test("revocation during upload stops the next file and publication", async () => {
  const { execution, admission, admit, env, connection } = fixture();
  admission.inputs.mockReturnValue(files);
  env.writeFile.mockImplementationOnce(async () => {
    admit.mockReturnValue(undefined);
    return ok(undefined);
  });
  await expect(execution.resolveForRun(handle, undefined, attachments)).rejects.toBeInstanceOf(
    ProjectUnavailable,
  );
  expect(execution.env()).toBeUndefined();
  expect(env.writeFile).toHaveBeenCalledTimes(1);
  expect(connection.close).toHaveBeenCalledTimes(1);
});

test("cancelling a prepared run stops commands immediately and removes staged inputs before disconnect", async () => {
  const { execution, env, admission, connection } = fixture();
  const controller = new AbortController();
  admission.inputs.mockReturnValue(files);
  const { inputPaths } = await execution.resolveForRun(handle, controller.signal, attachments);
  controller.abort(confidential);
  expect(env.cleanup).toHaveBeenCalledTimes(1);
  expect(execution.env()).toBeUndefined();
  await Promise.all([execution.endRun(), execution.endRun()]);
  expect(env.remove).toHaveBeenCalledTimes(files.length);
  for (const path of inputPaths ?? [])
    expect(env.remove).toHaveBeenCalledWith(
      path,
      expect.objectContaining({ recursive: false }),
      expect.objectContaining({ abortSignal: expect.objectContaining({ aborted: false }) }),
    );
  expect(env.exec).toHaveBeenCalledWith(["rmdir", temp], expect.anything(), expect.anything());
  expect(inputPaths).toHaveLength(files.length);
  expect(env.cleanup).toHaveBeenCalledBefore(env.remove);
  expect(env.remove).toHaveBeenCalledBefore(env.exec);
  expect(env.exec).toHaveBeenCalledBefore(connection.close);
  expect(connection.close).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledTimes(1);
  expect(warn).not.toHaveBeenCalled();
});

test("aborting during final verification still cleans up acknowledged uploads", async () => {
  const { execution, env, admission, connection } = fixture();
  const controller = new AbortController();
  admission.inputs.mockReturnValue(files);
  admission.verify
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(true)
    .mockImplementationOnce(async () => {
      controller.abort();
      return true;
    });
  await expect(
    execution.resolveForRun(handle, controller.signal, attachments),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(env.writeFile).toHaveBeenCalledTimes(files.length);
  expect(env.remove).toHaveBeenCalledTimes(files.length);
  expect(env.exec).toHaveBeenCalledBefore(connection.close);
  expect(connection.close).toHaveBeenCalledTimes(1);
});

test("forced cleanup stops at the abort grace even when removal stalls", async () => {
  const { execution, env, admission, connection } = fixture();
  const controller = new AbortController();
  const grace = new AbortController();
  const removing = deferred(),
    disconnected = deferred();
  admission.inputs.mockReturnValue(files);
  env.remove.mockImplementationOnce(async () => {
    removing.resolve();
    await disconnected.promise;
    return ok(undefined);
  });
  connection.close.mockImplementationOnce(async () => {
    disconnected.resolve();
  });
  await execution.resolveForRun(handle, controller.signal, attachments);
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(grace.signal);
  try {
    controller.abort();
    await removing.promise;
    expect(timeout).toHaveBeenCalledWith(5_000);
    grace.abort();
    await execution.endRun();
    expect(env.remove).toHaveBeenCalledTimes(1);
    expect(env.exec).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("SSH project input cleanup was not confirmed");
    expect(connection.close).toHaveBeenCalledTimes(1);
  } finally {
    timeout.mockRestore();
  }
});

test("a failed cancellation cleanup warns without diagnostics, reconnect or retry", async () => {
  const { execution, env, admission, connection } = fixture();
  const controller = new AbortController();
  admission.inputs.mockReturnValue(files);
  env.remove.mockRejectedValueOnce(confidential);
  await execution.resolveForRun(handle, controller.signal, attachments);
  controller.abort();
  await execution.endRun();
  expect(env.remove).toHaveBeenCalledTimes(1);
  expect(env.exec).not.toHaveBeenCalled();
  expect(warn.mock.calls).toEqual([["SSH project input cleanup was not confirmed"]]);
  expect(connection.close).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledTimes(1);
});

test("cancelling during cleanup interrupts further removal but awaits disconnect", async () => {
  const { execution, env, admission, connection } = fixture();
  const controller = new AbortController();
  const cleaning = deferred(),
    disconnected = deferred();
  env.remove.mockImplementationOnce(async () => {
    cleaning.resolve();
    await disconnected.promise;
    return ok(undefined);
  });
  connection.close.mockImplementationOnce(async () => {
    disconnected.resolve();
  });
  admission.inputs.mockReturnValue(files);
  await execution.resolveForRun(handle, controller.signal, attachments);
  const first = execution.endRun();
  await cleaning.promise;
  expect(execution.env()).toBeUndefined();
  controller.abort(confidential);
  await Promise.all([first, execution.endRun()]);
  expect(connection.close).toHaveBeenCalledTimes(1);
  expect(env.remove).toHaveBeenCalledTimes(1);
  expect(env.exec).not.toHaveBeenCalled();
});

test("release interrupts preparation even if a pending connect replies late", async () => {
  const { execution, connection, env } = fixture();
  const started = deferred(),
    resume = deferred();
  connection.info.mockImplementationOnce(async () => {
    started.resolve();
    await resume.promise;
    return { separator: "/", tmpdir: "/tmp" };
  });
  const attempt = execution.resolveForRun(handle);
  await started.promise;
  await execution.endRun();
  await expect(attempt).rejects.toMatchObject({ name: "AbortError" });
  resume.resolve();
  expect(connection.close).toHaveBeenCalledTimes(1);
  await execution.resolveForRun(handle);
  expect(env.fileInfo).toHaveBeenCalledTimes(1);
  await execution.endRun();
});

test("abort while waiting on verification releases without waiting on the platform or opening later", async () => {
  const { execution, admission } = fixture();
  const controller = new AbortController();
  const wait = deferred();
  admission.verify.mockImplementationOnce(async () => {
    await wait.promise;
    return true;
  });
  const attempt = execution.resolveForRun(handle, controller.signal);
  controller.abort(confidential);
  await expect(attempt).rejects.toMatchObject({ name: "AbortError" });
  wait.resolve();
  await execution.endRun();
  expect(open).not.toHaveBeenCalled();
});

test.each(["connect", "stage", "active"])(
  "abort during %s and overlapping release await a single close and exclude a new run",
  async (phase) => {
    const { execution, admission, env, connection } = fixture();
    const controller = new AbortController();
    const started = deferred(),
      closed = deferred();
    connection.close.mockReturnValueOnce(closed.promise);
    if (phase === "connect")
      connection.info.mockImplementationOnce(async () => {
        started.resolve();
        await closed.promise;
        return { separator: "/", tmpdir: "/tmp" };
      });
    if (phase === "stage") {
      admission.inputs.mockReturnValue(files);
      env.writeFile.mockImplementationOnce(async () => {
        started.resolve();
        await closed.promise;
        return ok(undefined);
      });
    }
    const attempt = execution.resolveForRun(
      handle,
      controller.signal,
      phase === "stage" ? attachments : undefined,
    );
    if (phase === "active") await attempt;
    else await started.promise;
    if (phase !== "stage") controller.abort(confidential);
    const done = vi.fn();
    const first = Promise.resolve(execution.endRun()).then(done);
    const second = Promise.resolve(execution.endRun()).then(done);
    expect(execution.env()).toBeUndefined();
    await expect(execution.resolveForRun(handle)).rejects.toBeInstanceOf(ProjectUnavailable);
    expect(done).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalledTimes(1);
    closed.resolve();
    if (phase !== "active") await expect(attempt).rejects.toMatchObject({ name: "AbortError" });
    await Promise.all([first, second]);
    expect(connection.close).toHaveBeenCalledTimes(1);
    expect(env.writeFile).toHaveBeenCalledTimes(phase === "stage" ? 1 : 0);
    if (phase === "stage")
      expect(warn).toHaveBeenCalledWith("SSH project input cleanup was not confirmed");
    admission.inputs.mockReturnValue([]);
    await execution.resolveForRun(handle);
    await execution.endRun();
    expect(connection.close).toHaveBeenCalledTimes(2);
  },
);

test("OpenSSH uses only the checked public pin even if the operator file changes during setup", async () => {
  const { execution } = fixture();
  const prior = project.stateDir;
  project.stateDir = mkdtempSync(join(tmpdir(), "pin-parent-"));
  await execution.resolveForRun(handle);
  const used = open.mock.calls[0]![0].knownHostsFile;
  try {
    expect(used).not.toBe(target.knownHostsFile);
    expect(dirname(dirname(used))).toBe(project.stateDir);
    verifyFiles.mockReturnValue("machine replacement");
    expect(readFileSync(used, "utf8")).toBe("machine test-public-pin\n");
  } finally {
    await execution.endRun();
    const scratch = project.stateDir;
    project.stateDir = prior;
    try {
      expect(existsSync(used)).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
});
