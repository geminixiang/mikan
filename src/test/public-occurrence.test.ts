import { NoticeRefused } from "../adapters/types.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { officeInstallations } from "../office/installations.js";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { expect, test, vi, onTestFinished as cleanupAfterTest } from "vitest";
import { connectPublicListener } from "../adapters/public-occurrence.js";
import { publicAdmission, bindPublicRun } from "../runtime/public-occurrence.js";
import type { PublicInput } from "../runtime/types.js";
import type { PublicOccurrence } from "../adapters/types.js";
import { publicOfficeJobs } from "../runtime/public-job.js";
import { ComputerProvisioningFailure } from "../sandbox/provisioning-failure.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import { runTestTool } from "./tool-api.js";
import type { MessagingBot, ConversationResponder, RunSessionOptions } from "../runtime/types.js";
import { createWorkspace } from "./workspace-fixture.js";

function fixture(
  claim: (key: string) => boolean = () => true,
  snapshots?: ReturnType<typeof officeInstallations>,
  installation = "T1",
  platform: "slack" | "github" | "telegram" | "discord" = "slack",
  jobs?: NonNullable<Parameters<typeof bindPublicRun>[3]>["jobs"],
  execute?: (turn: RunSessionOptions) => Promise<void | boolean>,
  failure?: ReturnType<typeof startTurnJournal>["publicFailure"],
) {
  let reopen!: (actual: PublicOccurrence) => () => Promise<void>;
  const dispatched: RunSessionOptions[] = [];
  const handles: PublicOccurrence[] = [];
  const postNotice = vi.fn();
  const bot: MessagingBot = {
    start: async () => {},
    stop: async () => {},
    postMessage: async () => "1",
    updateMessage: async () => {},
    conversationKindOf: () => "shared",
    getMessagingInfo: () => ({ name: "slack", channels: [], users: [], formattingGuide: "" }),
  };
  const bind = connectPublicListener(
    platform,
    (source) =>
      (reopen = bindPublicRun<PublicOccurrence>(
        (handle) => {
          handles.push(handle);
          return snapshots ? snapshots.nativeIngress(source.lookup)(handle) : source.lookup(handle);
        },
        async (turn) => {
          dispatched.push(turn);
          return execute?.(turn);
        },
        claim,
        snapshots ? { connect: snapshots.officeRecords, jobs } : undefined,
        { githubCapabilities: new Set(["triage"] as const), failure },
      )),
    () => installation,
  );
  const receipt = (office: string, thread: string, overrides?: Partial<PublicInput>) => {
    const input: PublicInput = {
      conversation: office,
      thread,
      occurrence: "9",
      nativeId: "9",
      actor: "actor-" + office,
      text: office,
      kind: "shared",
      type: "message",
      materialize: async () => [],
      responder: {
        postNotice,
        respond: vi.fn(),
        replaceResponse: vi.fn(),
        respondDiagnostic: vi.fn(),
        setTyping: vi.fn(),
        setWorking: vi.fn(),
        uploadFile: vi.fn(),
        deleteResponse: vi.fn(),
      } satisfies ConversationResponder,
      bot,
      ...overrides,
    };
    return bind(input);
  };
  return { receipt, dispatched, handles, reopen, postNotice };
}
test("a channel turn carries no personal authority and a foreign installation is refused", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "channel-projection-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: join(root, "workspace"), stateDir: root });
  const snapshots = officeInstallations(workspace, installSessionStorage);
  const launch = {
    name: "start_job",
    description: "fixture",
    parameters: { type: "object" },
    execute: vi.fn(),
  };
  const owner = fixture(
    () => true,
    snapshots,
    "acme",
    "slack",
    () => launch,
    async ({ context }) => {
      expect(context.message).not.toHaveProperty("personal");
      expect(publicAdmission(context.message)?.tools[0]).toBe(launch);
    },
  );
  await owner.receipt("C-src", "1")();
  expect(owner.dispatched).toHaveLength(1);
  const foreign = fixture(() => true, snapshots, "other");
  await foreign.receipt("C-src", "2")();
  expect(foreign.dispatched).toHaveLength(0);
});

