import { AsyncLocalStorage } from "node:async_hooks";
import type { ConversationKind, OfficeAddress } from "./types.js";

declare const projectionBrand: unique symbol;
export type WorkspaceProjection = Readonly<{ [projectionBrand]: true }>;
export type OfficeView = Readonly<{ address: Readonly<OfficeAddress>; kind: ConversationKind }>;
export interface OfficeScope {
  officeView(): OfficeView;
  workspaceProjection(): WorkspaceProjection;
}

interface Execution {
  active: boolean;
}
const execution = new AsyncLocalStorage<Execution>();

export function connectOfficeRecords<RecordHandle extends object>(
  lookup: (record: RecordHandle) => { office: OfficeAddress } | undefined,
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
    const view = Object.freeze({ address, kind: "direct" as const });
    const projection = Object.freeze({}) as WorkspaceProjection;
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
    }
    try {
      return await execution.run(invocation, () =>
        consume(
          Object.freeze({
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
    } finally {
      invocation.active = false;
    }
  };
}
