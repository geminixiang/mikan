import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import type { NativeSource } from "../adapters/types.js";
import { officeInstallations } from "../office/installations.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { NativeIngress } from "../runtime/native-ingress.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { runtimeServices } from "./runtime-services.js";
import { createWorkspace } from "./workspace-fixture.js";

function slackRecovery() {
  const dir = mkdtempSync(join(tmpdir(), "native-ingress-"));
  const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir: join(dir, "state") });
  const installations = officeInstallations(workspace, installSessionStorage);
  const ingress = new NativeIngress();
  const journal = startTurnJournal(
    join(dir, "journal.sqlite"),
    installations.officeRecords,
    ingress.evidence,
  );
  const pendingGitHub = vi.fn(() => []);
  const native = ingress.bind({
    journal,
    installations,
    pendingGitHub,
    githubCurrent: () => false,
    githubDecision: async () => undefined,
  });
  const notices = native.enrollment.receipts.connectNotices({ next: () => undefined, ack() {} });
  let finishScan!: (rows: never[]) => void;
  const scan = new Promise<never[]>((resolve) => {
    finishScan = resolve;
  });
  const runtime = createConversationRuntime(
    {
      ...runtimeServices(workspace.stateDir),
      models: { find: () => undefined },
      runnerFactory: async () => {
        throw Error("Unexpected model run");
      },
      notices: native.notices,
      slackStartup: native.slackStartup,
      async *startupTranscripts() {
        yield* await scan;
      },
    },
    native.mountLive,
    native.mountPublic,
  );
  onTestFinished(async () => {
    native.stop();
    vi.useRealTimers();
    notices.close();
    await runtime.shutdown();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const slack = native.platform("slack");
  const bind = vi.fn(() => () => undefined);
  slack.installNoticeTarget(bind);
  expect(bind).toHaveBeenCalledTimes(2);
  const install = vi.fn();
  const source: NativeSource = {
    evidence: () => undefined,
    delivery: () => undefined,
    install,
    recovery: {
      platform: "slack",
      installation: "T1",
      locate: async () => undefined,
      planFinalParts: (text) => [text],
    },
  };
  return { slack, source, native, notices, ingress, install, pendingGitHub, finishScan };
}

test("shutdown during recovery cannot start live intake or resurrect polling", async () => {
  const { slack, source, native, install, pendingGitHub, finishScan } = slackRecovery();
  const connected = slack.connectLive?.(source);
  native.stop();
  finishScan([]);
  await connected;
  vi.advanceTimersByTime(2000);
  expect(pendingGitHub).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();
});

test("Slack recovery sees its route and planner before live intake and polling start", async () => {
  const { slack, source, native, notices, ingress, install, pendingGitHub, finishScan } =
    slackRecovery();
  const connected = slack.connectLive?.(source);
  expect(notices.hasRoute("slack", "T1")).toBe(true);
  expect(ingress.planPrivateReply("slack", "answer", "T1")).toEqual(["answer"]);
  expect(() => ingress.planPrivateReply("slack", "answer", "T2")).toThrow(
    "No bound final presentation planner",
  );
  vi.advanceTimersByTime(1000);
  expect(install).not.toHaveBeenCalled();
  expect(pendingGitHub).not.toHaveBeenCalled();
  finishScan([]);
  await connected;
  expect(install).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1000);
  expect(pendingGitHub).toHaveBeenCalledWith("T1");
  native.stop();
  vi.advanceTimersByTime(1000);
  expect(pendingGitHub).toHaveBeenCalledOnce();
});