test("admitted channel launches once on its credentialless projection and delivers engine completion after turn exit", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "channel-job-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: join(root, "workspace"), stateDir: root });
  mkdirSync(workspace.root, { recursive: true });
  const snapshots = officeInstallations(workspace, installSessionStorage);
  const id = "a".repeat(64),
    occurrence = {};
  let complete!: (value: { stdout: string }) => void;
  const wait = new Promise<{ stdout: string }>((r) => {
    complete = r;
  });
  const engine = vi.fn(async (_: string, args: string[]) =>
    args[0] === "wait" ? wait : { stdout: id },
  );
  const sandbox = new DockerContainerManager("fixture", { engine: "test", execFileImpl: engine });
  let work = "foreign";
  const proof = () =>
    Promise.resolve({ workId: work, instance: "channel-instance", conversation: 42, occurrence });
  const registered = new Set<string>();
  const reply = vi.fn(async () => "accepted" as const);
  const delivery = vi.fn(() => reply);
  const tools = publicOfficeJobs({
    engine: {
      wrap: (t) => t,
      proof,
      currentOccurrence: () => occurrence,
      currentTask: () => 7,
      onInvocationEnd: () => {},
    },
    open: sandbox.projectedJobs.bind(sandbox),
    read: async () => ({ instance: "channel-instance", conversation: 42 }),
    register: (key) => {
      if (registered.has(key)) return false;
      registered.add(key);
      return true;
    },
    finish: () => true,
    delivery,
  });
  let retained: ReturnType<typeof tools> | undefined;
  const channel = fixture(
    () => true,
    snapshots,
    "acme",
    "slack",
    tools,
    async ({ context }) => {
      const tool = publicAdmission(context.message)!.tools[0]!;
      retained = tool;
      await expect(runTestTool(tool, { command: "echo hello" })).rejects.toThrow();
      expect(engine).not.toHaveBeenCalled();
      work = context.message.requestId!;
      expect(tool.name).toBe("start_job");
      expect(tool.description).toMatch(/credentialless/i);
      expect(tool.description).not.toMatch(/\bDM\b|stop_job/i);
      await expect(runTestTool(tool, { handle: "a".repeat(24) })).rejects.toThrow();
      expect(engine).not.toHaveBeenCalled();
      await runTestTool(tool, { command: "echo hello" });
      await expect(runTestTool(tool, { command: "echo again" })).rejects.toThrow();
      expect(reply).not.toHaveBeenCalled();
    },
  );
  await channel.receipt("C-channel", "1")();
  expect(retained).toBeDefined();
  await expect(runTestTool(retained!, { command: "echo stale" })).rejects.toThrow();
  expect(engine.mock.calls.filter(([, args]) => args[0] === "create")).toHaveLength(1);
  expect(engine.mock.calls[0]![1]).toContain("none");
  complete({ stdout: "4" });
  await vi.waitFor(() =>
    expect(reply).toHaveBeenCalledWith({ kind: "job-completed", text: "Job echo hello: exit 4" }),
  );
  expect(delivery).toHaveBeenCalledWith(
    expect.objectContaining({
      address: { platform: "slack", conversationId: "C-channel" },
      thread: "1",
      sessionKey: "C-channel:1",
    }),
  );
});

test.each(["github", "slack"] as const)(
  "dispatched %s presentation follows verified office, not the supplied bot",
  async (platform) => {
    const f = fixture(undefined, undefined, undefined, platform);
    await f.receipt("GH_acme_widgets_17", "")();
    const info = f.dispatched[0]!.context.platform;
    if (platform === "slack") {
      expect(info.formattingGuide).not.toContain("github_review_reply");
      return;
    }
    expect(info.formattingGuide).toContain("acme/widgets#17");
    expect(info.formattingGuide).toContain("github_review_reply");
    expect(info.formattingGuide).toContain("comment_id");
    expect(info.formattingGuide).toContain("no GitHub credentials");
    expect(info.formattingGuide).toContain("github_issue");
    expect(info.formattingGuide).not.toContain("github_pr");
    expect(info.diagnostics?.showUsageSummary).toBe(false);
  },
);
function pendingReplies(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT id FROM replies").all();
  } finally {
    db.close();
  }
}

