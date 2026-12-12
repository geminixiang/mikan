import { createWorkspace } from "../office/index.js";
import { materializeWorkspace } from "../office/scope.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { publicOfficeSnapshots } from "../office/public-snapshots.js";
import { slackPublicVisibility } from "../adapters/slack/public-visibility.js";
import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { expect, test, vi } from "vitest";
import { connectPublicListener } from "../adapters/public-occurrence.js";
import { bindPublicRun } from "../runtime/public-occurrence.js";
import type { PublicInput } from "../runtime/types.js";
import type { PublicOccurrence } from "../adapters/types.js";
import type { MessagingBot, ConversationResponder, RunSessionOptions } from "../runtime/types.js";

function fixture(
  claim: (key: string) => boolean = () => true,
  snapshots?: ReturnType<typeof publicOfficeSnapshots>,
  installation = "T1",
  platform: "slack" | "github" = "slack",
) {
  let reopen!: (actual: PublicOccurrence) => () => Promise<void>;
  const dispatched: RunSessionOptions[] = [];
  const handles: PublicOccurrence[] = [];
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
        },
        claim,
        undefined,
        new Set(["triage"] as const),
      )),
    () => installation,
  );
  const receipt = (office: string, thread: string) => {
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
        respond: vi.fn(),
        replaceResponse: vi.fn(),
        respondDiagnostic: vi.fn(),
        setTyping: vi.fn(),
        setWorking: vi.fn(),
        uploadFile: vi.fn(),
        deleteResponse: vi.fn(),
      } satisfies ConversationResponder,
      bot,
    };
    return bind(input);
  };
  return { receipt, dispatched, handles, reopen };
}
test("Sandbox sees only the verified copy for this work; invalidation fences launch and closing work removes it", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "verified-projection-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: join(root, "workspace"), stateDir: root });
  mkdirSync(workspace.root);
  const snapshots = publicOfficeSnapshots(workspace, installSessionStorage);
  const info = vi.fn(async ({ channel }: { channel: string }) => ({
    ok: true,
    channel: {
      id: channel,
      context_team_id: "acme",
      is_channel: true,
      is_member: true,
      is_private: false,
    },
  }));
  const verifier = await slackPublicVisibility({
    auth: { test: async () => ({ ok: true, team_id: "acme", user_id: "bot" }) },
    conversations: { info },
  });
  snapshots.installSlack(verifier);
  const source = workspace.office({ platform: "slack", conversationId: "C-src" });
  source.ensure();
  writeFileSync(join(source.dir, "report"), "shared");
  const owner = fixture(() => true, snapshots, "acme");
  await owner.receipt("C-src", "1")();
  expect(owner.dispatched).toHaveLength(1);
  const foreign = fixture(() => true, snapshots, "other");
  await foreign.receipt("C-src", "2")();
  expect(foreign.dispatched).toHaveLength(0);
  let copy = "";
  await withAdmittedProjection(
    workspace,
    { platform: "slack", conversationId: "D-viewer" },
    async (handle) => {
      const plan = materializeWorkspace(handle);
      const published = plan.mounts.find((m) => m.target === `/workspace/public/${source.key}`);
      expect(published?.readOnly).toBe(true);
      copy = published!.source;
      expect(copy).not.toBe(source.dir);
      writeFileSync(join(source.dir, "report"), "private change");
      expect(readFileSync(join(copy, "report"), "utf8")).toBe("shared");
      verifier.invalidate();
      expect(() => materializeWorkspace(handle)).toThrow(/stale/i);
    },
    snapshots,
  );
  expect(existsSync(copy)).toBe(false);
  expect(info).toHaveBeenCalledTimes(2);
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
  expect(dispatched[0]?.context.message.personal).toBeUndefined();
});
