import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, vi, onTestFinished } from "vitest";
import { privateReceiptFixture } from "./fixtures/vault-private-receipt.js";
import { admittedWorkTools } from "../runtime/live-receipts.js";
import { personalToolInvocations } from "../sessions/session-store.js";
import { runTestTool } from "./tool-api.js";
import { installConfirmation } from "../adapters/slack/install-confirmation.js";
import { isRecord } from "../unknown-values.js";

const source = "https://us-central1-python.pkg.dev/acme-lab-1234/internal";
const request = { manager: "uv", directory: "apps/web", source };
async function fixture(available = true) {
  const root = mkdtempSync(join(tmpdir(), "approval-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  let owner = "one";
  let manifest = "[project]";
  let lock = "version = 1";
  let refusal: string | undefined;
  const state = {
    account: "fixture-account",
    generation: "generation-1",
    label: "work-account",
    get manifestDigest() {
      return createHash("sha256").update(manifest).digest("hex");
    },
    get digest() {
      return createHash("sha256").update(lock).digest("hex");
    },
  };
  const dispatch = vi.fn();
  const thread = "99.001";
  const f = await privateReceiptFixture(root, "Please prepare my dependencies", {
    office: "D1",
    thread,
    peer: () => owner,
    installHost: { available: () => available, review: () => refusal ?? { ...state }, dispatch },
  });
  const run = f.actual;
  expect(run.attachEngine("fixture", 1)).toBe(true);
  const engine = personalToolInvocations();
  const tools = admittedWorkTools(f.journal, {
    ...engine,
    proof: async () => {
      const occurrence = engine.currentOccurrence();
      return occurrence && { occurrence, workId: run.workId, instance: "fixture", conversation: 1 };
    },
  })(run);
  function invoke(name: string, input: unknown, taskId = 1) {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw Error("No proposal tool");
    return runTestTool(tool, input, { taskId });
  }
  function tap(index = 0) {
    const prompt = f.prompts[index];
    if (!isRecord(prompt) || typeof prompt.text !== "string" || !Array.isArray(prompt.blocks))
      throw Error("Missing host prompt");
    const button = prompt.blocks.at(-1)?.elements[0];
    if (
      !isRecord(button) ||
      typeof button.value !== "string" ||
      typeof button.action_id !== "string"
    )
      throw Error("Missing button");
    const ts = "500." + String(index + 1).padStart(6, "0");
    return {
      type: "block_actions",
      team: { id: "acme" },
      user: { id: "one" },
      channel: { id: "D1" },
      container: { channel_id: "D1", message_ts: ts, thread_ts: thread },
      message: { ts, thread_ts: thread, text: prompt.text, blocks: prompt.blocks },
      actions: [
        { type: "button", action_ts: "800.001", action_id: button.action_id, value: button.value },
      ],
    };
  }
  return {
    f,
    state,
    dispatch,
    invoke,
    tap,
    click: f.github.click,
    editManifest() {
      manifest += '\nversion = "1.0"';
    },
    editLock() {
      lock += "\nrevision = 2";
    },
    changeOwner() {
      owner = "two";
    },
    refuse(text: string | undefined) {
      refusal = text;
    },
    tools: () => tools,
  };
}
test("the model can only propose; a verified double click after the turn dispatches once", async () => {
  const t = await fixture();
  for (const extra of [
    { command: "other" },
    { env: {} },
    { manager: "pip" },
    { directory: "../other" },
    { confirm: true },
    { source: 1 },
    { label: "install" },
    { digest: "b".repeat(64) },
    { account: "other" },
  ]) {
    await expect(t.invoke("propose_install", { ...request, ...extra })).rejects.toThrow();
  }
  expect(t.f.prompts).toHaveLength(0);
  await t.invoke("propose_install", request);
  await expect(t.invoke("propose_install", request, 2)).rejects.toThrow();
  await t.f.close();
  const body = t.tap();
  for (const field of [
    "uv sync --locked",
    "apps/web",
    source,
    "work-account",
    t.state.digest,
    t.state.manifestDigest,
    "5 minutes",
  ])
    expect(body.message.text).toContain(field);
  expect(t.dispatch).not.toHaveBeenCalled();
  await Promise.all([t.click(body), t.click(body)]);
  await t.click({ ...body, actions: [{ ...body.actions[0], action_ts: "800.002" }] });
  expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(
    {
      ...request,
      installation: "acme",
      channel: "D1",
      owner: "one",
      thread: "99.001",
      occurrence: "100.1",
    },
    { ...t.state },
    expect.any(Function),
  );
});
test("Slack can flatten the fallback to one line without invalidating the approval", async () => {
  const t = await fixture();
  await t.invoke("propose_install", request);
  await t.f.close();
  const body = t.tap();
  t.dispatch.mockReturnValue("accepted");
  const before = t.f.messages.length;
  const lines = body.message.text.split("\n");
  expect(lines.length).toBeGreaterThan(1);
  body.message.text = lines.join(" ");
  await t.click(body);
  await t.click(body);
  expect(t.dispatch).toHaveBeenCalledTimes(1);
  expect(t.f.messages.slice(before)).toEqual([
    { channel: "D1", text: "Installation request accepted. I’ll report the result here." },
  ]);
});
test("expired cards can explain a late tap once, without extending approval", async () => {
  const t = await fixture();
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await t.invoke("propose_install", request);
  await t.f.close();
  const sent = Date.now();
  vi.advanceTimersByTime(301000);
  vi.setSystemTime(sent);
  const before = t.f.messages.length;
  const body = t.tap();
  await t.click(body);
  await t.click(body);
  expect(t.dispatch).not.toHaveBeenCalled();
  expect(t.f.messages.slice(before)).toEqual([
    {
      channel: "D1",
      text: "This installation request expired or closed. Nothing was installed. Ask for a new review.",
    },
  ]);
});
test("wall clock corrections during Slack delivery do not shorten late feedback", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const start = Date.now();
  const feedback = vi.fn();
  const host = {
    available: () => true,
    review: () => ({ account: "a", generation: "1", label: "a", digest: "a", manifestDigest: "a" }),
    dispatch: vi.fn(),
  };
  let value = "";
  const approval = installConfirmation(
    host,
    {
      async postMessage(m) {
        if ("blocks" in m && Array.isArray(m.blocks)) {
          const b = m.blocks[1];
          if (b?.type === "actions" && "elements" in b && Array.isArray(b.elements))
            value = b.elements[0].value;
          vi.setSystemTime(start + 240000);
        } else feedback();
        return { ok: true, channel: "D1", ts: "1.1" };
      },
    },
    () => true,
  );
  const route = {
    owner: "one",
    installation: "acme",
    channel: "D1",
    thread: null,
    occurrence: "1.0",
  };
  await approval.offer(route)!(
    { ...request, manager: "uv" },
    () => true,
    () => true,
  )();
  vi.setSystemTime(start);
  vi.advanceTimersByTime(420000);
  vi.setSystemTime(start + 12 * 60_000);
  approval.confirm(route, { ts: "1.1" }, value);
  expect(host.dispatch).not.toHaveBeenCalled();
  expect(feedback).toHaveBeenCalledOnce();
});
test.each(["during review", "very late"])(
  "elapsed time blocks a delayed click: %s",
  async (mode) => {
    const t = await fixture();
    const monotonic = vi.spyOn(performance, "now").mockReturnValue(1000);
    onTestFinished(() => monotonic.mockRestore());
    await t.invoke("propose_install", request);
    await t.f.close();
    const before = t.f.messages.length;
    if (mode === "very late") monotonic.mockReturnValue(661000);
    else {
      monotonic.mockReturnValue(300000);
      vi.spyOn(t.state, "digest", "get").mockImplementation(() => {
        monotonic.mockReturnValue(302000);
        return createHash("sha256").update("version = 1").digest("hex");
      });
    }
    await t.click(t.tap());
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.f.messages.slice(before)).toHaveLength(mode === "very late" ? 0 : 1);
  },
);
test("the tool is absent while the host cannot install", async () => {
  const available = await fixture();
  expect(available.tools().map((tool) => tool.name)).toContain("propose_install");
  const t = await fixture(false);
  expect(t.tools().map((tool) => tool.name)).not.toContain("propose_install");
});
const existingTarget =
  ".venv already exists there. Only a first install into a missing directory is supported.";
