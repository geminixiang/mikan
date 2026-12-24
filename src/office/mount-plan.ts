import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import type { ConversationKind, Office, OfficeAddress, Workspace } from "./types.js";
import { loadOfficeVisibilityOverride } from "../settings/index.js";
const roots = Object.freeze({ runtimeWorkspaceRoot: "/workspace", runtimeSharedRoot: "/shared" });
export function publicSnapshotMount(key: string, source: string, conversationId: string) {
  return Object.freeze({
    source,
    target: `${roots.runtimeSharedRoot}/public/${key}`,
    conversationId,
    readOnly: true as const,
  });
}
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
  snapshots?: {
    restrictPersonalGit: boolean;
    current(): boolean;
    mounts: readonly { source: string; target: string; readOnly: true; conversationId: string }[];
  },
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
    const visibilityOverride = loadOfficeVisibilityOverride(office);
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
    for (const snapshot of snapshots?.mounts ?? []) pin(snapshot.source, true);
    const plan = Object.freeze({
      address: office.address,
      key: office.key,
      roots,
      kind,
      personalGitRestrictedBySnapshots:
        kind === "direct" &&
        (snapshots?.restrictPersonalGit === true || !!snapshots?.mounts.length),
      officeMounts: mounts,
      mounts: Object.freeze([
        ...mounts,
        ...(snapshots?.mounts ?? []).map(({ source, target }) =>
          Object.freeze({ source, target, readOnly: true }),
        ),
      ]),
      readableConversationIds: Object.freeze([
        address.conversationId,
        ...(snapshots?.mounts ?? []).map((s) => s.conversationId),
      ]),
    });
    let selected: typeof plan | undefined;
    return {
      close,
      materialize() {
        const current = snapshots?.current() ?? true;
        if (loadOfficeVisibilityOverride(office) !== visibilityOverride)
          throw new Error("Stale workspace projection");
        checkPinnedSources(held);
        if (!current && (kind !== "direct" || selected === plan))
          throw new Error("Stale public projection");
        return (selected ??= current
          ? plan
          : Object.freeze({
              ...plan,
              mounts,
              readableConversationIds: Object.freeze([address.conversationId]),
            }));
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
