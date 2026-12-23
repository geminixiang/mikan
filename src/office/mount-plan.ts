import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { ConversationKind, Office, OfficeAddress, Workspace } from "./types.js";
import { loadOfficeVisibilityOverride } from "../settings/index.js";
const guestWorkspacePath = (segment: string) => `/workspace/${segment}`;
export function publicSnapshotMount(key: string, source: string, conversationId: string) {
  return Object.freeze({
    source,
    target: guestWorkspacePath(`public/${key}`),
    conversationId,
    readOnly: true as const,
  });
}
function officeMountEntries(office: Office) {
  return Object.freeze([
    Object.freeze({ source: office.dir, target: guestWorkspacePath(office.key), readOnly: false }),
    Object.freeze({
      source: office.workspace.memoryPath,
      target: guestWorkspacePath("MEMORY.md"),
      readOnly: true,
    }),
    Object.freeze({
      source: office.workspace.skillsDir,
      target: guestWorkspacePath("skills"),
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

interface MountRegistration {
  address: OfficeAddress;
  kind: ConversationKind | undefined;
  computerId?: string;
}
function workspaceMounts(
  office: Office,
  computerId: string | undefined,
  pin: (path: string, directory: boolean) => void,
) {
  const { workspace } = office;
  if (computerId !== undefined) {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(computerId))
      throw new Error("Invalid personal computer admission");
    const key = `personal-${computerId}`;
    const source = join(workspace.root, key);
    try {
      mkdirSync(source, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    pin(source, true);
    return Object.freeze([
      Object.freeze({ source, target: guestWorkspacePath(key), readOnly: false }),
    ]);
  }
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
  return officeMountEntries(office);
}

export function pinWorkspaceMounts(
  workspace: Workspace,
  { address, kind, computerId }: MountRegistration,
  snapshots?: {
    current(): boolean;
    mounts: readonly { source: string; target: string; readOnly: true; conversationId: string }[];
  },
) {
  if (computerId !== undefined && (kind !== "direct" || snapshots))
    throw Error("Invalid personal computer admission");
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
    const mounts = workspaceMounts(office, computerId, pin);
    for (const snapshot of snapshots?.mounts ?? []) pin(snapshot.source, true);
    const plan = Object.freeze({
      address: office.address,
      kind,
      computerId,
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
