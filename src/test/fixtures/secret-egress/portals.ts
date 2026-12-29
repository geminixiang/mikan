import { once } from "node:events";
import { vi } from "vitest";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { SessionViewCommandHandler } from "../../../adapters/commands/session-view.js";
import { connectNativeReceipts } from "../../../adapters/native-receipts.js";
import type { ConnectNativeSource } from "../../../adapters/types.js";
import { startWebServer, closeWebServer } from "../../../adapters/web/server.js";
import { MikanModels } from "../../../harness/models.js";
import { RunEventHub } from "../../../harness/run-events.js";
import { createIdentity } from "../../../identity/index.js";
import type { VerifiedInteraction, Cause } from "../../../identity/types.js";
import { storedOfficeRecords } from "../../../office/scope.js";
import { createConversationRuntime } from "../../../runtime/conversation-runtime.js";
import { bindPublicRun } from "../../../runtime/public-occurrence.js";
import { startTurnJournal } from "../../../runtime/turn-journal.js";
import { SessionStore, installSessionStorage } from "../../../sessions/session-store.js";
import { runtimeServices } from "../../runtime-services.js";
import { localRunnerFactory } from "../../local-execution.js";
import { createWorkspace } from "../../workspace-fixture.js";
import { requireWitness, seed, type Seed } from "./oracle.js";
export async function portalFlow(root: string, seeds: Seed[]) {
  const workspace = createWorkspace({
    root: join(root, "portal-work"),
    stateDir: join(root, "portal-state"),
  });
  const address = { platform: "slack" as const, conversationId: "D1" },
    office = workspace.office(address);
  await (await SessionStore.open(office, "D1")).close();
  const services = runtimeServices(workspace.stateDir),
    models = MikanModels.create({ modelsJsonPath: join(workspace.stateDir, "models.json") });
  const storage = storedOfficeRecords(workspace.stateDir, installSessionStorage, workspace),
    journal = startTurnJournal(join(root, "portal.sqlite"), storage);
  const unused = () => {
    throw Error("unexpected admin mutation");
  };
  const info = { name: "slack", formattingGuide: "", channels: [], users: [] };
  const bot = {
    start: async () => {},
    stop: async () => {},
    postMessage: async () => "",
    updateMessage: async () => {},
    conversationKindOf: () => "direct" as const,
    getMessagingInfo: () => info,
  };
  const submitted: string[] = [];
  const server = startWebServer({
    port: 0,
    host: "127.0.0.1",
    sessionViewTokenStore: services.sessionViewTokenStore,
    adminOptions: {
      describeSkills: unused,
      adminTokenStore: services.adminTokenStore,
      readOffice: () => ({
        patterns: [],
      }),
      withAdminOffice: unused,
      mutateSkill: unused,
      officeSettings: { skill: unused, model: unused, replyMode: unused },
    },
    sessionViewInteractive: {
      handler: {
        isRunning: () => false,
        getRunningSessions: () => [],
        handleEvent: async () => {},
        handleStop: async () => {},
        forceStop: () => {},
      },
      botsByPlatform: { slack: bot },
      runEvents: new RunEventHub(),
      interruptedViewer: journal.interruptedViewer,
      connectPublic: ({ lookup }) =>
        bindPublicRun(
          lookup,
          async ({ event }) => {
            submitted.push(event.address.conversationId);
          },
          journal.claimPublic,
          {
            connect: storage,
          },
        ),
    },
  });
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const capture = (label: string, text: string) => {
    const link = text.match(/http:\/\/[^\s]+/)?.[0];
    requireWitness(link, "private " + label + " URL");
    const token = new URL(link).searchParams.get("token");
    requireWitness(token, "private " + label + " token");
    seeds.push(seed(label, token));
    return { link, token };
  };
  let connect!: ConnectNativeSource, run: (() => Promise<void>) | undefined;
  const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
    {
      models,
      ...services,
      runnerFactory: localRunnerFactory(workspace, models),
      portalBaseUrl: base,
    },
    (install) => {
      connect = async (source) => {
        const id = createIdentity({
          evidence: source.evidence,
          hostRecords: journal.facts,
          clock: Date.now,
        });
        await install({
          ...id,
          source,
          journal,
          queue: (commit) => {
            run = commit;
          },
        });
      };
    },
  );
  try {
    const submit = await connectNativeReceipts(connect, {
      installation: "T1",
      platform: "slack",
      locate: async () => undefined,
    });
    let url = "",
      reject = false;
    const issue = async (occurrence: string) => {
      await submit(
        {
          office: address,
          user: "U1",
          installation: "T1",
          origin: "own_message",
          kind: "direct",
          peer: "U1",
          occurrence,
        },
        {
          text: "/admin",
          thread: null,
          materialize: async () => [],
          reply: async (text) => {
            url = capture("admin", text).link;
            if (reject) throw Error(`reply rejected ${url}`);
          },
        },
      );
      requireWitness(run, "admin receipt queue");
      const commit = run;
      run = undefined;
      await commit();
    };
    await issue("first");
    requireWitness((await (await fetch(url)).text()).includes("D1"), "admin scoped page");
    const api = new URL(url);
    api.pathname = "/admin/api/conversation-state";
    const state: unknown = await (await fetch(api)).json();
    requireWitness(
      !!state &&
        typeof state === "object" &&
        "conversationId" in state &&
        state.conversationId === "D1",
      "admin scoped API",
    );
    api.searchParams.set("conversationId", "D2");
    requireWitness((await fetch(api)).status === 403, "foreign admin scope denied");
    const first = url;
    reject = true;
    await issue("second").catch(() => {});
    requireWitness(
      url !== first && (await fetch(first)).status === 403,
      "admin reply failure and prior token retired",
    );
    let reply = "";
    await new SessionViewCommandHandler().tryHandle({
      address,
      platform: "slack",
      conversationId: "D1",
      platformUserId: "U1",
      sessionKey: "D1",
      commandText: "/session",
      privateConversation: true,
      directConversation: true,
      verifiedMessage: true,
      messagingInfo: info,
      bot,
      responder: {
        respondDiagnostic: async (text) => {
          reply = text;
        },
        setTyping: async () => {},
        setWorking: async () => {},
      },
      services: {
        portalBaseUrl: base,
        adminTokenStore: services.adminTokenStore,
        issueSessionLink: () =>
          base +
          "/session?token=" +
          services.sessionViewTokenStore.create({
            office,
            sessionKey: "D1",
            platform: "slack",
            conversationId: "D1",
            platformUserId: "U1",
          }).token,
      },
    });
    const session = capture("session", reply);
    requireWitness(
      (await (await fetch(session.link)).text()).includes("<code>D1</code>"),
      "session scoped page",
    );
    const stream = new URL(session.link);
    stream.pathname = "/session/stream";
    const res = await fetch(stream);
    const reader = res.body?.getReader();
    requireWitness(res.ok && reader, "session SSE");
    try {
      const chunk = await reader.read();
      requireWitness(Buffer.from(chunk.value ?? []).includes("data:"), "session stream data");
    } finally {
      await reader.cancel();
    }
    const send = (key: string) =>
      fetch(base + "/session/message", {
        method: "POST",
        headers: { Origin: base, "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionKey: key,
          text: "check",
          token: session.token,
          submissionId: randomBytes(16).toString("hex"),
        }),
      });
    requireWitness(!(await send("D2")).ok, "foreign viewer POST denied");
    requireWitness((await send("D1")).status === 202, "session POST accepted");
    await vi.waitFor(
      () =>
        requireWitness(
          submitted.length === 1 && submitted[0] === "D1",
          "session POST dispatched to token office",
        ),
      { timeout: 5000 },
    );
  } finally {
    await closeWebServer(server, 0);
    await runtime.shutdown();
    journal.close();
  }
}
