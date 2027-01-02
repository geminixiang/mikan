import { expect, test, vi } from "vitest";
import { SessionStore } from "../sessions/session-store.js";

test.each(["registration", "interruption"] as const)(
  "a forged storage handle cannot supply a path for %s",
  async (operation) => {
    const pathRead = vi.fn(() => {
      throw new Error("read caller-selected sessionsPath");
    });
    const run = vi.fn(async () => {});
    const forged = Object.defineProperty({}, "sessionsPath", { get: pathRead });
    const attempted =
      operation === "registration"
        ? Reflect.apply(SessionStore.engineRegistration, SessionStore, [forged, "dm"])
        : Reflect.apply(SessionStore.whileCheckingInterruption, SessionStore, [forged, run]);
    await expect(attempted).rejects.toThrow("Session storage is outside the admitted work");
    expect(pathRead).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  },
);
