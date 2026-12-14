import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import type { ConnectNativeSource, NativeSource, PublicConnection } from "../src/adapters/types.js";
import { createIdentity } from "../src/identity/index.js";
import { MikanModels } from "../src/harness/models.js";
import { presentPrivateTool } from "./private-presenter-fixture.js";
import { buildPromptPayload } from "../src/harness/prompt.js";
import { publicOfficeSnapshots } from "../src/office/public-snapshots.js";
import { materializeWorkspace } from "../src/office/projection.js";
import type { Office } from "../src/office/types.js";
import { createConversationRuntime } from "../src/runtime/conversation-runtime.js";
import { startTurnJournal } from "../src/runtime/turn-journal.js";
import type { ConversationMessage } from "../src/runtime/types.js";
import { helperMount } from "../src/sandbox/helper.js";
import { DockerContainerManager } from "../src/sandbox/provisioner.js";
import { ActorExecutionResolver } from "../src/sandbox/workspace-launch.js";
import { DatabaseSync } from "node:sqlite";
import { disclosePrivateReply } from "../src/harness/tools/secret-redaction.js";
import { SessionStore, installSessionStorage } from "../src/sessions/session-store.js";
import { publicOccurrenceFixture } from "../src/test/fixtures/public-occurrence.js";
const runEngine = promisify(execFile);
import { runtimeServices } from "../src/test/runtime-services.js";
import { TEST_CONTEXT } from "../src/test/tool-api.js";
import { createWorkspace } from "../src/test/workspace-fixture.js";
import { discord, slack, telegram } from "./native-attachment-events.js";

const adapters = { slack, telegram, discord };
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGOYCAAAkwCSZrpCmwAAAABJRU5ErkJggg==",
  "base64",
);
const csv = Buffer.from("bucket,units,kind\nA,4,live\nA,9,test\nB,3,live\nB,2,live\n");

interface ReadWitness {
  message: ConversationMessage;
  own: Office;
  other: Office;
  bytes: Buffer;
  manager: DockerContainerManager;
  recordReadiness: NonNullable<ConstructorParameters<typeof ActorExecutionResolver>[1]>;
}
async function readPromptFile({
  message,
  own,
  other,
  bytes,
  manager,
  recordReadiness,
}: ReadWitness) {
  expect(message.address).toEqual(own.address);
  const payload = await buildPromptPayload(message);
  const path = payload.userMessage.match(/<attachments>\n([^\n]+)\n<\/attachments>/)?.[1];
  if (!path || !/^attachment-[\w.-]+$/.test(path))
    throw Error("Expected one office-relative attachment in the model prompt");
  expect(readFileSync(join(own.dir, path))).toEqual(bytes);
  const plan = materializeWorkspace(message.projection!);
  const shared = own.workspace.office({ platform: "slack", conversationId: "C-public" });
  const snapshot = own.address.platform === "slack";
  const cwd = `/workspace/${own.key}`;
  const allowed = [cwd, "/workspace/MEMORY.md", "/workspace/skills", helperMount.target];
  if (snapshot) allowed.push(`/workspace/public/${shared.key}`);
  let launched: string | undefined;
  const resolver = new ActorExecutionResolver(
    {
      provision: async (key, options) => {
        expect(snapshot ? key.startsWith(own.key + "-snapshot-") : key === own.key).toBe(true);
        for (const args of [
          ["ps", "-aq", "--filter", `name=^/${DockerContainerManager.containerName(key)}$`],
          ["network", "ls", "-q", "--filter", `name=^${DockerContainerManager.networkName(key)}$`],
        ]) {
          expect(execFileSync(manager.engine, args, { encoding: "utf8" }).trim()).toBe("");
        }
        launched = key;
        return manager.provision(key, options);
      },
      markUsed: (key) => manager.markUsed(key),
    },
    recordReadiness,
  );
  const execution = resolver.session(message.address, manager);
  try {
    await execution.resolveForRun(message.projection);
    const env = execution.env()!;
    const command = [
      `id -u; id -g; pwd; stat -c '%F %a %u:%g %s' . ../MEMORY.md '${path}'`,
      `test ! -e ../${other.key}/other-private && test ! -e ../public/${other.key}/other-private && test ! -e receipts && test ! -e ../conversations || exit 19`,
      `for dir in ../skills ../public/*; do test ! -e "$dir/receipts" && test ! -e "$dir/conversations" && test ! -e "$dir/other-private" || exit 19; done`,
      `set -o pipefail; ${message.conversationKind === "direct" ? "cat" : "head -c " + (bytes.length + 1)} -- '${path}' | base64 -w0`,
    ].join("\n");
    let stdout = "",
      stderr = "";
    const result = await env.exec(
      command,
      {
        onOutput: (text, _, info) => {
          if (info.stream === "stdout") stdout += text;
          else stderr += text;
        },
      },
      TEST_CONTEXT,
    );
    if (!result.ok) throw result.error;
    const mounts = JSON.parse(
      execFileSync(
        manager.engine,
        ["inspect", "-f", "{{json .Mounts}}", DockerContainerManager.containerName(launched!)],
        { encoding: "utf8" },
      ),
    ) as { Source: string; Destination: string; RW: boolean }[];
    expect(mounts.map((m) => m.Destination).toSorted()).toEqual(allowed.toSorted());
    expect(mounts.map((m) => [m.Source, m.Destination, m.RW]).toSorted()).toEqual(
      [...plan.mounts, helperMount].map((m) => [m.source, m.target, !m.readOnly]).toSorted(),
    );
    expect(mounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          Source: own.workspace.memoryPath,
          Destination: "/workspace/MEMORY.md",
          RW: false,
        }),
        expect.objectContaining({
          Source: own.workspace.skillsDir,
          Destination: "/workspace/skills",
          RW: false,
        }),
      ]),
    );
    expect(mounts.filter((m) => m.RW)).toEqual([
      expect.objectContaining({ Source: own.dir, Destination: cwd }),
    ]);
    expect(statSync(join(own.stateDir, "receipts")).isDirectory()).toBe(true);
    const stat = statSync(join(own.dir, path));
    const fields = stdout.split("\n");
    const evidence = {
      kind: message.conversationKind,
      launch: snapshot ? "snapshot" : "office",
      path,
      hostFile: [stat.uid, stat.gid, (stat.mode & 0o777).toString(8), stat.size],
      guest: fields.slice(0, 6),
      stderr,
    };
    expect(result.value.exitCode, JSON.stringify(evidence)).toBe(0);
    expect(fields[2]).toBe(cwd);
    expect(fields.at(-1)).toBe(bytes.toString("base64"));
  } finally {
    execution.endRun();
    if (launched) await manager.remove(launched);
  }
}

