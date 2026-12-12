import { AsyncLocalStorage } from "node:async_hooks";
interface Snapshots {
  capture(
    view: OfficeAddress,
    installation: string,
  ): Promise<NonNullable<Parameters<typeof pinWorkspaceMounts>[2]> & { close(): void }>;
}
import { pinWorkspaceMounts } from "./mount-plan.js";
import type { BoundSessionStorage, ConversationKind, OfficeAddress, Workspace } from "./types.js";

import { pinSessionRoot } from "./session-root.js";
import { bindChat, type BoundChat } from "./bound-chat.js";
import { pinOfficeChat } from "./chat-file.js";

type InstallStorage = <T>(
  handle: BoundSessionStorage,
  existingDatabase: (resetKey?: string, key?: string, work?: string) => string | undefined,
  execute: () => T,
  forkPoint?: () => Readonly<{ parentInstance: string; entryId: string }> | undefined,
) => T;

declare const projectionBrand: unique symbol;
export type WorkspaceProjection = Readonly<{ [projectionBrand]: true }>;
export type OfficeView = Readonly<{ address: Readonly<OfficeAddress>; kind: ConversationKind }>;
export interface OfficeScope {
  readonly chat: BoundChat;
  sessionStorage(): BoundSessionStorage;
  officeView(): OfficeView;
  workspaceProjection(): WorkspaceProjection;
}

interface OfficeFacts {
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

const projections = new WeakMap<
  WorkspaceProjection,
  ReturnType<typeof pinWorkspaceMounts>["materialize"]
>();
export function materializeWorkspace(projection: WorkspaceProjection) {
  const materialize = projections.get(projection);
  if (arguments.length !== 1 || !materialize) throw new Error("Unregistered workspace projection");
  return materialize();
}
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
    const view = Object.freeze({ address, kind: initial.kind ?? "direct" });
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
        current.office.platform !== address.platform ||
        current.office.conversationId !== address.conversationId
      )
        throw new Error("Office operation is outside the admitted work");
      return current;
    }
    const root = storage && pinSessionRoot(storage.stateDir, address);
    let captured: Awaited<ReturnType<Snapshots["capture"]>> | undefined;
    let mounts: ReturnType<typeof pinWorkspaceMounts> | undefined;
    let chatFile: ReturnType<typeof pinOfficeChat> | undefined;
    try {
      if (storage?.workspace) {
        if (storage.snapshots && initial.installation)
          captured = await storage.snapshots.capture(address, initial.installation);
        const pinned = pinWorkspaceMounts(storage.workspace, address, captured);
        mounts = pinned;
        chatFile = pinOfficeChat(storage.workspace.root, address);
        projections.set(projection, () => {
          check(0);
          return pinned.materialize();
        });
      }
      const run = () =>
        execution.run(invocation, () =>
          consume(
            Object.freeze({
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
            }),
          ),
        );
      return await (root && storage
        ? storage.install(
            handle,
            (resetKey, key, work) => {
              check(0);
              if (
                (key !== undefined && key !== initial.sessionKey) ||
                (work !== undefined && work !== initial.work)
              )
                throw new Error("Foreign session or work registration");
              if (resetKey !== undefined && (!resetKey || initial.resetKey !== resetKey))
                throw new Error("No reset admission for this session");
              return root.existingDatabase(resetKey !== undefined);
            },
            run,
            () => check(0).forkPoint?.(),
          )
        : run());
    } finally {
      invocation.active = false;
      projections.delete(projection);
      chatFile?.close();
      captured?.close();
      mounts?.close();
      root?.close();
    }
  };
}