test.each(["slack", "telegram", "discord"] as const)(
  "%s: an admitted channel setup failure replies once to the bound responder across replay",
  async (platform) => {
    const dir = mkdtempSync(join(tmpdir(), "public-failure-"));
    const path = join(dir, "journal");
    const journals: ReturnType<typeof startTurnJournal>[] = [];
    cleanupAfterTest(() => {
      for (const j of journals) j.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const notice =
      "Couldn't start. Try again once. If it still fails, tell the operator which platform you used and when it happened.";
    const execute = vi.fn(async (turn: RunSessionOptions) => {
      if (turn.event.address.conversationId === "C2")
        vi.mocked(turn.context.responder.postNotice!).mockRejectedValueOnce(
          new NoticeRefused("transport offline"),
        );
      throw new Error("/private/setup token=secret");
    });
    const boot = () => {
      const journal = startTurnJournal(path, connectOfficeRecords);
      journals.push(journal);
      return fixture(
        journal.claimPublic,
        undefined,
        "installation",
        platform,
        undefined,
        execute,
        journal.publicFailure,
      );
    };
    const first = boot();
    await first
      .receipt("C1", "thread")()
      .catch(() => {});
    expect(first.dispatched[0]?.context.responder.postNotice).toHaveBeenCalledExactlyOnceWith(
      notice,
    );
    await first
      .receipt("C2", "sibling")()
      .catch(() => {});
    journals[0]!.close();
    expect(pendingReplies(path)).toEqual([
      { id: `public-start:["${platform}","installation","C2","9"]` },
    ]);
    const second = boot();
    const deliverSharedFailure = vi.fn(async () => {});
    const locate = vi.fn();
    const route = { platform, installation: "installation", locate, deliverSharedFailure };
    await journals[1]!.connectOutbox({ ...route, installation: "other" }).retry();
    expect(deliverSharedFailure).not.toHaveBeenCalled();
    const outbox = journals[1]!.connectOutbox(route);
    await outbox.retry();
    await outbox.retry();
    expect(deliverSharedFailure).toHaveBeenCalledExactlyOnceWith("C2", "sibling", "9", notice);
    expect(locate).not.toHaveBeenCalled();
    await second.receipt("C1", "thread")();
    await second.reopen(Object.freeze({}) as PublicOccurrence)();
    expect(execute).toHaveBeenCalledTimes(2);
  },
);

function stagingJournal(platform: "discord" | "telegram" | "slack" = "discord") {
  const dir = mkdtempSync(join(tmpdir(), "public-staging-"));
  const path = join(dir, "journal");
  const open = () => startTurnJournal(path, connectOfficeRecords);
  let journal = open();
  cleanupAfterTest(() => {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const deliverSharedFailure = vi.fn(async () => {});
  return {
    path,
    boot: (execute?: (turn: RunSessionOptions) => Promise<void | boolean>) =>
      fixture(
        journal.claimPublic,
        undefined,
        "original",
        platform,
        undefined,
        execute,
        journal.publicFailure,
      ),
    reopen() {
      journal.close();
      journal = open();
    },
    route: (installation = "original") =>
      journal.connectOutbox({
        platform,
        installation,
        deliverSharedFailure,
        locate: vi.fn(),
      }),
    deliverSharedFailure,
  };
}

test("upgrade fences old setup replies before promoting staged notices, even after interrupted startup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "public-upgrade-"));
  cleanupAfterTest(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "journal");
  const open = () => startTurnJournal(path, connectOfficeRecords);
  open().close();
  const old = 'public-start:["slack","original","C1","9"]';
  const native = 'public-start:native-only:["slack","original","C2","9"]';
  const staged = 'public-start:native-only:["slack","original","C3","9"]';
  const db = new DatabaseSync(path);
  cleanupAfterTest(() => db.close());
  db.exec(`DROP TABLE IF EXISTS reply_outbox_features;
    INSERT INTO legacy_notice_attempts VALUES ('private'), ('legacy-file:held');`);
  const insert = db.prepare(
    "INSERT INTO replies VALUES(?,'slack','original',?,'shared','thread','9','notice')",
  );
  insert.run(old, "C1");
  insert.run(native, "C2");
  insert.run("private", "D1");
  insert.run("legacy-file:held", "D2");
  db.prepare(
    "INSERT INTO public_staging VALUES(?,'slack','original','C3','shared','thread','9','staged')",
  ).run(staged);
  db.exec(
    `CREATE TRIGGER interrupt BEFORE DELETE ON public_staging BEGIN SELECT RAISE(ABORT,'interrupted promotion'); END`,
  );
  const attempts = () =>
    db
      .prepare("SELECT id FROM legacy_notice_attempts ORDER BY id")
      .all()
      .map((row) => row.id);
  expect(open).toThrow("interrupted promotion");
  expect(attempts()).toEqual(["legacy-file:held", "private"]);
  expect(db.prepare("SELECT id FROM public_staging").get()?.id).toBe(staged);
  db.exec("DROP TRIGGER interrupt");
  const live = vi.fn(async () => {});
  const deliverSharedFailure = vi.fn(async () => {});
  for (let generation = 0; generation < 2; generation++) {
    const journal = open();
    try {
      const outbox = journal.connectOutbox({
        platform: "slack",
        installation: "original",
        deliverSharedFailure,
        locate: vi.fn(),
      });
      await outbox.send(old, live);
      await outbox.retry();
      await outbox.send(native, live);
    } finally {
      journal.close();
    }
    expect(attempts()).toEqual(["legacy-file:held", "private", old, native]);
    expect(live).not.toHaveBeenCalled();
    expect(deliverSharedFailure).toHaveBeenCalledExactlyOnceWith("C3", "thread", "9", "staged");
  }
});

test.each([true, false])(
  "interrupted shared staging keeps only the original route (redelivery: %s)",
  async (redeliver) => {
    const { boot, reopen, route, deliverSharedFailure } = stagingJournal();
    const original = boot();
    let finish!: (files: []) => void;
    const stage = new Promise<[]>((resolve) => {
      finish = resolve;
    });
    const file = {
      nativeHumanInput: true as const,
      hasAttachments: true,
      materialize: () => stage,
    };
    const pending = original.receipt("C1", "thread", file)();
    const textOnly = original.receipt("C2", "thread", { ...file, hasAttachments: false })();
    const unverified = original.receipt("C3", "thread", { ...file, nativeHumanInput: undefined })();
    await original.receipt("C1", "thread", file)();
    await route().retry();
    expect(deliverSharedFailure).not.toHaveBeenCalled();
    reopen();
    if (redeliver) {
      const duplicate = boot();
      await duplicate.receipt("C1", "changed", file)();
      await duplicate.receipt("C1", "thread", { ...file, nativeHumanInput: undefined })();
      await duplicate.receipt("C1", "thread", { ...file, actor: "changed", kind: "direct" })();
      expect(duplicate.postNotice).not.toHaveBeenCalled();
    }
    await route("changed").retry();
    expect(deliverSharedFailure).not.toHaveBeenCalled();
    reopen();
    const outbox = route();
    await outbox.retry();
    expect(deliverSharedFailure).toHaveBeenCalledExactlyOnceWith(
      "C1",
      "thread",
      "9",
      expect.stringContaining("I didn't start work"),
    );
    finish([]);
    await Promise.all([pending, textOnly, unverified]);
    expect(
      original.dispatched.filter((turn) => turn.event.address.conversationId === "C1"),
    ).toEqual([]);
    const fresh = boot(async () => true);
    await fresh.receipt("C1", "thread", file)();
    await fresh.receipt("C1", "thread", { ...file, occurrence: "10", nativeId: "10" })();
    expect(fresh.dispatched.map((turn) => turn.event.ts)).toEqual(["10"]);
    reopen();
    await route().retry();
    expect(deliverSharedFailure).toHaveBeenCalledOnce();
  },
);

test.each(["discord", "telegram"] as const)(
  "%s keeps the materialized receipt until runner acceptance",
  async (platform) => {
    const { boot, reopen, route, deliverSharedFailure } = stagingJournal(platform);
    let accept!: (value: boolean) => void;
    const gate = new Promise<boolean>((resolve) => {
      accept = resolve;
    });
    const first = boot(() => gate);
    const batch = {
      nativeHumanInput: true as const,
      hasAttachments: true,
      materialize: vi.fn(async () => []),
    };
    const pending = first.receipt("C1", "thread", batch)();
    await vi.waitFor(() => expect(first.dispatched).toHaveLength(1));
    reopen();
    accept(true);
    await pending;
    await route("replacement").retry();
    expect(deliverSharedFailure).not.toHaveBeenCalled();
    const next = boot(async () => true);
    await next.receipt("C1", "changed", batch)();
    expect(next.dispatched).toHaveLength(0);
    expect(batch.materialize).toHaveBeenCalledOnce();
    const outbox = route();
    await outbox.retry();
    await outbox.retry();
    expect(deliverSharedFailure).toHaveBeenCalledExactlyOnceWith(
      "C1",
      "thread",
      "9",
      expect.stringContaining("Do not repeat"),
    );
    await next.receipt("C1", "thread", { ...batch, nativeId: "10", occurrence: "10" })();
    expect(next.dispatched.map((turn) => turn.event.ts)).toEqual(["10"]);
    reopen();
    await route().retry();
    expect(deliverSharedFailure).toHaveBeenCalledOnce();
  },
);

test.each(["slack", "discord", "telegram"] as const)(
  "a recovered %s setup notice with a lost acknowledgement is never sent again",
  async (platform) => {
    const { boot, reopen, route, deliverSharedFailure } = stagingJournal(platform);
    const live = boot();
    await expect(
      live.receipt("C1", "thread", {
        nativeHumanInput: true,
        hasAttachments: true,
        materialize: async () => {
          throw Error("inactive");
        },
      })(),
    ).rejects.toThrow("inactive");
    reopen();
    deliverSharedFailure.mockRejectedValueOnce(Error("lost acknowledgement"));
    await route().retry();
    await route().retry();
    reopen();
    await route().retry();
    expect(deliverSharedFailure).toHaveBeenCalledOnce();
  },
);

test.each(["slack", "discord", "telegram"] as const)(
  "a restart during a live %s setup notice cannot send the same notice through recovery",
  async (platform) => {
    const { boot, reopen, route, deliverSharedFailure } = stagingJournal(platform);
    const live = boot();
    live.postNotice.mockImplementationOnce(async () => {
      reopen();
      await route().retry();
      throw Error("lost acknowledgement");
    });
    await live.receipt("C1", "thread", {
      nativeHumanInput: true,
      hasAttachments: true,
      materialize: async () => undefined,
    })();
    await route().retry();
    expect(live.postNotice).toHaveBeenCalledOnce();
    expect(deliverSharedFailure).not.toHaveBeenCalled();
  },
);

test("a staged Slack maintenance reply survives a failed send, replay, and restart only on its original thread", async () => {
  const { path, boot, reopen, route, deliverSharedFailure } = stagingJournal("slack");
  const execute = vi.fn(async () => {
    throw new ComputerProvisioningFailure({ cause: Error("fixture-resource-id") });
  });
  const live = boot(execute);
  live.postNotice.mockRejectedValueOnce(new NoticeRefused("offline"));
  const batch = {
    nativeHumanInput: true as const,
    hasAttachments: true,
    materialize: vi.fn(async () => []),
  };
  await live
    .receipt("C-original", "thread", batch)()
    .catch(() => {});
  expect(live.postNotice).toHaveBeenCalledOnce();
  expect(pendingReplies(path)).toEqual([
    { id: 'public-start:native-only:["slack","original","C-original","9"]' },
  ]);
  reopen();
  await route("other").retry();
  expect(deliverSharedFailure).not.toHaveBeenCalled();
  await route().retry();
  await boot(execute).receipt("C-original", "thread", batch)();
  await route().retry();
  expect(execute).toHaveBeenCalledOnce();
  expect(deliverSharedFailure).toHaveBeenCalledExactlyOnceWith(
    "C-original",
    "thread",
    "9",
    "This conversation's computer needs maintenance by the operator before it can run. Tell the operator which platform you used and when this happened.",
  );
});

test("reopening after files are saved but before dispatch reports only the unstarted message", async () => {
  const { boot, reopen, route, deliverSharedFailure } = stagingJournal();
  const live = boot();
  const materialize = vi.fn(async () => {
    const files = [{ name: "report.pdf", workspaceFile: "attachment-a-0-report.pdf" }];
    reopen();
    return files;
  });
  await live.receipt("C1", "thread", {
    nativeHumanInput: true,
    hasAttachments: true,
    materialize,
  })();
  expect(materialize).toHaveBeenCalledOnce();
  expect(live.dispatched).toEqual([]);
  await route().retry();
  expect(deliverSharedFailure).toHaveBeenCalledExactlyOnceWith(
    "C1",
    "thread",
    "9",
    "I didn't start work on one message with attachments. Some files may already be in the workspace. Other messages are handled separately.",
  );
});

test("a rejected batch survives reopening before the original notice is delivered", async () => {
  const { boot, reopen, route, deliverSharedFailure } = stagingJournal();
  const live = boot();
  let offline!: () => void;
  live.postNotice.mockImplementation(
    () =>
      new Promise<void>((_, reject) => {
        offline = () => reject(new NoticeRefused("offline"));
      }),
  );
  const original = live.receipt("C1", "thread", {
    nativeHumanInput: true,
    hasAttachments: true,
    materialize: async () => undefined,
  })();
  await vi.waitFor(() => expect(live.postNotice).toHaveBeenCalledOnce());
  offline();
  await original;
  reopen();
  await route("replacement").retry();
  expect(deliverSharedFailure).not.toHaveBeenCalled();
  const originalRoute = route();
  await originalRoute.retry();
  await originalRoute.retry();
  expect(deliverSharedFailure).toHaveBeenCalledExactlyOnceWith(
    "C1",
    "thread",
    "9",
    expect.stringContaining("I didn't start work"),
  );
  expect(live.dispatched).toEqual([]);
});

test("thrown shared file staging retries on the original transport without redelivery or restart", async () => {
  const { boot, route, deliverSharedFailure } = stagingJournal();
  vi.useFakeTimers();
  cleanupAfterTest(() => {
    vi.useRealTimers();
  });
  const live = boot();
  route();
  await expect(
    live.receipt("C1", "thread", {
      nativeHumanInput: true,
      hasAttachments: true,
      materialize: async () => {
        throw Error("inactive");
      },
    })(),
  ).rejects.toThrow("inactive");
  expect(live.postNotice).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(deliverSharedFailure).toHaveBeenCalledExactlyOnceWith(
    "C1",
    "thread",
    "9",
    expect.stringContaining("I didn't start work"),
  );
  expect(live.dispatched).toEqual([]);
});

test("a queued public occurrence rejects forged, retained, and cross-office handles", async () => {
  const { receipt, handles, dispatched, reopen } = fixture();
  const first = receipt("C1", "1"),
    second = receipt("C2", "2");
  for (const extra of [{}, handles[0], handles[1]]) await Reflect.apply(first, undefined, [extra]);
  await reopen(Object.freeze({}) as PublicOccurrence)();
  await reopen(handles[0]!)();
  await reopen(handles[1]!)();
  expect(dispatched).toEqual([]);
  await second();
  await first();
  await second();
  expect(
    dispatched.map((x) => [
      x.event.address.conversationId,
      x.context.message.userId,
      x.context.message.text,
    ]),
  ).toEqual([
    ["C2", "actor-C2", "C2"],
    ["C1", "actor-C1", "C1"],
  ]);
});
test("a new handle after restart cannot replay the native occurrence; a different office remains independent", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "public-run-"));
  const path = join(root, "turns.sqlite");
  let journal = startTurnJournal(path, connectOfficeRecords);
  onTestFinished(() => {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  });
  const first = fixture(journal.claimPublic);
  await first.receipt("office-a", "1")();
  expect(first.dispatched).toHaveLength(1);
  journal.close();
  journal = startTurnJournal(path, connectOfficeRecords);
  const restarted = fixture(journal.claimPublic);
  await restarted.receipt("office-a", "1")();
  await restarted.receipt("office-b", "1")();
  expect(restarted.dispatched.map((x) => x.event.address.conversationId)).toEqual(["office-b"]);
});
test("Run derives the session and request from the receipt; queue cannot substitute them", async () => {
  const { receipt, dispatched } = fixture();
  const first = receipt("C1", "1"),
    second = receipt("C1", "2");
  await Reflect.apply(first, undefined, [{ sessionKey: "C1:2", requestId: "forged" }]);
  expect(dispatched).toEqual([]);
  await first();
  await second();
  expect(dispatched.map((x) => x.context.message.sessionKey)).toEqual(["C1:1", "C1:2"]);
  expect(dispatched[0]?.context.message.requestId).toBeTruthy();
  expect(dispatched[0]?.context.message).not.toHaveProperty("personal");
});