test.each(["No confirmed Google Cloud account in this DM.", existingTarget])(
  "a refused review reaches the model without posting a card or overriding the DM reply: %s",
  async (reason) => {
    const t = await fixture();
    t.refuse(reason);
    await expect(t.invoke("propose_install", request)).rejects.toThrow(reason);
    expect(t.f.messages).toEqual([]);
    await t.f.close("No install was requested.");
    expect(t.f.messages).toEqual([{ channel: "D1", text: "No install was requested." }]);
  },
);
test("after refusal a corrected proposal can post exactly one card in the same DM turn", async () => {
  const t = await fixture();
  t.refuse(existingTarget);
  await expect(t.invoke("propose_install", request)).rejects.toThrow(existingTarget);
  t.refuse(undefined);
  const attempts = await Promise.allSettled(
    [2, 3].map((task) =>
      t.invoke("propose_install", { ...request, directory: `apps/other-${task}` }, task),
    ),
  );
  expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
  await t.f.close("Please review.");
  expect(t.f.prompts).toHaveLength(1);
  expect(t.tap().message.text).toContain("apps/other-");
  expect(t.f.messages.at(-1)?.text).toBe("Please review.");
});
test("a lost install card acknowledgement keeps the unknown outcome and blocks another proposal", async () => {
  const t = await fixture();
  t.f.github.loseConfirmation();
  await expect(t.invoke("propose_install", request)).rejects.toThrow();
  await expect(
    t.invoke("propose_install", { ...request, directory: "apps/other" }, 2),
  ).rejects.toThrow();
  await t.f.close("Please review.");
  expect(t.f.prompts).toHaveLength(1);
  expect(t.f.messages.at(-1)?.text).toContain("I couldn't confirm the outcome.");
});
test("the installer receives the review read at the click and reports once in the same thread", async () => {
  const t = await fixture();
  await t.invoke("propose_install", request);
  await t.f.close();
  await t.click(t.tap());
  const [, approved, report] = t.dispatch.mock.calls[0] ?? [];
  expect(approved).toEqual({ ...t.state });
  const before = t.f.messages.length;
  await report("Installed.");
  expect(t.f.messages.slice(before)).toEqual([{ channel: "D1", text: "Installed." }]);
  expect(t.f.prompts).toHaveLength(1);
});
test("a click after the files changed says so instead of installing", async () => {
  const t = await fixture();
  await t.invoke("propose_install", request);
  await t.f.close();
  const body = t.tap();
  t.editLock();
  const before = t.f.messages.length;
  await t.click(body);
  expect(t.dispatch).not.toHaveBeenCalled();
  expect(t.f.messages.slice(before).map((m) => m.text)).toEqual([
    "The files or the account changed after this request was shown, so nothing was installed. Ask again to review the current state.",
  ]);
});
test.each([
  "expired",
  "generation",
  "account",
  "label",
  "digest",
  "manifest",
  "display",
  "fallback",
  "partially flattened fallback",
  "double-spaced fallback",
  "flattened display and fallback",
  "message thread",
  "container thread",
  "owner",
  "channel",
  "team",
  "thread",
  "message",
  "value",
  "user",
])("reject changed %s", async (mode) => {
  const t = await fixture();
  await t.invoke("propose_install", request);
  await t.f.close();
  const b = t.tap();
  if (mode === "expired") {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 310000);
    onTestFinished(() => clock.mockRestore());
  }
  if (mode === "account" || mode === "generation" || mode === "label") t.state[mode] = "changed";
  if (mode === "manifest") t.editManifest();
  if (mode === "digest") t.editLock();
  if (mode === "display") b.message.blocks[0].text.text = "other";
  if (mode === "fallback") b.message.text = "another digest";
  if (mode === "partially flattened fallback") b.message.text = b.message.text.replace("\n", " ");
  if (mode === "double-spaced fallback") b.message.text = b.message.text.replaceAll("\n", "  ");
  if (mode === "flattened display and fallback") {
    b.message.text = b.message.text.replaceAll("\n", " ");
    b.message.blocks[0].text.text = b.message.text;
  }
  if (mode === "message thread") b.message.thread_ts = "88.002";
  if (mode === "container thread") b.container.thread_ts = "88.002";
  if (mode === "user") b.user.id = "two";
  if (mode === "owner") {
    t.changeOwner();
    b.user.id = "two";
  }
  if (mode === "channel") b.channel.id = b.container.channel_id = "D2";
  if (mode === "team") b.team.id = "other";
  if (mode === "thread") b.message.thread_ts = b.container.thread_ts = "88.002";
  if (mode === "message") b.message.ts = b.container.message_ts = "500.000003";
  if (mode === "value") b.actions[0]!.value = "unknown";
  const before = t.f.messages.length;
  await t.click(b);
  expect(t.dispatch).not.toHaveBeenCalled();
  if (mode === "display" || mode === "fallback")
    expect(t.f.messages.slice(before).map((m) => m.text)).toEqual([
      "I couldn’t verify the installation card. Nothing was installed. Ask for a new review.",
    ]);
  if (["thread", "channel", "owner", "team", "message", "value", "user"].includes(mode))
    expect(t.f.messages.slice(before)).toEqual([]);
});
test("a lookalike owner_button is not an installation grant", async () => {
  const t = await fixture();
  await t.invoke("propose_install", {
    manager: "npm",
    directory: ".",
    source: "https://us-central1-npm.pkg.dev/acme-lab-1234/internal",
  });
  const real = t.tap();
  expect(real.message.text).toContain("npm ci");
  await expect(
    t.invoke("owner_button", { text: "Approve", actionId: real.actions[0]!.action_id }, 2),
  ).rejects.toThrow();
  await t.invoke("owner_button", { text: real.message.text, actionId: "install_confirm" }, 3);
  await t.f.close();
  const ordinary = t.tap(1);
  await t.click(ordinary);
  await t.click({ ...ordinary, actions: real.actions });
  await t.click({ ...real, actions: ordinary.actions });
  expect(t.dispatch).not.toHaveBeenCalled();
});
test("a declined generation stays spent after the account is restored", async () => {
  const t = await fixture();
  await t.invoke("propose_install", request);
  await t.f.close();
  const b = t.tap();
  const generation = t.state.generation;
  t.state.generation = "";
  await t.click(b);
  t.state.generation = generation;
  await t.click(b);
  expect(t.dispatch).not.toHaveBeenCalled();
});

test("a retained Slack listener cannot dispatch after the SQLite journal restarts", async () => {
  const t = await fixture();
  await t.invoke("propose_install", request);
  await t.f.close();
  const original = t.tap();
  await t.f.restart();
  await t.click(original);
  expect(t.dispatch).not.toHaveBeenCalled();
});

test("a prepared offer cannot post after its receipt retires", async () => {
  const t = await fixture();
  const postMessage = vi.fn(async () => ({ ok: true, channel: "D1", ts: "500.000001" }));
  let active = true;
  const prepare = installConfirmation(
    { available: () => true, review: () => t.state, dispatch: t.dispatch },
    { postMessage },
    () => true,
  ).offer({
    channel: "D1",
    thread: null,
    owner: "one",
    installation: "acme",
    occurrence: "100.001",
  });
  if (!prepare) throw Error("missing offer");
  const post = prepare(
    { ...request, manager: "uv" },
    () => active,
    () => true,
  );
  active = false;
  await expect(post()).rejects.toThrow();
  expect(postMessage).not.toHaveBeenCalled();
  await t.f.close();
});
