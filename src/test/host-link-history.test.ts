import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { openHostLinkTokens } from "../infrastructure/host-link-tokens.js";
import { InMemoryAdminTokenStore } from "../adapters/web/admin/portal.js";
import { InMemoryDesktopTokenStore } from "../adapters/web/desktop/index.js";
import { InMemorySessionViewTokenStore } from "../adapters/web/session-view/portal.js";
import { enrollmentPages } from "../vault/enrollment-pages.js";
import { appendOfficeLog } from "../office/log.js";
import { bindInspectSession } from "../runtime/session-inspection.js";
import { SessionStore } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";

test("every link issuer registers before delivery; restarted Office writes redact tokens even outside URLs", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "office-link-registry-"));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const first = openHostLinkTokens(stateDir);
  const root = join(stateDir, "work");
  const address = { platform: "slack", conversationId: "D1" } as const;
  const office = createWorkspace({ root, stateDir, redactHistory: first.redact }).office(address);
  const principal = { ...address, platformUserId: "U1" };
  const admin = new InMemoryAdminTokenStore(first.issue).create(principal).token;
  const desktop = await new InMemoryDesktopTokenStore(first.issue).bindLaunch(
    async () => office.key,
    { start: async () => "ready" },
  )(undefined);
  if (typeof desktop === "string") throw Error("expected desktop");
  const session = new InMemorySessionViewTokenStore(first.issue, (verify) =>
    bindInspectSession(SessionStore.connectVerifiedViewers(verify)),
  ).create({ ...principal, office, sessionKey: "D1" }).token;
  const pages = enrollmentPages("https://example.com", Date.now, first.issue);
  const enroll = new URL(
    pages.issue({
      apiKey: false,
      isCurrent: () => true,
      expiresAt: Date.now() + 10000,
      redeem: async () => new Response(),
    }),
  ).pathname.slice("/enroll/".length);
  pages.clear();
  first.close();
  const next = openHostLinkTokens(stateDir);
  try {
    const target = createWorkspace({ root, stateDir, redactHistory: next.redact }).office(address);
    const tokens = [admin, desktop.token, session, enroll];
    const unissued = "mikan_link_" + "0".repeat(64);
    appendOfficeLog(target, { text: tokens.join("") + unissued, suggestions: tokens });
    const line = readFileSync(target.logPath, "utf8");
    expect(JSON.parse(line)).toEqual({
      text: "[link]".repeat(tokens.length) + unissued,
      suggestions: tokens.map(() => "[link]"),
    });
    const fingerprints = readFileSync(join(stateDir, "issued-link-digests"), "utf8");
    for (const token of tokens) expect(fingerprints).not.toContain(token);
  } finally {
    next.close();
  }
});
