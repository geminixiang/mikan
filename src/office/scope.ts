import { AsyncLocalStorage } from "node:async_hooks";
interface Snapshots {
  capture(
    view: OfficeAddress,
    installation: string,
  ): Promise<NonNullable<Parameters<typeof pinWorkspaceMounts>[2]> & { close(): void }>;
}
import { registerWorkspaceProjection } from "./projection.js";
import { pinWorkspaceMounts } from "./mount-plan.js";
import type { BoundSessionStorage, ConversationKind, OfficeAddress, Workspace } from "./types.js";

import { personalInbox } from "./index.js";
import { pinSessionRoot } from "./session-root.js";
import { boundCommandSettings, type SettingsInstruction } from "./command-settings.js";
import { bindChat, type BoundChat } from "./bound-chat.js";
import { pinOfficeChat } from "./chat-file.js";
import { openBlockKitStore } from "./blockkit-store.js";

type InstallStorage = <T>(
  handle: BoundSessionStorage,
  existingDatabase: (
    resetKey?: string,
    key?: string,
    work?: string,
    initialize?: true,
  ) => string | undefined,
  execute: () => T,
  forkPoint?: () => Readonly<{ parentInstance: string; entryId: string }> | undefined,
) => T;

import type { WorkspaceProjection, PersonalInbox } from "./types.js";
export type OfficeView = Readonly<{ address: Readonly<OfficeAddress>; kind: ConversationKind }>;
export interface SlackBlockKitScope {
  readonly installation: string;
  readonly channel: string;
  readonly thread: string | undefined;
  confirmed(ts: string): void;
  owns(ts: string): boolean;
}
export interface OfficeScope extends PersonalInbox {
  commandSettings?(): ReturnType<typeof boundCommandSettings> | undefined;
  slackBlockKitStore(): SlackBlockKitScope;
  readonly chat: BoundChat;
  sessionStorage(): BoundSessionStorage;
  officeView(): OfficeView;
  workspaceProjection(): WorkspaceProjection;
}

interface OfficeFacts {
  personalContext?: string;
  personalComputer?: Readonly<{ id: string }>;
  instruction?: SettingsInstruction;
  occurrence?: string;
  threadId?: string;
  forkPoint?: () => Readonly<{ parentInstance: string; entryId: string }> | undefined;
  installation?: string;
  office: OfficeAddress;
  kind?: ConversationKind;
  resetKey?: string;
  sessionKey?: string;
  work?: string;
}

interface Execution {
  active: boolean;
}
const execution = new AsyncLocalStorage<Execution>();

export function storedOfficeRecords(
  stateDir: string,
  install: InstallStorage,
  workspace?: Workspace,
  snapshots?: Snapshots,
) {
  return <H extends object>(lookup: (record: H) => OfficeFacts | undefined) =>
    connectOfficeRecords(lookup, { stateDir, install, workspace, snapshots });
}

