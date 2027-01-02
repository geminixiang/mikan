import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";
import type { SlackSocketEventArgs } from "../adapters/slack/types.js";
import { createIdentity } from "../identity/index.js";
import { officeInstallations } from "../office/installations.js";
import { mountLiveReceipts, verifiedComputerAdmission } from "../runtime/live-receipts.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import type { ReceiptInput, TurnJournal } from "../runtime/types.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";

const address = { platform: "slack", conversationId: "D1" } as const;
const revision = "revision-1";
type Admission = ReturnType<typeof verifiedComputerAdmission>;
function dmEvent(ts: string, ids: string[], subtype?: string): SlackSocketEventArgs {
  const event = {
    type: "message",
    channel: "D1",
    channel_type: "im",
    user: "alice",
    text: ts,
    ts,
    subtype,
    files: ids.map((id) => ({
      id,
      name: "report.pdf",
      url_private_download: `https://example.com/${id}`,
    })),
  };
  return { body: { type: "event_callback", team_id: "acme", event }, event, ack: async () => {} };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "mikan-project-input-"));
  const workspace = createWorkspace({ root: join(dir, "work"), stateDir: join(dir, "state") });
  const route = { active: true, peer: "alice" };
  const replies: string[] = [];
  let journal: TurnJournal | undefined;
  onTestFinished(() => {
    journal?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function open(
    check: (admission: Admission, input: ReceiptInput, recovered: boolean) => void,
    pinned = true,
  ) {
    journal?.close();
    const snapshots = officeInstallations(
      workspace,
      installSessionStorage,
      (candidate) =>
        pinned &&
        candidate.platform === address.platform &&
        candidate.conversationId === address.conversationId,
    );
    const active = startTurnJournal(
      join(dir, "turns.sqlite"),
      snapshots.officeRecords,
      undefined,
      undefined,
      {
        projectRevision: () => (pinned ? revision : undefined),
      },
    );
    journal = active;
    const queue: (() => Promise<void>)[] = [];
    let receive!: (event: SlackSocketEventArgs) => unknown;
    const native = await listenSlackReceipts({
      current: () => route.active,
      installIntake: snapshots.installSlackIntake,
      download: async (url, dest) => writeFileSync(dest, new URL(url).pathname.slice(1)),
      socket: {
        on: (_, listener) => {
          receive = listener;
        },
      },
      web: {
        auth: { test: async () => ({ ok: true, team_id: "acme", user_id: "bot" }) },
        users: {
          info: async () => ({
            ok: true,
            user: { id: route.peer, team_id: "acme", is_bot: false, is_app_user: false },
          }),
        },
        conversations: {
          info: async () => ({ ok: true, channel: { id: "D1", is_im: true, user: route.peer } }),
        },
        chat: {
          postMessage: async (message) => {
            replies.push("text" in message ? String(message.text) : "");
            return { ok: true, channel: "D1", ts: "8.1" };
          },
        },
      },
    });
    const source = { ...native, evidence: snapshots.nativeIngress(native.evidence) };
    await mountLiveReceipts({
      source,
      journal: active,
      ...createIdentity({ evidence: source.evidence, hostRecords: active.facts, clock: Date.now }),
      queue: (commit) => queue.push(commit),
      consume: async (input, run) => {
        const handle = run.workspaceProjection();
        const admission = verifiedComputerAdmission(active, handle);
        if (admission) expect(await admission.verify()).toBe(route.peer === "alice");
        check(admission, input, run.recovered);
        if (!route.active) expect(verifiedComputerAdmission(active, handle)).toBeUndefined();
        return undefined;
      },
    });
    return {
      queue,
      send: (ts: string, ids: string[] = [], subtype?: string) =>
        receive(dmEvent(ts, ids, subtype)),
    };
  }
  return { open, route, replies, office: workspace.office(address) };
}

test("project projections bind exact immutable DM uploads, never workspace copies or another turn's files", async () => {
  const { open, office, route } = fixture();
  office.ensure();
  const existing = join(office.dir, "report.pdf");
  writeFileSync(existing, "old guest file");
  let prior: ReceiptInput["attachments"] = [];
  let read!: () => unknown;
  let verify!: () => Promise<boolean>;
  const { send, queue } = await open((admission, { text, attachments }) => {
    expect(admission?.projectRevision).toBe(revision);
    for (const file of attachments) {
      expect(Object.isFrozen(file)).toBe(true);
      expect(file.workspaceFile).toBe("");
    }
    read = () => admission!.inputs([...attachments]);
    verify = admission!.verify;
    const expected = ["a", "b"].map((id) => ({
      name: "report.pdf",
      bytes: Buffer.from(text + id),
    }));
    expect(read()).toEqual(expected);
    expect(() => admission!.inputs(structuredClone(attachments))).toThrow();
    expect(() => admission!.inputs(attachments.toReversed())).toThrow();
    expect(() => admission!.inputs(prior)).toThrow();
    if (prior.length) {
      route.active = false;
      expect(read).toThrow();
    }
    prior = attachments;
  });
  await send("1.1", ["1.1a", "1.1b"]);
  await send("2.1", ["2.1a", "2.1b"]);
  expect(queue).toHaveLength(2);
  expect(readdirSync(office.dir)).toEqual(["report.pdf"]);
  expect(readFileSync(existing, "utf8")).toBe("old guest file");
  writeFileSync(existing, "guest edit");
  await queue.pop()!();
  expect(read).toThrow();
  expect(await verify()).toBe(false);
  await queue.pop()!();
  expect(await verify()).toBe(false);
});

test("a recovered pinned own DM with no attachments can reopen its project", async () => {
  const { open } = fixture();
  const initial = await open(unexpectedDispatch);
  await initial.send("1.1");
  const { queue } = await open((admission, _, recovered) => {
    expect(recovered).toBe(true);
    expect(admission?.projectRevision).toBe(revision);
    expect(admission!.inputs([])).toEqual([]);
  });
  expect(queue).toHaveLength(1);
  await queue[0]!();
});

test("an unbound DM and a Slack file-only receipt do not acquire a project", async () => {
  const { open, office } = fixture();
  const managed = await open((admission, { attachments }) => {
    expect(readFileSync(join(office.dir, attachments[0]!.workspaceFile), "utf8")).toBe("managed");
    expect(admission?.inputs).toBeTypeOf("function");
    expect(admission?.projectRevision).toBeUndefined();
    expect(() => admission!.inputs([])).toThrow();
  }, false);
  await managed.send("1.1", ["managed"]);
  await managed.queue[0]!();
  const before = readdirSync(office.dir);
  const files = await open((admission, { attachments }) => {
    expect(admission).toBeUndefined();
    expect(attachments[0]!.workspaceFile).toBe("");
  });
  await files.send("2.1", ["a"], "file_share");
  expect(readdirSync(office.dir)).toEqual(before);
  await files.queue[0]!();
});

function unexpectedDispatch(): never {
  throw Error("unexpected dispatch");
}

test("a restart cannot replay a project file turn or repeat its uncertainty notice", async () => {
  const { open, replies } = fixture();
  const initial = await open(unexpectedDispatch);
  await initial.send("1.1", ["upload"]);
  const recovered = await open(unexpectedDispatch);
  expect(recovered.queue).toHaveLength(1);
  await recovered.queue[0]!();
  expect(replies).toEqual([expect.stringContaining("outcome of your file request")]);
  expect((await open(unexpectedDispatch)).queue).toHaveLength(0);
  expect(replies).toHaveLength(1);
});

test("verification checks the original DM peer again at run time", async () => {
  const { open, route } = fixture();
  const { send, queue } = await open((admission) => {
    expect(admission?.projectRevision).toBe(revision);
    expect(admission?.person.user).toBe("alice");
  });
  await send("1.1");
  route.peer = "bob";
  await queue[0]!();
});
