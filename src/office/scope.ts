import { AsyncLocalStorage } from "node:async_hooks";
import { registerWorkspaceProjection } from "./projection.js";
import { pinWorkspaceMounts } from "./mount-plan.js";
import type { BoundSessionStorage, ConversationKind, OfficeAddress, Workspace } from "./types.js";

import { pinSessionRoot } from "./session-root.js";
import { boundCommandSettings } from "./command-settings.js";
import { bindChat, type BoundChat } from "./bound-chat.js";
import { pinOfficeChat } from "./chat-file.js";
import { openBlockKitStore } from "./blockkit-store.js";

type InstallStorage = <T>(
  handle: BoundSessionStorage,
  existingDatabase: (key?: string, work?: string, initialize?: true) => string | undefined,
  execute: () => T,
  forkPoint?: () => Readonly<{ parentInstance: string; entryId: string }> | undefined,
) => T;

import type {
  WorkspaceProjection,
  AdmittedFacts,
  SettingsInstruction,
  SlackBlockKitScope,
} from "./types.js";
export type OfficeView = Readonly<{ address: Readonly<OfficeAddress>; kind: ConversationKind }>;
export interface OfficeScope {
  commandSettings?(): ReturnType<typeof boundCommandSettings> | undefined;
  slackBlockKitStore(): SlackBlockKitScope;
  readonly chat: BoundChat;
  sessionStorage(): BoundSessionStorage;
  officeView(): OfficeView;
  workspaceProjection(): WorkspaceProjection;
}

interface OfficeFacts extends AdmittedFacts {
  chatView?: "at-admission";
  instruction?: SettingsInstruction;
  forkPoint?: () => Readonly<{ parentInstance: string; entryId: string }> | undefined;
  kind?: ConversationKind;
  work?: string;
}

const execution = new AsyncLocalStorage<{ active: boolean }>();

export function storedOfficeRecords(
  stateDir: string,
  install: InstallStorage,
  workspace?: Workspace,
) {
  return <H extends object>(lookup: (record: H) => OfficeFacts | undefined) =>
    connectOfficeRecords(lookup, { stateDir, install, workspace });
}

interface StorageBinding {
  stateDir: string;
  install: InstallStorage;
  workspace?: Workspace;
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
    const address = Object.freeze({
      platform: initial.office.platform,
      conversationId: initial.office.conversationId,
    });
    const kind = initial.kind;
    const view = Object.freeze({ address, kind: kind ?? "direct" });
    const projection = Object.freeze({}) as WorkspaceProjection;
    const handle = Object.freeze({}) as BoundSessionStorage;
    const invocation = { active: true };
    function check(argumentCount: number) {
      const current = lookup(record);
      if (
        argumentCount !== 0 ||
        !invocation.active ||
        execution.getStore() !== invocation ||
        !current ||
        current.kind !== kind ||
        current.office.platform !== address.platform ||
        current.office.conversationId !== address.conversationId
      )
        throw new Error("Office operation is outside the admitted work");
      return current;
    }
    const root = storage && pinSessionRoot(storage.stateDir, address);
    let revoke: (() => void) | undefined;
    let mounts: ReturnType<typeof pinWorkspaceMounts> | undefined;
    let chatFile: ReturnType<typeof pinOfficeChat> | undefined;
    try {
      if (storage?.workspace) {
        const pinned = pinWorkspaceMounts(storage.workspace, { address, kind });
        mounts = pinned;
        chatFile = pinOfficeChat(storage.workspace, address, initial.chatView);
        revoke = registerWorkspaceProjection(projection, () => {
          check(0);
          return pinned.materialize();
        });
      }
      const run = () =>
        execution.run(invocation, () =>
          consume(
            Object.freeze({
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
        ? storage.install(
            handle,
            (key, work, initialize) => {
              check(0);
              if (
                (initialize && !key) ||
                (key !== undefined && key !== initial.sessionKey) ||
                (work !== undefined && work !== initial.work)
              )
                throw new Error("Foreign session or work registration");
              return root.existingDatabase(initialize === true);
            },
            run,
            () => check(0).forkPoint?.(),
          )
        : run());
    } finally {
      invocation.active = false;
      revoke?.();
      chatFile?.close();
      mounts?.close();
      root?.close();
    }
  };
}
