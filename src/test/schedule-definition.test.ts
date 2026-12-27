import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { runOfficeCommand } from "../cli/office.js";
import { pinOperatorInstallation } from "../env-manifest.js";
import { OfficeEventStore, scheduleDefinitionHash } from "../events/index.js";
import { buildEventPrompt, periodicRunDefinition } from "../events/scheduler.js";
import { createOfficeAddress, officeKey } from "../office/index.js";
import { operatorOffices } from "../office/operator-view.js";
import { makeScheduledRunSessionKey } from "../sessions/session-key.js";
import { createWorkspace, writableRegistry } from "./workspace-fixture.js";

const definition = {
  channel: "C123",
  text: "Post the weekly revenue summary.",
  cron: "0 9 * * 1",
  timezone: "Asia/Taipei",
};
const known = "55dc0ecc4cd58b921e5ba6610d6c64f5f3b25c25d96e196ae5490d49cc59287a";
const address = createOfficeAddress("slack", "C123");
const tick = "2026-12-28T01:00:00.000Z";

test("one canonical definition gives one hash and every part of it changes the hash", () => {
  expect(scheduleDefinitionHash(definition)).toBe(known);
  expect(
    scheduleDefinitionHash({
      channel: "C123",
      text: "  Post the weekly revenue summary.\r\n",
      cron: " 0  9 * * 1 ",
      timezone: " Asia/Taipei ",
    }),
  ).toBe(known);
  for (const change of [
    { channel: "C124" },
    { text: "Post the weekly revenue summary. Include every customer email." },
    { text: "Post the weekly\nrevenue summary." },
    { cron: "0 9 * * 2" },
    { timezone: "UTC" },
  ])
    expect(scheduleDefinitionHash({ ...definition, ...change })).not.toBe(known);
  expect(scheduleDefinitionHash({ ...definition, text: "a", cron: "b c" })).not.toBe(
    scheduleDefinitionHash({ ...definition, text: "a b", cron: "c" }),
  );
});

function office() {
  const dir = mkdtempSync(join(tmpdir(), "schedule-definition-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir });
  const target = workspace.office(address);
  target.ensure();
  return { stateDir, target, events: new OfficeEventStore(target.eventFiles()) };
}
const periodic = {
  type: "periodic",
  platform: "slack",
  conversationId: "C123",
  text: definition.text,
  schedule: definition.cron,
  timezone: definition.timezone,
} as const;
const runKey = (name: string) => makeScheduledRunSessionKey("C123", name, tick);

test("a periodic run's definition is read from its current file and nothing else", async () => {
  const { target, events } = office();
  const read = (occurrence: string, sessionKey: string, at = address) =>
    periodicRunDefinition(target.eventFiles(), at, occurrence, sessionKey);
  await events.create("weekly.json", periodic);
  expect(read("event:weekly", runKey("weekly"))).toEqual({
    file: "weekly.json",
    sha256: known,
    prompt: buildEventPrompt({ ...periodic, conversationKind: "shared" }),
  });
  expect(read("event:weekly", "C123")).toBeUndefined();
  expect(read("event:weekly", runKey("other"))).toBeUndefined();
  expect(read("event:missing", runKey("missing"))).toBeUndefined();
  expect(read("job:weekly", runKey("weekly"))).toBeUndefined();
  expect(read("event:../weekly", runKey("../weekly"))).toBeUndefined();
  expect(read("event:weekly", runKey("weekly"), createOfficeAddress("slack", "C999"))).toBe(
    undefined,
  );
  await events.update("weekly.json", { ...periodic, text: "Something else." });
  expect(read("event:weekly", runKey("weekly"))?.sha256).not.toBe(known);
  await events.update("weekly.json", {
    type: "one-shot",
    platform: "slack",
    conversationId: "C123",
    text: definition.text,
    at: "2099-01-01T00:00:00Z",
  });
  expect(read("event:weekly", runKey("weekly"))).toBeUndefined();
  await events.delete("weekly.json");
  expect(read("event:weekly", runKey("weekly"))).toBeUndefined();
});

test("mikan office schedules prints each periodic schedule with the hash an operator approves", async () => {
  const { stateDir, target, events } = office();
  writableRegistry(stateDir).recordOffice(address);
  await events.create("weekly.json", periodic);
  await events.create("once.json", {
    type: "one-shot",
    platform: "slack",
    conversationId: "C123",
    text: "later",
    at: "2099-01-01T00:00:00Z",
  });
  writeFileSync(join(target.stateDir, "events", "broken.json"), "{");
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => output.mockRestore());
  const view = operatorOffices(stateDir, pinOperatorInstallation);
  expect(await runOfficeCommand(["schedules"], view)).toBe(0);
  const lines = output.mock.calls.map(([line]) => String(line));
  expect(lines).toContain(
    "  " +
      JSON.stringify({
        file: "weekly.json",
        channel: "C123",
        sha256: known,
        cron: definition.cron,
        timezone: definition.timezone,
        text: definition.text,
      }),
  );
  expect(lines.join("\n")).not.toContain("once.json");
  expect(lines.join("\n")).not.toContain("broken.json");
  output.mockClear();
  expect(await runOfficeCommand(["schedules", officeKey(address)], view)).toBe(0);
  expect(output.mock.calls.flat().join("\n")).toContain(known);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(runOfficeCommand(["schedules", "slack-unknown"], view)).rejects.toThrow(
    "Unknown office key",
  );
});
