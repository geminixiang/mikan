import { mkdtempSync, rmSync } from "node:fs";
import { registeredScheduleFiles } from "./fixtures/registered-schedule-files.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "vitest";
import { installSessionStorage, SessionStore } from "../sessions/session-store.js";
import { storedOfficeRecords, type OfficeScope } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";

test("personal schedule storage cannot publish from office coordinates alone", () => {
  const root = mkdtempSync(join(tmpdir(), "mikan-schedule-selector-"));
  try {
    const storage = registeredScheduleFiles(root);
    expect(storage).not.toHaveProperty("register");
    const record = Object.freeze({});
    const office = { platform: "slack" as const, conversationId: "dm-a" };
    const files = storage((handle) =>
      handle === record
        ? { office, owner: "a", peer: "a", installation: "not-the-registered-installation" }
        : undefined,
    );
    const timing = { text: "reminder", at: "2099-01-01T00:00:00Z" };
    expect(() => files.register(Object.freeze({}), timing)).toThrow();
    expect(() => files.register(record, timing)).toThrow();
    expect(files.recover().size).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["job", "schedule"])(
  "%s registration after parent exit opens only its child office",
  async (kind) => {
    const root = mkdtempSync(join(tmpdir(), "mikan-registered-office-"));
    const journal = startTurnJournal(
      join(root, "run.sqlite"),
      storedOfficeRecords(root, installSessionStorage),
      undefined,
      undefined,
      { connectSchedules: registeredScheduleFiles(root, "acme", ["dm-a", "dm-b"]) },
    );
    try {
      for (const id of ["a", "b"]) {
        const parent = journal.start({
          platform: "slack",
          installation: "acme",
          privateOfficeId: `dm-${id}`,
          privatePeerId: id,
          ownerUserId: id,
          occurrenceId: `original-${id}`,
          replyThreadId: null,
          encodedCause: "fixture",
        })!;
        if (kind === "job") {
          const completion = parent.registerJob("check inventory")!;
          parent.settle();
          expect(completion.complete({ status: "exited", exitCode: 0 })).toBe(true);
        } else {
          parent.registerOnce({
            text: "/new",
            at: new Date(Date.now() - 1000).toISOString(),
          });
          parent.settle();
        }
      }
      const children =
        kind === "job"
          ? journal.acceptCompletedJobs()
          : journal.acceptDueFires().map((f) => f.start()!);
      expect(children).toHaveLength(2);
      const [a, b] = children.toSorted((l, r) =>
        l.anchor.privateOfficeId.localeCompare(r.anchor.privateOfficeId),
      );
      let foreign!: OfficeScope;
      let finish!: () => void;
      const checked = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const task = a!.withOffice(async (scope) => {
        expect(scope.officeView().address.conversationId).toBe("dm-a");
        expect(scope.workspaceProjection()).toBe(scope.workspaceProjection());
        foreign = scope;
        await checked;
      });

      try {
        await b!.withOffice((scope) => {
          expect(scope.officeView().address.conversationId).toBe("dm-b");
          expect(() => SessionStore.bindReset(scope.sessionStorage(), "dm-b")).toThrow(
            "No reset admission",
          );
          expect(Reflect.ownKeys(scope.workspaceProjection())).toEqual([]);
          expect(() => foreign.officeView()).toThrow();
          expect(() => foreign.workspaceProjection()).toThrow();
        });
      } finally {
        finish();
        await task;
      }
    } finally {
      journal.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