for (const platform of ["slack", "telegram", "discord"] as const)
  test.each(
    platform === "slack"
      ? [
          "DM",
          "channel",
          "blocked channel",
          "blocked thread",
          "live DM progress",
          "safe DM phases",
          "row 22 DM lifecycle",
          "row 23 DM tool display",
          "channel tool display",
          "authorized admin reply",
          "row 24 DM stream",
          "row 24 ambiguous stream close",
          "row 25 DM rendering",
          "row 27 DM continuation",
        ]
      : [
          "DM",
          "channel",
          "live DM progress",
          ...(platform === "telegram"
            ? ["channel tool display", "row 32 DM lifecycle"]
            : ["row 35 DM lifecycle"]),
          "retired DM create",
        ],
  )(`${platform} %s can read its prompt attachment`, async (kind) => {
    const blocked = kind.startsWith("blocked"),
      thread = kind === "blocked thread" || kind.startsWith("row ") ? "123.0001" : undefined,
      posts = vi.fn();
    const phases = kind === "safe DM phases",
      streaming = phases || kind === "live DM progress",
      updates = vi.fn();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    onTestFinished(release);
    const canary = "fixture-partial-credential-8927";
    if (streaming) {
      vi.stubEnv("OPENAI_API_KEY", canary);
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
    }
    const channelTools = kind === "channel tool display";
    const lifecycle = channelTools || kind.startsWith("row "),
      effects = vi.fn(),
      streams = vi.fn();
    const stdout = vi.spyOn(console, "log");
    onTestFinished(() => stdout.mockRestore());
    const admin = kind === "authorized admin reply";
    const dm =
        kind === "DM" ||
        streaming ||
        (lifecycle && !channelTools) ||
        admin ||
        kind === "retired DM create",
      bytes = dm ? png : csv,
      name = dm ? "chart.png" : "sample.csv";
    const root = mkdtempSync(
      join(realpathSync(process.env.MIKAN_TEST_FIXTURE_ROOT ?? process.cwd()), ".mikan-guest-"),
    );
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const stateDir = join(root, ".mikan");
    const workspace = createWorkspace({ root: join(stateDir, "workspace"), stateDir });
    const snapshots = publicOfficeSnapshots(workspace, installSessionStorage);
    const id =
      platform === "telegram"
        ? String((dm ? 1 : -1) * randomInt(100000000, 999999999))
        : (dm ? "D" : "C") + randomUUID().replaceAll("-", "").toUpperCase();
    const own = workspace.office({ platform, conversationId: id }),
      other = workspace.office({ platform, conversationId: "D-private" });
    other.ensure();
    writeFileSync(join(other.dir, "other-private"), "private", { mode: 0o600 });
    let native: NativeSource | undefined;
    const journal = startTurnJournal(
      join(stateDir, "journal.sqlite"),
      snapshots.officeRecords,
      (handle: Parameters<NativeSource["evidence"]>[0]) => native?.evidence(handle),
      undefined,
      {
        disclosePrivateReply,
        planPrivateReply(admittedPlatform, text, installation) {
          const route = native?.recovery;
          if (
            !route?.planFinalParts ||
            route.installation !== installation ||
            route.platform !== admittedPlatform
          )
            throw Error("No bound fixture planner");
          return route.planFinalParts(text);
        },
      },
    );
    onTestFinished(() => journal.close());
    const image = process.env.MIKAN_TEST_SANDBOX_IMAGE ?? "mikan-sandbox:local-arm64";
    const manager = new DockerContainerManager(image, {
      execFileImpl: (file, args) => {
        if (blocked && args[0] === "network" && args[1] === "create")
          throw Error("engine refused fixture-resource-id");
        if (args[0] === "pull") throw Error("Requires a cached sandbox image");
        return runEngine(file, args);
      },
    });
    if (!lifecycle) execFileSync(manager.engine, ["image", "inspect", image], { stdio: "ignore" });
    let connectLive!: ConnectNativeSource, connectPublic!: PublicConnection;
    let turn: Promise<void> | undefined, witness: Promise<void> | undefined;
    const services = runtimeServices(stateDir);
    const runtime = createConversationRuntime(
      {
        ...services,
        portalBaseUrl: "https://example.com",
        models: MikanModels.create({ modelsJsonPath: join(root, "models.json") }),
        runnerFactory: async () => ({
          compact: async () => {
            throw Error("unexpected compact");
          },
          dispose: async () => {},
          syncChatHistory: async () => {},
          run: async (message, reply, info) => {
            if (lifecycle) {
              if (kind.startsWith("row 35")) {
                expect(posts).not.toHaveBeenCalled();
                await vi.waitFor(
                  () => expect(effects.mock.calls.filter(([v]) => v === "typing")).toHaveLength(2),
                  { timeout: 9000 },
                );
              }
              await presentPrivateTool(
                reply,
                id,
                kind.startsWith("row 23") || kind.startsWith("row 32") || kind.startsWith("row 35")
                  ? (completed) => {
                      const displays = posts.mock.calls
                        .map(([m]) => m)
                        .filter((m) => JSON.stringify(m).includes("Fixture display"));
                      expect(displays).toHaveLength(completed ? 2 : 0);
                      if (completed) {
                        for (const [index, m] of displays.entries()) {
                          expect(m.channel).toBe(id);
                          const text =
                            index === 0
                              ? "_Fixture display one_"
                              : "_Fixture display two [REDACTED]_";
                          if (platform === "slack") {
                            expect(m.thread_ts).toBe("12.1");
                            expect(JSON.stringify(m.blocks)).toContain(text);
                          } else expect(m.text).toBe(text);
                        }
                        expect(JSON.stringify(posts.mock.calls)).not.toContain(
                          "oct_SYNTHETIC_ONLY",
                        );
                        const output = stdout.mock.calls.flat().join("\n");
                        expect(output).toContain("💭 Thinking");
                        expect(output).not.toContain("oct_SYNTHETIC_ONLY");
                      }
                    }
                  : undefined,
                channelTools,
              );
              if (kind.startsWith("row 32"))
                await vi.waitFor(
                  () =>
                    expect(
                      effects.mock.calls.filter(([effect]) => effect === "typing"),
                    ).toHaveLength(2),
                  { timeout: 5000 },
                );
              const final = kind.startsWith("row 25")
                ? `Report for <@alice> in <#${info.channels.find((c) => c.name === "reports")?.id}>`
                : kind.startsWith("row 27")
                  ? "Report paragraph.\n".repeat(2800) + "Report ends here"
                  : "Report ready";
              await reply.replaceResponse(final, {
                final: true,
                suggestions: ["Show details"],
              });
              return { stopReason: "stop" };
            }
            if (streaming) {
              await reply.respondDiagnostic("Bearer private-thinking-canary");
              if (phases) await reply.replaceResponse("Working on the request…");
              await reply.respond("Inspecting the report. " + canary.slice(0, 15));
              await reply.respond(canary.slice(15) + "\n");
              await reply.replaceResponse("✓ Checked report\nReading the summary. " + canary);
              await gate;
              await reply.replaceResponse("Report ready. " + canary, { final: true });
              return { stopReason: "stop" };
            }
            witness = readPromptFile({
              message,
              own,
              other,
              bytes,
              manager,
              recordReadiness: journal.recordComputerReadiness,
            });
            await witness;
            return { stopReason: "stop" };
          },
        }),
      },
      (install) => {
        connectLive = (source) => {
          native = { ...source, evidence: snapshots.nativeIngress(source.evidence) };
          const identity = createIdentity({
            evidence: native.evidence,
            hostRecords: journal.facts,
            clock: Date.now,
          });
          return install({
            ...identity,
            source: native,
            journal,
            queue: (commit) => {
              turn = commit();
              void turn.catch(() => {});
            },
          });
        };
      },
      (install) => {
        connectPublic = (source) => {
          const bind = install(
            snapshots.nativeIngress(source.lookup),
            journal.claimPublic,
            snapshots.officeRecords,
            journal.publicFailure,
          );
          return (actual) => {
            const commit = bind(actual);
            return () => (turn = commit());
          };
        };
      },
    );
    onTestFinished(() => runtime.shutdown());
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).endsWith("/assistant.threads.setStatus")) {
        effects("typing");
        return Response.json({ ok: true });
      }
      expect(String(url).endsWith("/" + name)).toBe(true);
      return new Response(new Uint8Array(bytes));
    });
    onTestFinished(() => fetch.mockRestore());
    let retireAfterLookup: (() => Promise<void>) | undefined;
    const bot = await adapters[platform](
      {
        handler: runtime,
        snapshots,
        stateDir,
        connectLive,
        connectPublic,
        thread,
        command: admin ? "/admin" : undefined,
        rejectButtons: kind.startsWith("row 27"),
        onEffect: effects,
        beforeReplyLookup: async () => retireAfterLookup?.(),
        onStream: streams,
        loseStreamClose: kind.includes("ambiguous stream close"),
        onPost: posts,
        onUpdate: updates,
        receiptReads: journal.slackReceiptReads({
          active: runtime.isRunning.bind(runtime),
          historyExists: SessionStore.historyExists,
          receiptSubmission: SessionStore.receiptSubmission,
        }),
      },
      id,
      dm,
      name,
    );
    if (kind === "retired DM create") {
      const dest = await native?.recovery?.locate(id, null, "11");
      expect(dest).toBeDefined();
      if (platform === "discord") retireAfterLookup = () => bot.stop();
      else await bot.stop();
      await dest!.reply("fixture reply").catch(() => {});
      expect(posts).not.toHaveBeenCalled();
      return;
    }
    onTestFinished(() => bot.stop());
    if (platform === "slack")
      await publicOccurrenceFixture(() => true, snapshots, "TACME").receipt("C-public", "1")();
    await bot.deliver();
    await vi.waitFor(() => expect(turn).toBeDefined());
    if (admin) {
      await turn;
      expect(posts).toHaveBeenCalledOnce();
      const [{ channel, text }] = posts.mock.calls[0]!;
      expect(channel).toBe(id);
      const token = new URL(text).searchParams.get("token");
      expect(services.adminTokenStore.peek(token ?? "")).toMatchObject({
        platform: "slack",
        platformUserId: "U-fixture",
        conversationId: id,
      });
      return;
    }
    if (streaming) {
      try {
        await vi.waitFor(() =>
          expect(
            updates.mock.calls.some(([m]) =>
              m.text?.includes(phases ? "Working on the request…" : "✓ Checked report"),
            ),
          ).toBe(true),
        );
        if (!phases) {
          expect(updates.mock.calls.map(([m]) => m.text)).toContain(
            "✓ Checked report\nReading the summary. [SECRET:OPENAI_API_KEY]",
          );
          expect(JSON.stringify([...posts.mock.calls, ...updates.mock.calls])).not.toContain(
            canary.slice(0, 15),
          );
        }
        expect(posts.mock.calls.some(([m]) => m.channel === id)).toBe(true);
        expect(JSON.stringify([...posts.mock.calls, ...updates.mock.calls])).not.toContain(
          "private-thinking-canary",
        );
      } finally {
        release();
      }
      await turn;
      expect(posts).toHaveBeenCalledOnce();
      expect(updates.mock.lastCall?.[0]).toMatchObject({
        channel: id,
        ts: platform === "slack" ? "12.1" : "12",
        text: "Report ready. [SECRET:OPENAI_API_KEY]",
      });
      return;
    }
    if (lifecycle) {
      await turn;
      const writes = [...posts.mock.calls, ...updates.mock.calls].map(([m]) => m);
      if (channelTools || kind.startsWith("row 23") || kind.startsWith("row 32")) {
        const content = JSON.stringify([...writes, ...streams.mock.calls]);
        const label = "Inspect report [REDACTED] https://example.com/admin?token=[link]";
        if (channelTools) {
          const diagnostic = writes.find((m) => m.text?.includes("Stopped: run budget exceeded"));
          expect(diagnostic?.channel).toBe(id);
          expect.soft(diagnostic?.text).toContain(`${label} (read): 6s, failed`);
          expect
            .soft(diagnostic?.text)
            .toContain("Still running when stopped: Review totals [REDACTED] [link] (read)");
          expect.soft(diagnostic?.text).toContain("Still running when stopped: ls (ls)");
        }
        expect(content).toContain(`• ${label}`);
        if (!channelTools) {
          for (const expected of [`✓ ${label}`, "• ls", "• Review totals", "Inspecting report"])
            expect.soft(content).toContain(expected);
        }
        for (const hidden of [
          "oct_FIXTURE",
          "mikan_link_a1b2",
          "mikan_link_b2c3",
          "oct_RUNNING",
          "fixture-private-argument",
          "fixture-private-result",
        ]) {
          expect.soft(content).not.toContain(hidden);
          expect.soft(stdout.mock.calls.flat().join("\n")).not.toContain(hidden);
        }
        expect(stdout.mock.calls.flat().join("\n")).not.toContain("Inspect report");
        expect(stdout.mock.calls.flat().join("\n")).not.toContain("Review totals");
        if (platform === "slack" || channelTools) return;
      }
      if (kind.includes("ambiguous stream close")) {
        expect(effects.mock.calls.flat().filter((v) => v === "chat.stopStream")).toHaveLength(1);
        expect(posts).not.toHaveBeenCalled();
        expect(updates).not.toHaveBeenCalled();
        return;
      }
      if (kind.startsWith("row 24")) {
        for (const method of ["chat.startStream", "chat.appendStream", "chat.stopStream"])
          expect.soft(effects.mock.calls.flat()).toContain(method);
        return;
      }
      if (kind.startsWith("row 25")) {
        const payload = JSON.stringify(writes);
        for (const rendered of ["<@UPEER>", "<#CPUBLIC", "suggested_reply_1", "Show details"])
          expect.soft(payload).toContain(rendered);
        return;
      }
      if (kind.startsWith("row 27")) {
        expect.soft(effects.mock.calls.flat()).toContain("button rejection");
        expect
          .soft(
            posts.mock.calls.some(
              ([m]) =>
                m.channel === id &&
                m.thread_ts === thread &&
                JSON.stringify(m.blocks)?.includes("Report ends here"),
            ),
          )
          .toBe(true);
        return;
      }
      expect.soft(effects.mock.calls.flat()).toContain("typing");
      expect.soft(effects.mock.calls.flat()).toContain("reaction");
      if (platform === "telegram")
        expect(effects.mock.calls.flat()).toContain("suggestion keyboard");
      if (platform !== "slack") expect(updates.mock.calls.length).toBeGreaterThan(0);
      return;
    }
    if (blocked) await turn?.catch(() => {});
    else await turn;
    if (blocked) {
      expect(witness).toBeDefined();
      await expect(witness).rejects.toThrow();
      expect(
        posts.mock.calls.map(([m]) => ({ channel: m.channel, thread: m.thread_ts, text: m.text })),
      ).toEqual([
        {
          channel: id,
          thread,
          text: "This conversation's computer needs maintenance by the operator before it can run. Tell the operator which platform you used and when this happened.",
        },
      ]);
      const doctor = new DatabaseSync(join(stateDir, "journal.sqlite"), { readOnly: true });
      try {
        expect(
          doctor.prepare("SELECT platform,conversation,purpose FROM blocked_computers").all(),
        ).toEqual([{ platform: "slack", conversation: id, purpose: "run" }]);
      } finally {
        doctor.close();
      }
      return;
    }
    expect(witness).toBeDefined();
    await witness;
  });
