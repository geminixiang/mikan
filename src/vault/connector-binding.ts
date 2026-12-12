import { isRecord } from "../unknown-values.js";
import {
  bindOpenConnector,
  OpenConnectorDenied,
  type ConnectorDeployment,
  type ConnectorGrant,
} from "./connector-binding/transport.js";

interface SafeResult {
  readonly reason?: "blocked" | "stale" | "invalid" | "absent";
  readonly text: string;
  readonly outcome: "ok" | "denied" | "unknown";
}

type DispatchOC<Effect extends object> = (effect: Effect) => Promise<SafeResult>;

type OperationData =
  | null
  | boolean
  | number
  | string
  | readonly OperationData[]
  | { readonly [field: string]: OperationData };

interface BoundAction<Effect extends object> {
  readonly label: string;
  readonly invoke: DispatchOC<Effect>;
}

interface PersonalSelection<Effect extends object> {
  readonly labels: readonly string[];
  readonly boundActions: readonly BoundAction<Effect>[];
}

interface SelectionPort<Work extends object, Effect extends object> {
  select(work: Work): Promise<PersonalSelection<Effect>>;
}

interface SelectionOptions<Work extends object, Effect extends object> {
  readonly deployment: ConnectorDeployment;
  readonly work: Work;
  currentGrant(): ConnectorGrant | undefined;
  claimEffect(
    effect: Effect,
    actionId: string,
    grantVersion: string,
  ):
    | Readonly<{
        input: Readonly<Record<string, OperationData>>;
        signal?: AbortSignal;
      }>
    | undefined;
}

const EMPTY_SELECTION = Object.freeze({
  labels: Object.freeze([]),
  boundActions: Object.freeze([]),
});
const DENIED_CODES = new Set([
  "action_blocked",
  "action_not_allowed",
  "connection_not_allowed",
  "connection_not_found",
  "executor_unavailable",
  "invalid_input",
  "unknown_action",
]);

function safeResult(value: unknown): SafeResult {
  if (isRecord(value) && value.ok === true) {
    return { outcome: "ok", text: JSON.stringify(value.data) ?? "OpenConnector action succeeded" };
  }
  if (
    isRecord(value) &&
    isRecord(value.error) &&
    typeof value.error.code === "string" &&
    DENIED_CODES.has(value.error.code)
  ) {
    const code = value.error.code;
    return {
      outcome: "denied",
      reason:
        code === "connection_not_found"
          ? "absent"
          : code === "invalid_input"
            ? "invalid"
            : "blocked",
      text: "OpenConnector refused the action",
    };
  }
  return { outcome: "unknown", text: "OpenConnector did not confirm the action outcome" };
}

export function createOpenConnectorSelection<Work extends object, Effect extends object>(
  options: SelectionOptions<Work, Effect>,
): Readonly<{ port: Readonly<SelectionPort<Work, Effect>>; revoke(): Promise<void> }> {
  const { work, currentGrant, claimEffect } = options;
  let closed = false;
  let binding: ReturnType<typeof bindOpenConnector> | undefined;
  let version: string | undefined;

  async function revoke(): Promise<void> {
    closed = true;
    await (await binding)?.revoke();
  }

  function readGrant(): ConnectorGrant | undefined {
    try {
      return closed ? undefined : currentGrant();
    } catch {
      return undefined;
    }
  }

  async function select(candidate: Work): Promise<PersonalSelection<Effect>> {
    if (candidate !== work || closed) return EMPTY_SELECTION;
    const grant = readGrant();
    if (!binding) {
      if (!grant) return EMPTY_SELECTION;
      version = grant.version;
      binding = bindOpenConnector({ deployment: options.deployment, currentGrant: readGrant });
    }
    if (!grant || grant.version !== version) {
      await revoke();
      return EMPTY_SELECTION;
    }
    const handle = await binding;
    if (!handle || readGrant()?.version !== grant.version) {
      await revoke();
      return EMPTY_SELECTION;
    }
    const boundActions = handle.actionIds.map(
      (actionId): BoundAction<Effect> =>
        Object.freeze({
          label: actionId,
          async invoke(effect: Effect): Promise<SafeResult> {
            if (readGrant()?.version !== grant.version) {
              await revoke();
              return {
                outcome: "denied",
                reason: "stale",
                text: "OpenConnector work is no longer authorized",
              };
            }
            let claimed: ReturnType<typeof claimEffect>;
            try {
              claimed = claimEffect(effect, actionId, grant.version);
            } catch {
              claimed = undefined;
            }
            if (!claimed)
              return {
                outcome: "denied",
                reason: "stale",
                text: "OpenConnector effect is not authorized",
              };
            try {
              return safeResult(await handle.execute(actionId, claimed.input, claimed.signal));
            } catch (error) {
              if (error instanceof OpenConnectorDenied)
                return { outcome: "denied", reason: error.reason, text: error.message };
              return safeResult(undefined);
            }
          },
        }),
    );
    return Object.freeze({ labels: handle.actionIds, boundActions: Object.freeze(boundActions) });
  }

  return Object.freeze({ port: Object.freeze({ select }), revoke });
}
