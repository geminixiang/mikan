import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import type { ConversationKind, Office, OfficeAddress, Workspace } from "./types.js";
const roots = Object.freeze({ runtimeWorkspaceRoot: "/workspace", runtimeSharedRoot: "/shared" });
function officeMountEntries(office: Office) {
  return Object.freeze([
    Object.freeze({ source: office.dir, target: roots.runtimeWorkspaceRoot, readOnly: false }),
    Object.freeze({
      source: office.workspace.memoryPath,
      target: `${roots.runtimeSharedRoot}/MEMORY.md`,
      readOnly: true,
    }),
    Object.freeze({
      source: office.workspace.skillsDir,
      target: `${roots.runtimeSharedRoot}/skills`,
      readOnly: true,
    }),
  ]);
}

function checkPinnedSources(held: readonly { path: string; fd: number }[]) {
  if (!held.length) throw new Error("Closed projection");
  for (const { path, fd } of held) {
    const current = lstatSync(path);
    const expected = fstatSync(fd);
    if (
      current.dev !== expected.dev ||
      current.ino !== expected.ino ||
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
  permitsPersonalGit: () => boolean = () => true,
) {
  const held: { path: string; fd: number }[] = [];
  function pin(path: string, directory: boolean) {
    const fd = openSync(
      path,
      constants.O_NOFOLLOW |
        constants.O_RDONLY |
        constants.O_NONBLOCK |
        (directory ? constants.O_DIRECTORY : 0),
    );
    held.push({ path, fd });
    const stat = fstatSync(fd);
    if (
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o022 ||
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
    )
      throw new Error("Unsafe projection source");
  }
  const close = () => {
    for (const { fd } of held.splice(0)) closeSync(fd);
  };
  try {
    pin(workspace.root, true);
    const office = workspace.office(address);
    office.ensure();
    pin(office.dir, true);
    try {
      closeSync(
        openSync(
          workspace.memoryPath,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
          0o600,
        ),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    pin(workspace.memoryPath, false);
    try {
      mkdirSync(workspace.skillsDir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    pin(workspace.skillsDir, true);
    const mounts = officeMountEntries(office);
    const plan = Object.freeze({
      address: office.address,
      key: office.key,
      roots,
      kind,
      personalGitRestricted: kind === "direct" && !permitsPersonalGit(),
      mounts,
      readableConversationIds: Object.freeze([address.conversationId]),
    });
    return {
      close,
      materialize() {
        checkPinnedSources(held);
        if (kind === "direct" && !plan.personalGitRestricted && !permitsPersonalGit())
          throw new Error("Stale workspace projection");
        return plan;
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
