import { afterEach, expect, test, vi } from "vitest";
import { InMemoryAdminTokenStore } from "../adapters/web/admin/portal.js";
import * as log from "../log.js";

const principal = { platform: "slack", platformUserId: "U1", conversationId: "D1" } as const;

function observeLinkOpenings() {
  const info = vi.spyOn(log, "logInfo").mockImplementation(() => {});
  return () =>
    info.mock.calls.filter(([message]) => message === "Portal link opened: admin").length;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("replacing an open Admin link drops its once-per-link opening history", () => {
  const openings = observeLinkOpenings();
  const issue = vi
    .fn(() => "first-link")
    .mockReturnValueOnce("first-link")
    .mockReturnValueOnce("next-link");
  const store = new InMemoryAdminTokenStore(issue);
  const first = store.create(principal);
  expect(store.peek(first.token)).toBe(first);
  expect(store.peek(first.token)).toBe(first);
  expect(openings()).toBe(1);

  store.create(principal);
  expect(store.peek(first.token)).toBeUndefined();
  const fresh = store.create(principal);
  expect(store.peek(fresh.token)).toBe(fresh);
  expect(openings()).toBe(2);
});

test.each(["consume", "expired consume", "purge"])(
  "%s releases the opening history",
  (operation) => {
    const openings = observeLinkOpenings();
    vi.useFakeTimers();
    const store = new InMemoryAdminTokenStore(() => "reusable-link");
    const first = store.create(principal);
    expect(store.peek(first.token)).toBe(first);
    if (operation !== "consume") vi.setSystemTime(first.expiresAt + 1);

    if (operation === "purge") store.purge();
    else expect(store.consume(first.token)).toBe(operation === "consume" ? first : undefined);
    expect(store.peek(first.token)).toBeUndefined();

    const fresh = store.create(principal);
    expect(store.peek(fresh.token)).toBe(fresh);
    expect(openings()).toBe(2);
  },
);
