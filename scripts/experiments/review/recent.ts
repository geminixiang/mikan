import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, onTestFinished } from "vitest";
import { createWorkspace } from "./workspace-fixture.js";
import { officeInstallations } from "../office/installations.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { historyReader } from "./fixtures/history-reader.js";
import { setSlackConversationAutoReply } from "../settings/index.js";

test("synthetic recent bench", async () => {
  const root = mkdtempSync(join(tmpdir(), "bench-chat-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: join(root, "work"), stateDir: join(root, "state") });
  const registry = officeInstallations(workspace, installSessionStorage);
  const office = workspace.office({ platform: "slack", conversationId: "C1" });
  office.ensure();
  setSlackConversationAutoReply(office, "jev");
  const body =
    Array.from({ length: 30000 }, (_, i) =>
      JSON.stringify({
        ts: String(1000 + i),
        date: "2026-03-04T11:30:45Z",
        user: "U1",
        displayName: "A",
        text: "sample ".repeat(30),
        isMessagingBot: false,
        threadTs: i % 4 === 1 ? "topic" : undefined,
      }),
    ).join("\n") + "\n";
  console.log(process.version, Buffer.byteLength(body));
  writeFileSync(office.logPath, body);
  const reader = historyReader(office);
  async function bench(name: string, fn: () => Promise<unknown>, n = 9) {
    const times = [];
    for (let i = 0; i < n + 2; i++) {
      const start = performance.now();
      await fn();
      if (i >= 2) times.push(performance.now() - start);
    }
    console.log(name, times.toSorted((a, b) => a - b).at((n - 1) / 2));
  }
  for (const thread of [undefined, "topic", "missing"]) {
    const receipt = {
      installation: "install",
      channel: "C1",
      ts: "90000",
      thread,
      text: "now",
      files: [],
      user: "U1",
      bot: false,
    };
    const enter = registry.installSlackIntake(() => receipt);
    await enter({}, async (scope) => {
      expect(scope.routing.autoReply).toBe("jev");
      expect(scope.readRecent()).toHaveLength(thread === "missing" ? 0 : 12);
      await bench("recent " + (thread ?? "top"), async () => scope.readRecent());
    });
  }
  await bench("read 5", () => reader.read({ offset: 0, limit: 5 }), 5);
  await bench("read all", () => reader.read({ offset: 0, limit: Number.MAX_SAFE_INTEGER }), 5);
}, 15000);
