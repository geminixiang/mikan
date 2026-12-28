import * as disk from "../infrastructure/directory-descriptor.js";
import { pinPaths } from "./descriptors.js";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import type { ConversationKind, Office, OfficeAddress, Workspace } from "./types.js";
const roots = Object.freeze({ runtimeWorkspaceRoot: "/workspace", runtimeSharedRoot: "/shared" });
function officeMountEntries(office: Office) {
  const shared = (source: string, name: string) =>
    Object.freeze({ source, target: `${roots.runtimeSharedRoot}/${name}`, readOnly: true });
  return Object.freeze([
    Object.freeze({ source: office.dir, target: roots.runtimeWorkspaceRoot, readOnly: false }),
    shared(office.workspace.memoryPath, "MEMORY.md"),
    shared(office.workspace.skillsDir, "skills"),
  ]);
}

function checkPinnedSources(held: readonly { path: string; fd: number }[]) {
  if (!held.length) throw new Error("Closed projection");
  for (const { path, fd } of held) {
    const current = lstatSync(path);
    const expected = fstatSync(fd);
    if (
      !disk.sameInode(current, expected) ||
      expected.mode & 0o022 ||
      expected.uid !== process.getuid?.() ||
      (!expected.isDirectory() && expected.nlink !== 1)
    )
      throw new Error("Stale workspace projection");
  }
}

export function pinWorkspaceMounts(
  workspace: Workspace,
  { address, kind }: { address: OfficeAddress; kind: ConversationKind | undefined },
) {
  return pinPaths((held, close) => {
    function pin(path: string, sourceType: "directory" | "file") {
      const fd = disk.openReader(path, sourceType);
      held.push({ path, fd });
      if (!disk.safeStateEntry(fstatSync(fd), sourceType))
        throw new Error("Unsafe projection source");
    }
    pin(workspace.root, "directory");
    const office = workspace.office(address);
    office.ensure();
    pin(office.dir, "directory");
    const create = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY;
    disk.createIfMissing(() => closeSync(openSync(workspace.memoryPath, create, 0o600)));
    pin(workspace.memoryPath, "file");
    disk.createIfMissing(() => mkdirSync(workspace.skillsDir, { mode: 0o700 }));
    pin(workspace.skillsDir, "directory");
    const mounts = officeMountEntries(office);
    const plan = Object.freeze({
      address: office.address,
      key: office.key,
      roots,
      kind,
      mounts,
      readableConversationIds: Object.freeze([address.conversationId]),
    });
    return {
      close,
      materialize() {
        checkPinnedSources(held);
        return plan;
      },
    };
  });
}
