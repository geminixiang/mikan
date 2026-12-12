import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { publicOfficeSnapshots } from "../office/public-snapshots.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";

interface Facts {
  channel: string;
  installation: string;
  direct: boolean;
}

function receipts() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "receipt-office-")));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const workspace = createWorkspace({
    root: join(base, "workspace"),
    stateDir: join(base, "state"),
  });
  const facts = new WeakMap<object, Facts>();
  const open = publicOfficeSnapshots(workspace, installSessionStorage).installDiscordOffice(
    (actual) => facts.get(actual),
  );
  const receipt = (value: Facts) => {
    const actual = Object.freeze({});
    facts.set(actual, value);
    return actual;
  };
  return { workspace, open, receipt };
}

test("owner clicks can use an existing DM registration, never establish or replace one", () => {
  const { workspace } = receipts();
  const snapshots = publicOfficeSnapshots(workspace, installSessionStorage);
  const original = {
    office: { platform: "slack", conversationId: "D1" },
    kind: "direct",
    origin: "own_message",
    occurrence: "message",
    peer: "owner",
    user: "owner",
    installation: "original",
  };
  const click = {
    ...original,
    origin: "owner_action",
    occurrence: "tap",
    click: { channel: "D1", message: "posted", actionId: "approve", value: "nonce" },
  };
  const ingress = (facts: typeof original) => snapshots.nativeIngress(() => facts)({});
  expect(ingress({ ...click, installation: "foreign" })).toBeUndefined();
  expect(ingress(original)).toBe(original);
  expect(ingress({ ...click, installation: "foreign" })).toBeUndefined();
  expect(ingress({ ...click, user: "other" })).toBeUndefined();
  expect(ingress({ ...click, origin: "platform_action" })).toBeUndefined();
  expect(ingress(click)).toBe(click);
});

test("a receipt opens only its own office, bound to its installation", async () => {
  const { workspace, open, receipt } = receipts();
  const office = open(receipt({ channel: "C1", installation: "BOT", direct: false }))!;
  office.logResponse({ text: "answer", ts: "100" });
  const log = workspace.office({ platform: "discord", conversationId: "C1" }).logPath;
  expect(readFileSync(log, "utf8")).toContain('"text":"answer"');
  expect(existsSync(workspace.office({ platform: "discord", conversationId: "C2" }).logPath)).toBe(
    false,
  );

  expect(open(receipt({ channel: "C1", installation: "OTHER", direct: false }))).toBeUndefined();
  expect(open(receipt({ channel: "C1", installation: "BOT", direct: true }))).toBeUndefined();
  expect(open(Object.freeze({}))).toBeUndefined();
  const takesNoAddress = office.logResponse as (entry: object, office: unknown) => void;
  takesNoAddress({ text: "still C1", ts: "101" }, { conversationId: "C2" });
  expect(existsSync(workspace.office({ platform: "discord", conversationId: "C2" }).logPath)).toBe(
    false,
  );
});
