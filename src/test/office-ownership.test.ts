import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createOfficeAddress, officesNotOwnedBy } from "../office/index.js";
import type { Office } from "../office/types.js";
import { createWorkspace } from "./workspace-fixture.js";

let root: string;
let offices: Office[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mikan-office-owner-"));
  const workspace = createWorkspace({
    root: join(root, "workspace"),
    stateDir: join(root, "state"),
  });
  offices = ["C1", "C2"].map((id) => workspace.office(createOfficeAddress("slack", id)));
  offices[0]!.ensure();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("lists existing office directories another user owns, and skips missing ones", () => {
  const owner = statSync(offices[0]!.dir).uid;
  expect(officesNotOwnedBy(offices, owner)).toEqual([]);
  expect(officesNotOwnedBy(offices, owner + 1)).toEqual([offices[0]!.dir]);
});
