import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai";
import { connectNativeReceipts } from "../adapters/native-receipts.js";
import type { ConnectNativeSource } from "../adapters/types.js";
import { MikanModels } from "../harness/models.js";
import { createIdentity } from "../identity/index.js";
import type { Cause, VerifiedInteraction } from "../identity/types.js";
import { createOfficeAddress } from "../office/index.js";
import { storedOfficeRecords } from "../office/scope.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { installSessionStorage, SessionStore } from "../sessions/session-store.js";
import { createGlobalSettingsFile } from "../settings/index.js";
import { localRunnerFactory } from "./local-execution.js";
import { runtimeServices } from "./runtime-services.js";
import { createWorkspace, settingsStore } from "./workspace-fixture.js";

const office = createOfficeAddress("slack", "D1");
const QUESTIONS = [
  "Q-ZERO",
  "Q-ONE",
  "Q-HELD",
  "Q-UNDER-ZERO",
  "Q-UNDER-ONE",
  "Q-UNDER-TRIGGER",
  "Q-LATE",
  "Q-EARLY",
  "Q-AGAIN",
  "Q-LONG",
  "Q-FOLLOW-ONE",
  "Q-FOLLOW-TWO",
];
const LONG_ANSWER = `LONG-ANSWER ${"word ".repeat(1200)}END-OF-LONG`;