interface StorageBinding {
  stateDir: string;
  install: InstallStorage;
  workspace?: Workspace;
  snapshots?: Snapshots;
}
function commandSettingsAccess(
  workspace: Workspace | undefined,
  address: OfficeAddress,
  check: (argumentCount: number) => OfficeFacts,
) {
  let issued = false;
  return function commandSettings() {
    const grant = check(arguments.length).instruction;
    if (!grant || !workspace || issued) return undefined;
    issued = true;
    return boundCommandSettings(workspace.office(address), grant, () => {
      if (check(0).instruction !== grant) throw new Error("Expired settings command");
    });
  };
}
function admittedOfficeView(initial: OfficeFacts): OfficeView {
  const address = Object.freeze({
    platform: initial.office.platform,
    conversationId: initial.office.conversationId,
  });
  return Object.freeze({ address, kind: initial.kind ?? "direct" });
}
function matchesRegistration(
  current: OfficeFacts | undefined,
  registration: { address: OfficeAddress; kind: ConversationKind | undefined },
): current is OfficeFacts {
  return (
    !!current &&
    current.kind === registration.kind &&
    current.office.platform === registration.address.platform &&
    current.office.conversationId === registration.address.conversationId
  );
}
function admittedDatabase(
  check: (n: number) => OfficeFacts,
  initial: OfficeFacts,
  root: ReturnType<typeof pinSessionRoot>,
): Parameters<InstallStorage>[1] {
  return (resetKey, key, work, initialize) => {
    check(0);
    if (
      (initialize && !key) ||
      (key !== undefined && key !== initial.sessionKey) ||
      (work !== undefined && work !== initial.work)
    )
      throw new Error("Foreign session or work registration");
    if (resetKey !== undefined && (!resetKey || initial.resetKey !== resetKey))
      throw new Error("No reset admission for this session");
    return root.existingDatabase(resetKey !== undefined || initialize === true);
  };
}
export function connectOfficeRecords<RecordHandle extends object>(
  lookup: (record: RecordHandle) => OfficeFacts | undefined,
  storage?: StorageBinding,
) {
  return async function withRecord<T>(
    record: RecordHandle,
    consume: (scope: OfficeScope) => T,
  ): Promise<Awaited<T>> {
    const initial = lookup(record);
    if (!initial) throw new Error("No live office registration");
    const view = admittedOfficeView(initial);
    const { address } = view;
    const grant = initial.personalComputer;
    const context = initial.personalContext;
    const registration = { address, kind: initial.kind, computerId: grant?.id };
    const projection = Object.freeze({}) as WorkspaceProjection;
    const handle = Object.freeze({}) as BoundSessionStorage;
    const invocation = { active: true };
    function check(argumentCount: number) {
      const current = lookup(record);
      if (
        argumentCount !== 0 ||
        !invocation.active ||
        execution.getStore() !== invocation ||
        !matchesRegistration(current, registration) ||
        current.personalContext !== context ||
        current.personalComputer !== grant
      )
        throw new Error("Office operation is outside the admitted work");
      return current;
    }
    const root = storage && pinSessionRoot(storage.stateDir, address, initial.personalContext);
    let captured: Awaited<ReturnType<Snapshots["capture"]>> | undefined;
    let revoke: (() => void) | undefined;
    let mounts: ReturnType<typeof pinWorkspaceMounts> | undefined;
    let inbox: OfficeScope["personalInbox"];
    let chatFile: ReturnType<typeof pinOfficeChat> | undefined;
    try {
      if (storage?.workspace) {
        if (!grant && storage.snapshots && initial.installation)
          captured = await storage.snapshots.capture(address, initial.installation);
        const pinned = (mounts = pinWorkspaceMounts(storage.workspace, registration, captured));
        chatFile = pinOfficeChat(storage.workspace, address);
        const read = () => {
          check(0);
          return pinned.materialize();
        };
        revoke = registerWorkspaceProjection(projection, read);
        if (grant) inbox = personalInbox(storage.workspace.office(address), grant.id, read);
      }
      const run = () =>
        execution.run(invocation, () =>
          consume(
            Object.freeze({
              personalInbox: inbox,
              commandSettings: commandSettingsAccess(storage?.workspace, address, check),
              chat: bindChat(chatFile, () => check(0)),
              sessionStorage() {
                check(arguments.length);
                if (!root) throw new Error("Session storage is not installed");
                return handle;
              },
              officeView() {
                check(arguments.length);
                return view;
              },
              workspaceProjection() {
                check(arguments.length);
                return projection;
              },
              slackBlockKitStore: (...args: unknown[]) =>
                openBlockKitStore(storage?.workspace, initial, chatFile?.identity, () =>
                  check(args.length),
                ),
            }),
          ),
        );
      return await (root && storage
        ? storage.install(handle, admittedDatabase(check, initial, root), run, () =>
            check(0).forkPoint?.(),
          )
        : run());
    } finally {
      invocation.active = false;
      revoke?.();
      chatFile?.close();
      captured?.close();
      mounts?.close();
      root?.close();
    }
  };
}