async function directMessages() {
  const dir = mkdtempSync(join(tmpdir(), "mikan-dm-thread-"));
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  createGlobalSettingsFile(settingsStore(stateDir));
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({ llm: { provider: "faux", model: "faux-1", thinkingLevel: "off" } }),
  );
  const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir });
  workspace.office(office).ensure();
  const models = MikanModels.create({ modelsJsonPath: join(stateDir, "models.json") });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  const journal = startTurnJournal(
    join(stateDir, "private-receipts.sqlite"),
    storedOfficeRecords(stateDir, installSessionStorage, workspace),
    undefined,
    SessionStore.settledAnswer,
  );
  const commits: (() => Promise<void>)[] = [];
  let connect!: ConnectNativeSource;
  const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
    { models, ...runtimeServices(stateDir), runnerFactory: localRunnerFactory(workspace, models) },
    (install) => {
      connect = (source) =>
        install({
          source,
          journal,
          queue: (commit) => commits.push(commit),
          ...createIdentity({
            evidence: source.evidence,
            hostRecords: journal.facts,
            clock: Date.now,
          }),
        });
    },
  );
  onTestFinished(async () => {
    release();
    await runtime.shutdown(0);
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const submit = await connectNativeReceipts(connect, {
    platform: "slack",
    installation: "fixture",
    locate: async () => undefined,
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const seen = new Map<string, string>();
  faux.setResponses(
    Array.from({ length: 12 }, () => async (context: { messages: unknown }) => {
      const messages = JSON.stringify(context.messages);
      const question = QUESTIONS.findLast((candidate) => messages.includes(candidate)) ?? "none";
      seen.set(question, messages);
      if (question === "Q-HELD") await held;
      return fauxAssistantMessage(question === "Q-LONG" ? LONG_ANSWER : `ANSWER to ${question}`);
    }),
  );
  let serial = 0;
  async function say(text: string, thread: string | null = null) {
    const occurrence = String(++serial);
    const replies: string[] = [];
    await submit(
      {
        office,
        user: "U1",
        peer: "U1",
        occurrence,
        installation: "fixture",
        kind: "direct",
        origin: "own_message",
      },
      {
        text,
        thread,
        materialize: async () => [],
        async reply(answer, confirm) {
          replies.push(answer);
          confirm?.({ channel: office.conversationId, message: `reply-${occurrence}` });
        },
      },
    );
    const commit = commits.shift();
    if (!commit) throw new Error("The direct message was not admitted");
    return { occurrence, done: commit().then(() => replies) };
  }
  return { say, seen, release, workspace };
}

test("DM threads never wait for the DM's running turn: a confirmed reply forks its settled prefix, any other root starts from its own chat", async () => {
  const { say, seen, release, workspace } = await directMessages();
  await (
    await say("Q-ZERO")
  ).done;
  await (
    await say("Q-ONE")
  ).done;
  const running = await say("Q-HELD");
  await vi.waitFor(() => expect(seen.has("Q-HELD")).toBe(true));

  const [underZero, underOne] = await Promise.all([
    say("Q-UNDER-ZERO", "reply-1").then((turn) => turn.done),
    say("Q-UNDER-ONE", "reply-2").then((turn) => turn.done),
  ]);
  expect(underZero.at(-1)).toContain("ANSWER to Q-UNDER-ZERO");
  expect(underOne.at(-1)).toContain("ANSWER to Q-UNDER-ONE");
  expect(seen.get("Q-UNDER-ZERO")).toContain("ANSWER to Q-ZERO");
  expect(seen.get("Q-UNDER-ZERO")).not.toContain("Q-ONE");
  expect(seen.get("Q-UNDER-ZERO")).not.toContain("Q-HELD");
  expect(seen.get("Q-UNDER-ONE")).toContain("ANSWER to Q-ZERO");
  expect(seen.get("Q-UNDER-ONE")).toContain("ANSWER to Q-ONE");
  expect(seen.get("Q-UNDER-ONE")).not.toContain("Q-HELD");

  appendFileSync(
    workspace.office(office).logPath,
    `${JSON.stringify({ date: new Date().toISOString(), ts: running.occurrence, user: "U1", text: "ROOT-TEXT of the held turn" })}\n`,
  );
  const underTrigger = await (await say("Q-UNDER-TRIGGER", running.occurrence)).done;
  expect(underTrigger.at(-1)).toContain("ANSWER to Q-UNDER-TRIGGER");
  expect(seen.get("Q-UNDER-TRIGGER")).toContain("ROOT-TEXT of the held turn");
  expect(seen.get("Q-UNDER-TRIGGER")).not.toContain("Q-ZERO");
  expect(seen.get("Q-UNDER-TRIGGER")).not.toContain("ANSWER to");

  release();
  expect((await running.done).at(-1)).toContain("ANSWER to Q-HELD");
  await (
    await say("Q-LATE", "reply-3")
  ).done;
  expect(seen.get("Q-LATE")).toContain("ANSWER to Q-HELD");
  expect(seen.get("Q-LATE")).toContain("ANSWER to Q-ONE");
  expect(seen.get("Q-LATE")).not.toContain("Q-UNDER");

  const sessions = await SessionStore.list(workspace.office(office));
  const main = sessions.find((session) => session.root)?.id;
  const parentOf = (key: string) =>
    sessions.find((session) => session.key === key)?.parentSessionId;
  expect(parentOf("D1:reply-1")).toBe(main);
  expect(parentOf("D1:reply-2")).toBe(main);
  expect(parentOf("D1:reply-3")).toBe(main);
  expect(parentOf(`D1:${running.occurrence}`)).toBeUndefined();
});

test("a DM thread opened on a reply that is not confirmed yet starts from its own chat and stays unforked", async () => {
  const { say, seen, release, workspace } = await directMessages();
  await (
    await say("Q-ZERO")
  ).done;
  const running = await say("Q-HELD");
  await vi.waitFor(() => expect(seen.has("Q-HELD")).toBe(true));
  const unconfirmed = `reply-${running.occurrence}`;

  await (
    await say("Q-EARLY", unconfirmed)
  ).done;
  expect(seen.get("Q-EARLY")).not.toContain("Q-ZERO");
  expect(seen.get("Q-EARLY")).not.toContain("Q-HELD");

  release();
  expect((await running.done).at(-1)).toContain("ANSWER to Q-HELD");
  await (
    await say("Q-AGAIN", unconfirmed)
  ).done;
  expect(seen.get("Q-AGAIN")).toContain("ANSWER to Q-EARLY");
  expect(seen.get("Q-AGAIN")).not.toContain("ANSWER to Q-HELD");
  const sessions = await SessionStore.list(workspace.office(office));
  expect(
    sessions.find((session) => session.key === `D1:${unconfirmed}`)?.parentSessionId,
  ).toBeUndefined();
});

test("a DM thread forked from a long answer keeps that answer once: later turns do not add it again as a chat line", async () => {
  const { say, seen, workspace } = await directMessages();
  await (
    await say("Q-LONG")
  ).done;
  appendFileSync(
    workspace.office(office).logPath,
    `${JSON.stringify({ date: new Date().toISOString(), ts: "reply-1", user: "bot", isMessagingBot: true, sessionKey: "D1", replyTo: "1", text: `${LONG_ANSWER}\n\n_Triggered by @U1_` })}\n`,
  );

  await (
    await say("Q-FOLLOW-ONE", "reply-1")
  ).done;
  await (
    await say("Q-FOLLOW-TWO", "reply-1")
  ).done;

  for (const question of ["Q-FOLLOW-ONE", "Q-FOLLOW-TWO"]) {
    const context = seen.get(question) ?? "";
    expect(context.split("LONG-ANSWER").length - 1, question).toBe(1);
    expect(context).toContain("END-OF-LONG");
    expect(context).not.toContain("[bot]:");
  }
  const sessions = await SessionStore.list(workspace.office(office));
  expect(sessions.find((session) => session.key === "D1:reply-1")?.parentSessionId).toBe(
    sessions.find((session) => session.root)?.id,
  );
});
